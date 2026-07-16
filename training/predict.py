#!/usr/bin/env python3
"""加载新层级训练产物进行单页或 JSONL 推理。"""
from __future__ import annotations

import argparse
import json
from pathlib import Path

try:
    from .runtime import load_inference_run
except ImportError:
    from runtime import load_inference_run


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser()
    parser.add_argument("--run", required=True)
    source = parser.add_mutually_exclusive_group(required=True)
    source.add_argument("--text")
    source.add_argument("--jsonl")
    parser.add_argument("--limit", type=int, default=0)
    return parser.parse_args()


def load_run(run_dir: str):
    return load_inference_run(run_dir)


def build_prediction_sample(
    encoded: list[list[int]],
    dimensions: tuple[str, ...],
) -> dict:
    return {
        "id": "",
        "domain": "",
        "chunks": encoded,
        "targets": {dim: 0 for dim in dimensions},
        "is_disagreement": False,
    }


def predict_texts(texts: list[str], runtime) -> list[dict]:
    """批量推理：所有页拼成一个 batch，encoder 一次前向（GPU batch 吞吐远高于逐条）。"""
    import torch

    try:
        from .chunker import chunk_text
        from .data import PageCollator, select_chunks
        from .labels import normalize_prediction
    except ImportError:
        from chunker import chunk_text
        from data import PageCollator, select_chunks
        from labels import normalize_prediction

    if not texts:
        return []
    cfg, label_map, tokenizer, model, device = runtime
    samples = []
    for text in texts:
        chunks = chunk_text(text, tokenizer, budget=max(1, cfg.max_seq_len - 192))
        chunks = select_chunks(chunks, cfg.max_chunks, cfg.chunk_selection)
        encoded = [
            tokenizer.encode(
                chunk,
                add_special_tokens=True,
                truncation=True,
                max_length=cfg.max_seq_len,
            )
            for chunk in chunks
        ]
        # 空文本页也要占位（保持输入/输出一一对应），退化为编码空串。
        if not encoded:
            encoded = [tokenizer.encode("", add_special_tokens=True)]
        samples.append(build_prediction_sample(encoded, label_map.dimensions))
    batch = PageCollator(tokenizer.pad_token_id)(samples)
    with torch.no_grad():
        logits = model(
            batch["input_ids"].to(device),
            batch["attention_mask"].to(device),
            batch["chunk_counts"].to(device),
        )
    # 各维 softmax 概率：argmax 类的概率均值作为页级 confidence（非校准，仅供相对比较）。
    probs = {dim: torch.softmax(logits[dim].float(), dim=-1) for dim in label_map.dimensions}
    predictions = []
    for index in range(len(texts)):
        prediction = {}
        confidences = []
        for dim in label_map.dimensions:
            top = int(logits[dim][index].argmax(-1).item())
            prediction[dim] = label_map.decode(dim, top)
            confidences.append(float(probs[dim][index][top].item()))
        result = normalize_prediction(prediction)
        result["confidence"] = round(sum(confidences) / len(confidences), 4)
        predictions.append(result)
    return predictions


def predict_text(text: str, runtime) -> dict:
    return predict_texts([text], runtime)[0]


def main() -> None:
    args = parse_args()
    runtime = load_run(args.run)
    if args.text is not None:
        print(json.dumps(predict_text(args.text, runtime), ensure_ascii=False, indent=2))
        return
    try:
        from .data import load_jsonl
    except ImportError:
        from data import load_jsonl
    rows = load_jsonl(args.jsonl)
    if args.limit:
        rows = rows[:args.limit]
    for row in rows:
        text = row.get("text") or "".join(row.get("chunks", []))
        print(json.dumps({
            "id": row.get("id"),
            "prediction": predict_text(text, runtime),
        }, ensure_ascii=False))


if __name__ == "__main__":
    main()
