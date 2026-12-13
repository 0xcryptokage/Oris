"""Train and replay offline. Updating the Rust artifact requires a separate export."""

import csv
import json
import warnings
from dataclasses import dataclass
from pathlib import Path
from functools import lru_cache

import numpy as np
import xgboost as xgb


BACKEND = Path(__file__).resolve().parents[1]
DATA = BACKEND / "data" / "forecast-backtest"
LAG_SECONDS = 30
ROUND = 300
DAY = 86_400
TRAIN = "2026-11-13"
TEST = "2026-12-11"


def read(directory, name):
    return json.loads((directory / (name + ".json")).read_text())


def series(rows):
    values = np.asarray(rows, dtype=np.float64)
    if (values.ndim != 2 or not len(values) or not np.isfinite(values).all()
            or np.any(np.diff(values[:, 0]) <= 0) or np.any(values[:, 1:] < 0)):
        raise ValueError("Expected ordered, unique timestamps and finite nonnegative values")
    return values


def latest(rows, cutoff, age):
    """Return the last observation at or before each cutoff, without backfilling."""
    i = np.searchsorted(rows[:, 0], cutoff, side="right") - 1
    valid = (i >= 0) & (cutoff - rows[i, 0] <= age)
    return np.where(valid, rows[i, 1], np.nan), np.where(valid, rows[i, 0], -np.inf)


def totals(times, amounts, cutoff, width):
    """Sum events whose availability timestamps fall in (cutoff - width, cutoff]."""
    running = np.concatenate(([0.0], np.cumsum(amounts)))
    right = np.searchsorted(times, cutoff, side="right")
    left = np.searchsorted(times, cutoff - width, side="right")
    return running[right] - running[left]


def outcomes(candles, origins):
    # Coinbase labels its candles by their start. Use only completed minute closes.
    prices = np.column_stack((candles[:, 0] + 60, candles[:, 4]))
    opening, _ = latest(prices, origins, 0)
    closing, _ = latest(prices, origins + ROUND, 0)
    return np.sign(closing - opening)


@lru_cache(maxsize=1)
def ridge_weights():
    return read(BACKEND / "src" / "forecast", "cbbtc-weights")


def current_direction(gap):
    current = ridge_weights()
    if current["lagSeconds"] != LAG_SECONDS or current["stepSeconds"] * len(current["weights"]) != ROUND:
        raise ValueError("Ridge baseline weights do not cover five minutes")
    last = current["weights"][-1]
    score = last["intercept"] + last["slope"] * (gap - current["center"]) / current["scale"]
    return np.sign(score)


@dataclass
class Signals:
    bitcoin: np.ndarray
    orca: np.ndarray
    meteora: np.ndarray
    zerofi: np.ndarray
    swaps: np.ndarray

    @classmethod
    def load(cls, directory):
        prices = [series(read(directory, name)) for name in
                  ("bitcoin-hourly", "orca-cbbtc", "meteora-cbbtc", "zerofi-cbbtc")]
        if any(np.any(rows[:, 1] <= 0) for rows in prices):
            raise ValueError("Expected positive CoinGecko prices")
        swaps = series(read(directory, "orca-swaps")["seconds"])
        return cls(*prices, swaps)

    def active_pools(self):
        # Orca's archived candles include empty intervals. Never treat a carried
        # close as a fresh trade. The other two archives omit empty candles.
        traded = np.unique((self.swaps[:, 0] // 15 + 1) * 15)
        active = self.orca[np.isin(self.orca[:, 0], traded)]
        return active, self.meteora, self.zerofi


def gecko_features(data, origins, quote_delay=0, flow_delay=5):
    """CoinGecko predictors only. No opening Coinbase price or future targets."""
    pools = data.active_pools()
    cutoff = origins - quote_delay
    recent_at = origins - LAG_SECONDS
    reference, _ = latest(data.orca, recent_at, 120 - LAG_SECONDS)
    quotes = [latest(pool, cutoff, 120 - quote_delay) for pool in pools]
    values, timestamps = (np.stack(items) for items in zip(*quotes))
    # The websocket arrival order isn't archived. Approximate its last swap
    # with the freshest traded 15s close, breaking ties in source order.
    spot = values[timestamps.argmax(axis=0), np.arange(len(origins))]
    gap = 10_000 * np.log(spot / reference)
    columns = {"opening_gap": gap, "fresh_pools": np.isfinite(values).sum(axis=0)}

    # Give global hourly BTC/USD a full hour of publication headroom.
    btc, _ = latest(data.bitcoin, origins - 3600, 3600)
    for hours in (1, 4, 24):
        previous, _ = latest(data.bitcoin, origins - (hours + 1) * 3600, 3600)
        columns[f"bitcoin_{hours}h"] = 10_000 * np.log(btc / previous)

    # Measure returns within each venue first, so inter-pool price differences
    # aren't mistaken for momentum. Missing observations stay missing in XGBoost.
    with warnings.catch_warnings():
        warnings.filterwarnings("ignore", message="All-NaN slice encountered")
        for seconds in (30, 60, 300, 900):
            past = np.stack([latest(pool, origins - seconds, 120)[0] for pool in pools])
            moves = 10_000 * np.log(values / past)
            columns[f"momentum_{seconds}s"] = np.nanmedian(moves, axis=0)
            columns[f"agreement_{seconds}s"] = np.nansum(np.sign(moves), axis=0)
        columns["spread"] = 10_000 * np.log(np.nanmax(values, axis=0) / np.nanmin(values, axis=0))
        # Realized volatility uses only candles ending at least 30 seconds ago.
        past_ends = recent_at[:, None] - 15 * np.arange(21)
        history = np.stack([latest(pool, past_ends, 120)[0] for pool in pools])
        changes = 10_000 * np.diff(np.log(history), axis=2)
        columns["volatility_5m"] = np.nanmedian(np.sqrt(np.sum(changes ** 2, axis=2)), axis=0)

    # Swap timestamps are bucket starts. Include only full, published seconds.
    times, bought, sold = data.swaps.T
    for seconds in (15, 60, 300):
        buy = totals(times + 1, bought, origins - flow_delay, seconds)
        sell = totals(times + 1, sold, origins - flow_delay, seconds)
        size = buy + sell
        columns[f"orca_volume_{seconds}s"] = size
        columns[f"pressure_{seconds}s"] = np.divide(buy - sell, size, out=np.zeros_like(size), where=size > 0)
    for name, pool in (("meteora", data.meteora), ("zerofi", data.zerofi)):
        columns[name + "_volume_5m"] = totals(pool[:, 0], pool[:, 2], recent_at, ROUND)
    return columns


def features(data, origins, quote_delay=0, flow_delay=5):
    columns = gecko_features(data, origins, quote_delay, flow_delay)
    return columns, current_direction(columns["opening_gap"])


def matrix(columns, mask, labels=None):
    x = np.column_stack(list(columns.values()))[mask]
    y = None if labels is None else (labels[mask] > 0).astype(int)
    return xgb.DMatrix(x, label=y, feature_names=list(columns), nthread=1)


def eligible(labels, calls):
    # Mirrors ForecastRecord::settle, including no scores on ties.
    return (np.abs(labels) == 1) & (np.abs(calls) == 1)


def fit(data, origins, labels, test_start):
    columns, current = features(data, origins)
    # Allow a full 15-minute lookback and purge labels touching the first test boundary.
    mask = eligible(labels, current) & (origins + ROUND < test_start) & (origins >= origins[0] + 1200)
    if mask.sum() < 0.8 * len(origins):
        raise ValueError("Insufficient training coverage")
    params = {
        "objective": "binary:logistic", "tree_method": "hist", "max_depth": 2,
        "eta": 0.05, "min_child_weight": 60, "lambda": 10, "max_bin": 64,
        "subsample": 0.8, "colsample_bytree": 0.8, "seed": 42, "nthread": 1,
    }
    model = xgb.train(params, matrix(columns, mask, labels), num_boost_round=60)
    majority = 1 if labels[mask].sum() >= 0 else -1
    return model, majority, int(mask.sum())


def score(correct):
    wins = int(correct.sum())
    return {"wins": wins, "losses": len(correct) - wins, "winRate": wins / len(correct)}


def day_interval(values, days):
    """Resample paired UTC days to allow dependence within a trading day."""
    sums = np.bincount(days, weights=values)
    sizes = np.bincount(days)
    if len(sizes) != 28 or np.any(sizes < 144):
        raise ValueError("Insufficient matching rounds on a test day")
    samples = np.random.default_rng(42).integers(0, len(sizes), size=(10_000, len(sizes)))
    rates = sums[samples].sum(axis=1) / sizes[samples].sum(axis=1)
    return np.quantile(rates, [0.025, 0.975]).tolist()


def compare(model, majority, data, origins, labels, quote_delay, flow_delay):
    columns, current = features(data, origins, quote_delay, flow_delay)
    mask = eligible(labels, current)
    if mask.sum() < 0.8 * len(origins):
        raise ValueError("Insufficient comparable test rounds")
    calls = {
        "xgboost": np.where(model.predict(matrix(columns, mask)) >= 0.5, 1, -1),
        "currentProxy": current[mask].astype(int),
        "trainingMajority": np.full(mask.sum(), majority),
    }
    correct = {name: (call == labels[mask]).astype(int) for name, call in calls.items()}
    days = (origins[mask] - origins[0]) // DAY
    scores = {name: score(hits) for name, hits in correct.items()}
    weeks = [{name: score(hits[days // 7 == i]) for name, hits in correct.items()} for i in range(4)]
    candidate = correct["xgboost"]
    intervals = {name: day_interval(candidate - correct[name], days) for name in ("currentProxy", "trainingMajority")}
    win_interval = day_interval(candidate, days)
    report = {
        "quoteDelaySeconds": quote_delay, "flowDelaySeconds": flow_delay,
        "rounds": len(origins), "scored": int(mask.sum()), "ties": int((labels == 0).sum()),
        "missingOutcome": int(np.isnan(labels).sum()),
        "missingOrFlatCall": int(((np.abs(labels) == 1) & ~mask).sum()),
        "scores": scores, "weeks": weeks, "xgboost95": win_interval, "pairedGain95": intervals,
        "supportedGain": win_interval[0] > 0.5 and all(low > 0 for low, _ in intervals.values()),
    }
    rows = zip(origins[mask], labels[mask].astype(int), *calls.values())
    return report, rows


def archive(date):
    directory = DATA / date
    period = read(directory, "range")
    start, end = period["start"], period["end"]
    if start % DAY or end - start != 28 * DAY:
        raise ValueError("Expected 28 full UTC days")
    origins = np.arange(start, end, ROUND)
    labels = outcomes(series(read(directory, "btc-usd")), origins)
    return Signals.load(directory), origins, labels


def main():
    training = archive(TRAIN)
    test = archive(TEST)
    if training[1][-1] + ROUND != test[1][0]:
        raise ValueError("Expected consecutive training and testing archives")
    model, majority, count = fit(*training, test[1][0])
    # The swaps archive has only 120 seconds of warmup. Prepend the preceding
    # history for early test windows without duplicating any swap buckets.
    first = test[1][0]
    prior = training[0].swaps
    history = prior[(prior[:, 0] >= first - 1200) & (prior[:, 0] < first)]
    test[0].swaps = np.vstack((history, test[0].swaps[test[0].swaps[:, 0] >= first]))
    primary, rows = compare(model, majority, *test, 0, 5)
    delayed, _ = compare(model, majority, *test, 15, 30)
    report = {
        "trainEndExclusive": TRAIN, "testEndExclusive": TEST, "trainingRounds": count,
        "trainingMajority": majority, "primary": primary, "delayed": delayed,
        "supportedInBoth": primary["supportedGain"] and delayed["supportedGain"],
    }
    output = DATA / "direction"
    output.mkdir(exist_ok=True)
    with (output / "calls.csv").open("w", newline="") as file:
        writer = csv.writer(file)
        writer.writerow(["opening_utc_seconds", "actual", "xgboost", "current_proxy", "training_majority"])
        writer.writerows(rows)
    model.save_model(output / "candidate.ubj")
    (output / "report.json").write_text(json.dumps(report, indent=2) + "\n")
    print(json.dumps(report, indent=2))


if __name__ == "__main__":
    main()
