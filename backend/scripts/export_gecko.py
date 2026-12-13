"""Export frozen CoinGecko-only XGBoost trees for the Rust forecast worker."""
import json
import numpy as np
import xgboost as xgb

import forecast_direction as d
from gecko_forecast import OUT


def tree_data(tree):
    if any(tree["split_type"]):
        raise ValueError("Expected numeric splits")
    return dict(feature=tree["split_indices"], values=tree["split_conditions"],
                left=tree["left_children"], right=tree["right_children"],
                missing_left=tree["default_left"])


def learner(name, expected):
    model = xgb.Booster()
    model.load_model(OUT / (name + ".ubj"))
    raw = json.loads(model.save_raw(raw_format="json"))["learner"]
    if raw["objective"]["name"] != expected or raw["gradient_booster"]["name"] != "gbtree":
        raise ValueError("Unexpected objective or booster in " + name)
    return raw


def scalars(raw, outputs):
    model = raw["gradient_booster"]["model"]
    base = np.float32(raw["learner_model_param"]["base_score"])
    if raw["objective"]["name"] == "binary:logistic":
        base = -np.log(np.float32(1) / base - np.float32(1))
    groups = [dict(base_margin=float(base), trees=[]) for _ in range(outputs)]
    for index, tree in zip(model["tree_info"], model["trees"]):
        groups[index]["trees"].append(tree_data(tree))
    if not all(group["trees"] for group in groups):
        raise ValueError("Empty scalar forest")
    return groups


def vector_tree(tree):
    # XGBoost stores vector leaf outputs in base_weights. The split condition
    # on a vector leaf is NaN and must not be serialized as a numeric threshold.
    nodes = tree_data(tree)
    width = int(tree["tree_param"]["size_leaf_vector"])
    if width != 299 or len(tree["base_weights"]) != len(nodes["left"]) * width:
        raise ValueError("Expected one output for every interior second")
    values = []
    for i, left in enumerate(nodes["left"]):
        if left < 0:
            nodes["values"][i] = 0
            values.append(tree["base_weights"][i * width:(i + 1) * width])
        else:
            values.append([])
    return dict(nodes=nodes, leaves=values)


def export():
    direction = learner("direction", "binary:logistic")
    size = learner("magnitude", "reg:absoluteerror")
    shape = learner("trajectory", "reg:squarederror")
    if not (direction["feature_names"] == size["feature_names"] == shape["feature_names"]):
        raise ValueError("Inconsistent feature order")
    if float(shape["learner_model_param"]["base_score"]) != 0:
        raise ValueError("Expected zero trajectory intercept")
    artifact = dict(features=direction["feature_names"], direction=scalars(direction, 1)[0],
                    magnitude=scalars(size, 2),
                    trajectory=[vector_tree(t) for t in shape["gradient_booster"]["model"]["trees"]])
    output = d.BACKEND / "src" / "forecast" / "gecko-path.json"
    output.write_text(json.dumps(artifact, allow_nan=False, separators=(",", ":")) + "\n")
    print("Exported", output.name, output.stat().st_size, "bytes")


if __name__ == "__main__":
    export()
