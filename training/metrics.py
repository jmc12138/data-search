"""层级五头指标。"""
from __future__ import annotations

import numpy as np
from sklearn.metrics import accuracy_score, f1_score

try:
    from .labels import DIMS, NULL_VALUE
except ImportError:
    from labels import DIMS, NULL_VALUE


def compute_metrics(predictions: dict[str, np.ndarray], targets: dict[str, np.ndarray]) -> dict:
    result = {}
    exact = np.ones(len(targets["is_asset"]), dtype=bool)
    macro_scores = []
    for dim in DIMS:
        truth = targets[dim]
        pred = predictions[dim]
        mask = truth != NULL_VALUE
        scored_truth = truth[mask]
        scored_pred = pred[mask]
        accuracy = float(accuracy_score(scored_truth, scored_pred)) if mask.any() else 0.0
        macro_f1 = float(
            f1_score(scored_truth, scored_pred, average="macro", zero_division=0)
        ) if mask.any() else 0.0
        result[dim] = {
            "accuracy": accuracy,
            "macro_f1": macro_f1,
            "support": int(mask.sum()),
        }
        if mask.any():
            macro_scores.append(macro_f1)
            exact[mask] &= scored_truth == scored_pred
    result["summary"] = {
        "macro_f1_mean": float(np.mean(macro_scores)) if macro_scores else 0.0,
        "exact_match": float(exact.mean()) if len(exact) else 0.0,
    }
    return result
