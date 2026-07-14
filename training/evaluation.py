"""Shared model evaluation used by training and saved-run evaluation."""
from __future__ import annotations


def evaluate_model(model, loader, device, dimensions):
    import numpy as np
    import torch

    try:
        from .metrics import compute_metrics
    except ImportError:
        from metrics import compute_metrics

    model.eval()
    predictions = {dim: [] for dim in dimensions}
    targets = {dim: [] for dim in dimensions}
    with torch.no_grad():
        for batch in loader:
            logits = model(
                batch["input_ids"].to(device),
                batch["attention_mask"].to(device),
                batch["chunk_counts"].to(device),
            )
            for dim in dimensions:
                predictions[dim].append(logits[dim].argmax(-1).cpu().numpy())
                targets[dim].append(batch["targets"][dim].cpu().numpy())
    merged_predictions = {
        dim: np.concatenate(values)
        for dim, values in predictions.items()
    }
    merged_targets = {
        dim: np.concatenate(values)
        for dim, values in targets.items()
    }
    return compute_metrics(merged_predictions, merged_targets), []
