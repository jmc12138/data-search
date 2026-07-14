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
    from torch.utils.data import DataLoader

    try:
        from .data import (
            PageCollator,
            PageDataset,
            TokenBudgetBatchSampler,
            sample_shapes,
        )
        from .evaluation import evaluate_model
        from .predict import load_run
    except ImportError:
        from data import (
            PageCollator,
            PageDataset,
            TokenBudgetBatchSampler,
            sample_shapes,
        )
        from evaluation import evaluate_model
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
    metrics, _ = evaluate_model(
        model,
        loader,
        device,
        label_map.dimensions,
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
