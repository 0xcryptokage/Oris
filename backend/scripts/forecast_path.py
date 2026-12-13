"""Lock 300 BTC/USD estimates at the opening. Coinbase paths are labels only."""

import base64
import csv
import datetime as dt
import json

import numpy as np
import xgboost as xgb

import forecast_direction as d


SECONDS = np.arange(1, 301)
INTRA = SECONDS % 60 != 0
ROOT = d.DATA / "seconds"
OUT = d.DATA / "path"


def iso(timestamp):
    return dt.datetime.fromtimestamp(int(timestamp), dt.timezone.utc).date().isoformat()


def sample_paths(origins):
    paths = np.full((len(origins), 301), np.nan)
    counts = dict(requested=0, stale=0, mismatch=0)
    for midnight in origins[::288]:
        sample = d.read(ROOT, iso(midnight))
        if sample["date"] != iso(midnight):
            raise ValueError("Wrong day in sample cache")
        counts["requested"] += len(sample["windows"]) + sample["stale"] + sample["mismatch"]
        for field in ("stale", "mismatch"):
            counts[field] += sample[field]
        for t, prices in sample["windows"]:
            index = (t - origins[0]) // d.ROUND
            if not (midnight <= t < midnight + d.DAY and origins[index] == t
                    and np.isnan(paths[index, 0]) and len(prices) == 301
                    and np.all(np.isfinite(prices)) and min(prices) > 0):
                raise ValueError(f"Invalid, duplicate or misaligned path at {t}")
            paths[index] = prices
    return paths, counts


def offsets(prices):
    return 10_000 * np.log(prices[:, 1:] / prices[:, :1])


def bridge(anchors):
    """Baseline connecting the five minute prices. Each internal second also
    receives a separate learned adjustment from the 295-output model."""
    levels = np.column_stack((np.zeros(len(anchors)), anchors))
    left = (SECONDS - 1) // 60
    fraction = (SECONDS - left * 60) / 60
    return levels[:, left] * (1 - fraction) + levels[:, left + 1] * fraction


def targets(minute_prices, second_prices):
    # Estimate the signed move at each minute directly. No assumed trend
    # towards the projected close enters the first four targets.
    coarse = offsets(minute_prices)
    # Only completed *training* paths are decomposed. No realized anchor
    # or minute price enters the predictor for a future round.
    dense = offsets(second_prices)
    detail = dense - bridge(dense[:, 59::60])
    return coarse, detail[:, INTRA]


def assemble(coarse, detail, side):
    levels = coarse.astype(np.float64).copy()
    # Retain the classifier's side at the final anchor. A 0.01 basis
    # point floor avoids displaying a tie when the regressor is near zero.
    levels[:, -1] = side * np.maximum(np.abs(levels[:, -1]), 0.01)
    result = bridge(levels)
    result[:, INTRA] += detail
    return result


def train_vector(features, y, weights, rounds, child, names=None):
    matrix = xgb.DMatrix(features, label=y, weight=weights, feature_names=names, nthread=1)
    return xgb.train({
        "objective": "reg:squarederror", "multi_strategy": "multi_output_tree",
        "tree_method": "hist", "max_bin": 64, "max_depth": 2, "eta": 0.06,
        "min_child_weight": child, "lambda": 25, "seed": 42, "base_score": 0,
        "nthread": 1,
    }, matrix, num_boost_round=rounds)


def fit(training):
    data, t, labels = training
    columns, old = d.features(data, t)
    x = np.column_stack(list(columns.values()))
    ticks, counts = sample_paths(t)
    candles = d.series(d.read(d.DATA / d.TRAIN, "btc-usd"))
    minutes, _ = d.latest(np.column_stack((candles[:, 0] + 60, candles[:, 4])),
                          t[:, None] + 60 * np.arange(6), 0)
    valid = (d.eligible(labels, old) & (t >= t[0] + 1200) & (t < t[-1])
             & np.isfinite(minutes).all(axis=1))
    sub = valid & np.isfinite(ticks[:, 0])
    np.testing.assert_array_equal(ticks[sub, ::60], minutes[sub])
    coarse, detail = targets(minutes[valid], ticks[sub])
    # Give each UTC day equal total weight, including the one with a full tape.
    _, day, sizes = np.unique(t[sub] // d.DAY, return_inverse=True, return_counts=True)
    if len(sizes) < 20 or sub.sum() < 200:
        raise ValueError("Insufficient independent dates or verified second paths")
    weights = sub.sum() / (len(sizes) * sizes[day])
    models = (train_vector(x[valid], coarse, None, 48, 120, list(columns)),
              train_vector(x[sub], detail, weights, 24, 40, list(columns)))
    counts.update(minuteTraining=int(valid.sum()), secondTraining=int(sub.sum()), days=len(sizes))
    return models, counts


def legacy(artifact, vol, side):
    bands = np.where(np.isnan(vol), 1, np.searchsorted(artifact["cuts"], vol))
    profiles = artifact["profiles"]
    grid = np.arange(0, 301, 15)
    return np.array([np.interp(SECONDS, grid, [0, *profiles[b]["up" if s > 0 else "down"]])
                     for b, s in zip(bands, side)]) * 10_000


def forecast(models, columns, use):
    # The endpoint sign belongs to the existing XGBoost classifier. Changing
    # the path must not silently switch to a different directional strategy.
    classifier = xgb.Booster(params={"nthread": 1})
    classifier.load_model(d.DATA / "direction" / "candidate.ubj")
    matrix = d.matrix(columns, use)
    side = np.where(classifier.predict(matrix) >= 0.5, 1, -1)
    coarse, detail = (model.predict(matrix) for model in models)
    candidate = assemble(coarse, detail, side)
    artifact = d.read(d.BACKEND / "src" / "forecast", "xgboost")
    current = legacy(artifact, columns["volatility_5m"][use], side)
    if not np.isfinite(candidate).all() or not np.array_equal(np.sign(candidate[:, -1]), side):
        raise ValueError("Invalid candidate path")
    return current, candidate, side


def moves(paths, seconds):
    sampled = np.column_stack((np.zeros(len(paths)), paths[:, seconds-1::seconds]))
    return np.sign(np.diff(sampled, axis=1))


def movement_score(t, actual, current, candidate, seconds):
    truth, old, new = (moves(v, seconds) for v in (actual, current, candidate))
    return score_moves(t, truth, old, new)


def score_moves(t, truth, old, new):
    moving = truth != 0
    # Keep flat forecasts in the denominator on actual moves. Resample
    # complete UTC days, since 300 points in one forecast are dependent.
    _, day = np.unique(t // d.DAY, return_inverse=True)
    totals = np.bincount(day, weights=moving.sum(axis=1))
    rates = []
    stats = {"moves": int(moving.sum()), "flatActual": int((~moving).sum())}
    for name, call in [("current", old), ("candidate", new)]:
        hits = np.bincount(day, weights=((call == truth) & moving).sum(axis=1))
        by_day = hits / totals
        rates.append(by_day)
        turns = (call[:, 1:] * call[:, :-1]) < 0
        stats[name] = {"wins": int(hits.sum()), "rate": float(hits.sum() / totals.sum()),
                       "equalDayRate": float(by_day.mean()), "pathsWithTurns": int(turns.any(axis=1).sum())}
    diff = rates[1] - rates[0]
    samples = np.random.default_rng(42).choice(diff, size=(10_000, len(diff))).mean(axis=1)
    stats["pairedDailyGain95"] = np.quantile(samples, [0.025, 0.975]).tolist()
    return stats


def evaluate(training, models):
    data, t, labels = d.archive(d.TEST)
    prev = training[0].swaps
    data.swaps = np.vstack((prev[(prev[:, 0] >= t[0]-1200) & (prev[:, 0] < t[0])],
                            data.swaps[data.swaps[:, 0] >= t[0]]))
    columns, prior = d.features(data, t)
    eligible = d.eligible(labels, prior)
    old, new, side = forecast(models, columns, eligible)
    with (d.DATA / "direction" / "calls.csv").open() as file:
        frozen = np.array([[int(r["opening_utc_seconds"]), int(r["xgboost"])] for r in csv.DictReader(file)])
    np.testing.assert_array_equal(np.column_stack((t[eligible], side)), frozen)
    markets = {row["time"]: 2 * row["up"] - 1 for row in d.read(d.DATA / d.TEST, "polymarket-directions")}
    result = {"fiveMinuteRounds": len(side), "coinbase": d.score(side == labels[eligible]),
              "polymarket": d.score(side == np.array([markets[k] for k in t[eligible]]))}
    ticks, counts = sample_paths(t)
    sample = np.isfinite(ticks[eligible, 0])
    # Separate validation on the much larger minute archive. The reserve
    # excludes every round used to inspect the sub-minute trajectory.
    candles = d.series(d.read(d.DATA / d.TEST, "btc-usd"))
    minute_prices, _ = d.latest(np.column_stack((candles[:, 0] + 60, candles[:, 4])),
                               t[eligible, None] + 60 * np.arange(6), 0)
    np.testing.assert_array_equal(ticks[eligible][sample, ::60], minute_prices[sample])
    reserve = ~sample & np.isfinite(minute_prices).all(axis=1)
    result["otherMinuteRounds"] = int(reserve.sum())
    result["otherMinuteChanges"] = score_moves(t[eligible][reserve],
        np.sign(np.diff(minute_prices[reserve], axis=1)), moves(old[reserve], 60), moves(new[reserve], 60))
    origins = t[eligible][sample]
    actual = offsets(ticks[eligible][sample])
    np.testing.assert_array_equal(np.sign(actual[:, -1]), labels[eligible][sample])
    old, new = old[sample], new[sample]
    counts.update(scored=len(origins), days=len(np.unique(origins // d.DAY)),
                  unavailableCall=int((~eligible & np.isfinite(ticks[:, 0])).sum()))
    dates, sizes = np.unique(origins // d.DAY, return_counts=True)
    counts["roundsByDateUTC"] = {iso(day * d.DAY): int(n) for day, n in zip(dates, sizes)}
    result["pathSample"] = counts
    result["changes"] = {str(s): movement_score(origins, actual, old, new, s) for s in (1, 15, 60)}
    result["uniquePaths"] = len(np.unique(new.round(6), axis=0))
    np.savez_compressed(OUT / "replay.npz", t=origins, actual=actual, current=old,
                        candidate=new, opening=ticks[eligible][sample, 0])
    return result


def write_replay(stats, output=OUT, market="Coinbase", baseline="Old path", description=None):
    public = d.BACKEND.parent / "frontend" / "public"
    page = (d.BACKEND / "scripts" / "path-replay.html").read_text()
    for tag, name in [("FONT", "fonts/sora/sora-latin-variable.woff2"),
                      ("LOGO", "branding/tandem/oris-lockup.svg")]:
        page = page.replace(f"__{tag}__", base64.b64encode((public / name).read_bytes()).decode())
    rounds = []
    with np.load(output / "replay.npz") as saved:
        for i, (time, price) in enumerate(zip(saved["t"], saved["opening"])):
            row = {"t": int(time)}
            for key in ("actual", "current", "candidate"):
                path = price * np.exp(saved[key][i] / 10_000)
                row[key] = [float(price), *path.round(5).tolist()]
            rounds.append(row)
    page = page.replace("__ROUNDS__", json.dumps(rounds, allow_nan=False, separators=(",", ":")))
    page = page.replace("__STATS__", json.dumps(stats, allow_nan=False))
    page = page.replace("__MARKET__", market).replace("__BASELINE__", baseline)
    page = page.replace("__DESCRIPTION__", description or (
        "Both dashed paths were calculated from the opening signals. Replay reveals the recorded "
        "Coinbase price at 10× speed while the two predictions stay fixed. The five-minute call "
        "is the same for both models."))
    license_text = (public / "fonts/sora/OFL.txt").read_text()
    (output / "replay.html").write_text(page + "\n<!-- Sora\n" + license_text + "\n-->\n")


def main():
    training = d.archive(d.TRAIN)
    models, counts = fit(training)
    OUT.mkdir(exist_ok=True)
    for model, name in zip(models, ["minutes", "seconds"]):
        model.save_model(OUT / (name + ".ubj"))
    result = {"training": counts, "testStartUTC": d.TRAIN, "testEndExclusiveUTC": d.TEST,
              "finalDirection": "Frozen XGBoost opening calls shared by both paths",
              "movementScoring": "Consecutive changes, excluding unchanged actual prices",
              **evaluate(training, models)}
    report = json.dumps(result, allow_nan=False, indent=2)
    (OUT / "report.json").write_text(report + "\n")
    write_replay(result["changes"]["1"])
    print(report)


if __name__ == "__main__":
    main()
