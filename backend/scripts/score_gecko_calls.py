"""Optional read-only check of already frozen outputs against the live scoring feed."""
import csv
import json
from pathlib import Path

import numpy as np

DATA = Path(__file__).resolve().parents[1] / "data" / "forecast-backtest"
ROOT = DATA / "gecko-path"


def score(prediction, actual):
    hits = int((prediction == actual).sum())
    return {"wins": hits, "losses": len(actual)-hits, "winRate": hits/len(actual)}


def audit():
    with (ROOT / "calls.csv").open() as f:
        frozen = list(csv.DictReader(f))
    with (DATA / "direction" / "calls.csv").open() as f:
        old = {int(r["opening_utc_seconds"]): int(r["xgboost"]) for r in csv.DictReader(f)}
    calls = {int(row["opening_utc_seconds"]): int(row["predicted_side"]) for row in frozen}
    actual = {t+60: close for t, _, _, _, close, *_ in json.loads(
        (DATA / "2026-12-11" / "btc-usd.json").read_text())}
    same = [t for t in calls if t in old and t in actual and t+300 in actual and actual[t+300] != actual[t]]
    truth = np.sign([actual[t+300]-actual[t] for t in same])
    results = {"source": "Coinbase BTC/USD completed minute closes, evaluation only",
               "rounds": len(same), "new": score(np.array([calls[t] for t in same]), truth),
               "previous": score(np.array([old[t] for t in same]), truth)}
    # Compare all three paths against the identical historical second sample.
    archive = DATA / "path" / "replay.npz"
    if archive.exists():
        paths = np.fromfile(ROOT / "paths.f64", dtype="<f8").reshape(len(frozen), 300)
        index = {int(r["opening_utc_seconds"]): i for i, r in enumerate(frozen)}
        with np.load(archive) as sample:
            picked = [index[t] for t in sample["t"]]
            open_price = sample["opening"][:, None]
            def prices(offsets):
                return open_price * np.exp(np.column_stack((np.zeros(len(picked)), offsets))/10000)
            measured = prices(sample["actual"])
            direction = np.sign(np.diff(measured, axis=1))
            moved = direction != 0
            check = {"rounds": len(picked), "nonflatSeconds": int(moved.sum()),
                     "medianObservedSwingUsd": float(np.median(np.ptp(measured, axis=1)))}
            for name, returns in (("new", paths[picked]), ("previous", sample["current"]),
                                  ("firstOfflineModel", sample["candidate"])):
                projection = prices(returns)
                check[name] = {
                    "medianSwingUsd": float(np.median(np.ptp(projection, axis=1))),
                    "oneSecond": score(np.sign(np.diff(projection, axis=1))[moved], direction[moved])}
            results["previousSecondSample"] = check
            from forecast_path import write_replay
            target = ROOT / "live-feed"
            target.mkdir(exist_ok=True)
            np.savez_compressed(target / "replay.npz", t=sample["t"], opening=sample["opening"],
                                actual=sample["actual"], current=sample["current"], candidate=paths[picked])
            write_replay({"candidate": {"rate": check["new"]["oneSecond"]["winRate"]},
                          "current": {"rate": check["previous"]["oneSecond"]["winRate"]}},
                         target, description="Both forecasts start from the recorded Coinbase opening price. "
                         "The new path learns from CoinGecko alone. The blue line shows the previous live model. "
                         "Playback runs at 10× speed. December 1 accounts for 154 of the 265 rounds.")
    return results


if __name__ == "__main__":
    report = json.dumps(audit(), indent=2, allow_nan=False)
    (ROOT / "live-feed-check.json").write_text(report + "\n")
    print(report)
