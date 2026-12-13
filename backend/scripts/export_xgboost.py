"""Package the frozen binary classifier and training-only path profiles for Rust."""

import json
import numpy as np
import xgboost as xgb
from scipy.stats import trim_mean

import forecast_direction as d


def price_profiles():
    # Direction is classified separately. Use a typical historical path of
    # that side at a similar level of volatility to draw the price projection.
    data, origins, labels = d.archive(d.TRAIN)
    columns, baseline = d.features(data, origins)
    times = origins[:, None] + np.arange(0, d.ROUND + 1, 15)
    closes, _ = d.latest(data.orca, times, 0)
    paths = np.log(closes[:, 1:] / closes[:, :1])
    vol = columns["volatility_5m"]
    valid = (d.eligible(labels, baseline) & (origins >= origins[0] + 1200)
             & (origins < origins[-1]) & np.isfinite(paths).all(axis=1))
    cuts = np.nanquantile(vol[valid], [1/3, 2/3])
    groups = np.where(np.isnan(vol), 1, np.searchsorted(cuts, vol))
    profiles = []
    for group in range(3):
        members = valid & (groups == group)
        profiles.append({
            side: trim_mean(paths[members & (np.sign(paths[:, -1]) == sign)], 0.1, axis=0).tolist()
            for side, sign in (("up", 1), ("down", -1))
        })
    return {"cuts": cuts.tolist(), "profiles": profiles}


def export():
    model = xgb.Booster()
    model.load_model(d.DATA / "direction" / "candidate.ubj")
    learner = json.loads(model.save_raw(raw_format="json"))["learner"]
    booster = learner["gradient_booster"]
    if learner["objective"]["name"] != "binary:logistic" or booster["name"] != "gbtree":
        raise ValueError("Expected the XGBoost binary direction classifier")
    base = np.float32(learner["learner_model_param"]["base_score"])
    trees = []
    for tree in booster["model"]["trees"]:
        if any(tree["split_type"]):
            raise ValueError("Categorical splits are unsupported")
        # XGBoost stores both numeric thresholds and leaf contributions here.
        trees.append({
            "feature": tree["split_indices"], "values": tree["split_conditions"],
            "left": tree["left_children"], "right": tree["right_children"],
            "missing_left": tree["default_left"],
        })
    result = {
        "features": model.feature_names, "base_margin": float(-np.log(np.float32(1) / base - np.float32(1))),
        "trees": trees, **price_profiles(),
    }
    output = d.BACKEND / "src" / "forecast" / "xgboost.json"
    output.write_text(json.dumps(result, allow_nan=False, separators=(",", ":")) + "\n")
    print(f"Exported {len(trees)} trees to {output}")


if __name__ == "__main__":
    export()
