"""Fit and replay one locked five-minute trajectory using only CoinGecko data."""
import csv
import datetime as dt
import json
from dataclasses import dataclass

import numpy as np
import xgboost as xgb

import forecast_direction as d

OUT = d.DATA / "gecko-path"
TAPE = d.DATA / "gecko-seconds"
POOLS = ("orca", "meteora", "zerofi")
HORIZON = np.arange(1, d.ROUND + 1) / d.ROUND


@dataclass
class History:
    t: np.ndarray
    x: dict
    prices: np.ndarray
    usable: np.ndarray
    dense: np.ndarray
    events: int

    @property
    def returns(self):
        return 1e4 * np.log(self.prices[:, 1:] / self.prices[:, :1])


def load_ticks(pool, start, end):
    chunks = []
    for t in range(start, end, d.DAY):
        date = dt.datetime.fromtimestamp(t, dt.timezone.utc).date().isoformat()
        part = d.read(TAPE, date + "-" + pool)
        if part["start"] != t or (not part["rows"] and not part.get("confirmedEmpty")):
            raise ValueError(f"Missing ticks for {pool} {date}")
        if not part["rows"]:
            continue
        rows = d.series(part["rows"])
        if rows[0, 0] <= t or rows[-1, 0] > t + d.DAY or np.any(rows[:, 1] <= 0):
            raise ValueError("Bad candle boundary or price")
        chunks.append(rows)
    return np.vstack(chunks)


def consolidate(tapes, start, end):
    """Only update on a new traded second. Never fill a gap from the future."""
    updates = np.unique(np.concatenate([p[:, 0] for p in tapes])).astype(np.int64)
    prices = np.stack([d.latest(pool, updates, 120)[0] for pool in tapes])
    medians = np.nanmedian(prices, axis=0)
    clock = np.arange(start, end + 1)
    # A quiet second contributes no change. After a minute the path is missing.
    index = np.searchsorted(updates, clock, side="right") - 1
    fresh = (index >= 0) & (clock - updates[index] <= 60)
    reference = np.where(fresh, medians[index], np.nan)
    edges = clock[::d.ROUND]
    activity = np.stack([np.isfinite(d.latest(pool, edges, 120)[0]) for pool in tapes])
    covered = activity.sum(axis=0) >= 2
    changes = np.diff(index) != 0
    return reference, covered, changes


def history(date, previous=None):
    folder = d.DATA / date
    period = d.read(folder, "range")
    start, end = period["start"], period["end"]
    if end - start != 28 * d.DAY or start % d.DAY:
        raise ValueError("Expected a 28-day UTC archive")
    signals = d.Signals.load(folder)
    if previous:
        if d.read(d.DATA / previous, "range")["end"] != start:
            raise ValueError("Gaps or overlap between training and test")
        prior = d.series(d.read(d.DATA / previous, "orca-swaps")["seconds"])
        signals.swaps = np.vstack((prior[(prior[:, 0] >= start-1200) & (prior[:, 0] < start)],
                                    signals.swaps[signals.swaps[:, 0] >= start]))
    t = np.arange(start, end, d.ROUND)
    x = d.gecko_features(signals, t)
    tapes = [load_ticks(pool, start - (d.DAY if previous else 0), end) for pool in POOLS]
    reference, covered, trades = consolidate(tapes, start, end)
    prices = reference[(t-start)[:, None] + np.arange(301)]
    usable = (np.isfinite(x["opening_gap"]) & covered[:-1] & covered[1:]
              & np.isfinite(prices[:, [0, -1]]).all(axis=1)
              & (prices[:, 0] != prices[:, -1]))
    if not previous:
        usable &= (t >= start + 1200) & (t + d.ROUND < end)
    dense = usable & np.isfinite(prices).all(axis=1) & (trades.reshape(-1, 300).sum(axis=1) >= 15)
    return History(t, x, prices, usable, dense, int(trades.sum()))


def fit(history, train):
    # Terminal direction and move size are separate targets. Opposite moves of
    # the same size reinforce one another when learning the typical magnitude.
    mask = train & history.usable
    full = train & history.dense
    if mask.sum() < 1000 or full.sum() < 500:
        raise ValueError("Insufficient verified CoinGecko history")
    y = history.returns
    params = dict(tree_method="hist", max_depth=3, max_bin=64, eta=0.055,
                  min_child_weight=50, seed=42, nthread=1, reg_lambda=12)
    def fit_one(use, target, rounds, **specific):
        data = d.matrix(history.x, use)
        data.set_label(target)
        return xgb.train({**params, **specific}, data, num_boost_round=rounds)
    direction = fit_one(mask, (y[mask, -1] > 0).astype(float), 60, objective="binary:logistic")
    # Each target is a past second's deviation from its own opening-to-close
    # trend. The realized close never enters a feature or a live prediction.
    deviation = y[full, :-1] - y[full, -1:] * HORIZON[:-1]
    excursion = np.max(np.abs(deviation), axis=1)
    size = fit_one(full, np.column_stack((np.abs(y[full, -1]), excursion)),
                   60, objective="reg:absoluteerror")
    normalized = deviation / np.maximum(excursion[:, None], 0.01)
    shape = fit_one(full, normalized, 40, objective="reg:squarederror",
                    multi_strategy="multi_output_tree", base_score=0, max_depth=2, min_child_weight=65)
    return direction, size, shape


def smooth(values):
    # Symmetric smoothing of predictions only. No actual prices enter this step.
    # Odd reflection at the two zero deviations keeps both boundaries pinned.
    complete = np.pad(values, ((0, 0), (1, 1)))
    padded = np.pad(complete, ((0, 0), (8, 8)), "reflect", reflect_type="odd")
    kernel = (9 - np.abs(np.arange(-8, 9))) / 81
    return sum(w * padded[:, k+1:k+300] for k, w in enumerate(kernel))


def forecast(models, columns, mask):
    opening = d.matrix(columns, mask)
    probability, size, shape = (model.predict(opening) for model in models)
    side = np.where(probability >= 0.5, 1, -1)
    straight = side[:, None] * np.maximum(0.01, size[:, :1].astype(float)) * HORIZON
    path = straight.copy()
    residual = smooth(shape.astype(float))
    peak = np.max(np.abs(residual), axis=1, keepdims=True)
    path[:, :-1] += residual * np.maximum(0, size[:, 1:]) / np.maximum(peak, 0.02)
    if not np.isfinite(path).all() or not np.array_equal(side, np.sign(path[:, -1])):
        raise ValueError("Invalid path or final direction")
    return path, straight


def changes(y, step):
    return np.diff(np.column_stack((np.zeros(len(y)), y[:, step-1::step])), axis=1)


def movement(truth, prediction, baseline, step):
    real, new, base = (np.sign(changes(v, step)) for v in (truth, prediction, baseline))
    moved = real != 0
    return dict(moves=int(moved.sum()), unchanged=int((~moved).sum()),
                forecast=d.score(new[moved] == real[moved]), straight=d.score(base[moved] == real[moved]),
                predictedTurns=int(((new[:, 1:] * new[:, :-1]) < 0).any(axis=1).sum()))


def sizes(returns):
    full = np.column_stack((np.zeros(len(returns)), returns))
    return dict(medianCloseBps=float(np.median(np.abs(returns[:, -1]))),
                medianSwingBps=float(np.median(np.ptp(full, axis=1))))


def score(models, data, use, base_side):
    usable = data.usable & use
    y = data.returns[usable]
    prediction, straight = forecast(models, data.x, usable)
    calls = np.sign(prediction[:, -1])
    actual = np.sign(y[:, -1])
    dense = data.dense[usable]
    scores = {"requested": int(use.sum()), "fiveMinute": d.score(calls == actual),
              "trainingMajority": d.score(base_side == actual), "completePaths": int(dense.sum()),
              "actual": sizes(y[dense]), "forecast": sizes(prediction[dense]),
              "changes": {s: movement(y[dense], prediction[dense], straight[dense], s)
                          for s in (1, 15, 60)}}
    return scores, (usable, calls, actual, prediction, straight)


def replay(test, results, metrics):
    from forecast_path import write_replay
    use, _, _, paths, lines = results
    dense = test.dense[use]
    # Pick the first complete round in each hour, without inspecting performance.
    _, pick = np.unique(test.t[use][dense] // 3600, return_index=True)
    np.savez_compressed(OUT / "replay.npz", t=test.t[use][dense][pick],
                        opening=test.prices[use][dense][pick, 0], actual=test.returns[use][dense][pick],
                        candidate=paths[dense][pick], current=lines[dense][pick])
    change = metrics["changes"][1]
    write_replay({"totalRounds": int(dense.sum()), "candidate": {"rate": change["forecast"]["winRate"]},
                  "current": {"rate": change["straight"]["winRate"]}}, OUT, "cbBTC", "Straight",
                 "CoinGecko pool replay at 10× speed. Each hour shows its first complete test round "
                 "when available. The straight line joins the same opening and forecast close. "
                 "The live site scores BTC/USD separately.")
    return len(pick)


def save_calls(data, models):
    # Output every available opening, even if subsequent trading is too sparse
    # to score. The Rust parity test uses all 300 unrounded estimates.
    available = np.isfinite(data.x["opening_gap"])
    predicted, _ = forecast(models, data.x, available)
    with (OUT / "calls.csv").open("w", newline="") as file:
        writer = csv.writer(file)
        writer.writerow(["opening_utc_seconds", "predicted_side", "pool_side"])
        for t, side, close, included in zip(data.t[available], np.sign(predicted[:, -1]),
                                            data.returns[available, -1], data.usable[available]):
            writer.writerow([t, int(side), int(np.sign(close)) if included else ""])
    predicted.astype("<f8").tofile(OUT / "paths.f64")
    return len(predicted)


def main():
    training = history(d.TRAIN)
    boundary = training.t[0] + 21 * d.DAY
    early = training.t + d.ROUND < boundary
    base = np.sign(training.returns[early & training.usable, -1])
    validation, _ = score(fit(training, early), training, training.t >= boundary,
                          1 if base.sum() >= 0 else -1)
    models = fit(training, np.ones(len(training.t), dtype=bool))
    OUT.mkdir(exist_ok=True)
    for name, model in zip(("direction", "magnitude", "trajectory"), models):
        model.save_model(OUT / (name + ".ubj"))
    majority = 1 if np.sign(training.returns[training.usable, -1]).sum() >= 0 else -1
    test = history(d.TEST, d.TRAIN)
    metrics, results = score(models, test, np.ones(len(test.t), dtype=bool), majority)
    use, calls, truth, _, _ = results
    day = (test.t[use] - test.t[0]) // d.DAY
    stats = {
        "source": "CoinGecko Solana cbBTC/USDC composite, USD closes",
        "poolNames": POOLS, "trainEndExclusive": d.TRAIN, "testEndExclusive": d.TEST,
        "training": {"direction": int(training.usable.sum()), "magnitudeAndPath": int(training.dense.sum()),
                     "tradedSecondsAcrossVenues": training.events},
        "initialValidationWeek": validation, "test": metrics, "issued": save_calls(test, models),
        "replayRounds": replay(test, results, metrics),
        "weekly": [d.score(calls[day // 7 == i] == truth[day // 7 == i]) for i in range(4)],
    }
    report = json.dumps(stats, allow_nan=False, indent=2)
    (OUT / "report.json").write_text(report + "\n")
    print(report)


if __name__ == "__main__":
    main()
