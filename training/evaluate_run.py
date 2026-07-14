#!/usr/bin/env python3
"""在任意 JSONL 切片上评估已保存的训练产物。"""
from __future__ import annotations

import argparse
import json
from pathlib import Path


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser()
    parser.add_argument("--run", required=True)
    parser.add_argument("--jsonl", required=True)
    parser.add_argument("--out")
    return parser.parse_args()


def main() -> None:
    import numpy as np
    import torch
    from torch.utils.data import DataLoader

    from data import (
        PageCollator,
        PageDataset,
        TokenBudgetBatchSampler,
        sample_shapes,
    )
    from metrics import compute_metrics
    from predict import load_run

    args = parse_args()
    cfg, label_map, tokenizer, model, device = load_run(args.run)
    dataset = PageDataset(
        args.jsonl,
        tokenizer,
        label_map,
        cfg.max_chunks,
        cfg.max_seq_len,
        cfg.chunk_selection,
    )
    sampler = TokenBudgetBatchSampler(
        sample_shapes(dataset),
        cfg.max_batch_tokens,
        cfg.max_docs_per_batch,
        cfg.seed,
        False,
    )
    loader = DataLoader(
        dataset,
        batch_sampler=sampler,
        collate_fn=PageCollator(tokenizer.pad_token_id),
        num_workers=cfg.num_workers,
    )
    predictions = {dim: [] for dim in label_map.dimensions}
    targets = {dim: [] for dim in label_map.dimensions}
    with torch.no_grad():
        for batch in loader:
            logits = model(
                batch["input_ids"].to(device),
                batch["attention_mask"].to(device),
                batch["chunk_counts"].to(device),
            )
            for dim in label_map.dimensions:
                predictions[dim].append(
                    logits[dim].argmax(-1).cpu().numpy()
                )
                targets[dim].append(batch["targets"][dim].numpy())
    metrics = compute_metrics(
        {
            dim: np.concatenate(values)
            for dim, values in predictions.items()
        },
        {
            dim: np.concatenate(values)
            for dim, values in targets.items()
        },
    )
    result = {
        "run": args.run,
        "jsonl": args.jsonl,
        "samples": len(dataset),
        "metrics": metrics,
    }
    rendered = json.dumps(result, ensure_ascii=False, indent=2) + "\n"
    if args.out:
        Path(args.out).write_text(rendered, encoding="utf-8")
    print(rendered, end="")


if __name__ == "__main__":
    main()
