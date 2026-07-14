#!/usr/bin/env python3
"""加载新层级训练产物进行单页或 JSONL 推理。"""
from __future__ import annotations

import argparse
import json
from pathlib import Path

from config import TrainConfig, set_hf_env


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser()
    parser.add_argument("--run", required=True)
    source = parser.add_mutually_exclusive_group(required=True)
    source.add_argument("--text")
    source.add_argument("--jsonl")
    parser.add_argument("--limit", type=int, default=0)
    return parser.parse_args()


def load_run(run_dir: str):
    import torch
    from peft import LoraConfig, TaskType, get_peft_model
    from transformers import AutoTokenizer

    from labels import load_label2id
    from model import HierarchicalPageClassifier

    run = Path(run_dir)
    cfg = TrainConfig.from_json(str(run / "config.json"))
    set_hf_env(cfg)
    label_map = load_label2id(str(run / "label2id.json"))
    tokenizer = AutoTokenizer.from_pretrained(
        cfg.model_name,
        trust_remote_code=cfg.trust_remote_code,
        local_files_only=True,
    )
    if tokenizer.pad_token_id is None:
        tokenizer.pad_token = tokenizer.eos_token
    device = torch.device("cuda" if torch.cuda.is_available() else "cpu")
    dtype = (
        torch.bfloat16 if cfg.precision == "bf16"
        else torch.float16 if cfg.precision == "fp16"
        else None
    ) if device.type == "cuda" else None
    model = HierarchicalPageClassifier(
        cfg.model_name,
        label_map.num_classes(),
        cfg.head_hidden,
        cfg.head_dropout,
        cfg.token_pooling,
        cfg.chunk_pooling,
        cfg.trust_remote_code,
        cfg.attention_impl,
        dtype,
    )
    if cfg.mode == "lora":
        model.encoder = get_peft_model(
            model.encoder,
            LoraConfig(
                task_type=TaskType.FEATURE_EXTRACTION,
                r=cfg.lora_r,
                lora_alpha=cfg.lora_alpha,
                lora_dropout=cfg.lora_dropout,
                target_modules=list(cfg.lora_targets),
            ),
        )
    state = torch.load(run / "trainable_state.pt", map_location="cpu", weights_only=True)
    model.load_state_dict(state, strict=False)
    model.to(device)
    if dtype is not None:
        model.to(dtype=dtype)
    model.eval()
    return cfg, label_map, tokenizer, model, device


def predict_text(text: str, runtime) -> dict:
    import torch

    from chunker import chunk_text
    from data import PageCollator, select_chunks
    from labels import normalize_prediction

    cfg, label_map, tokenizer, model, device = runtime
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
    sample = {
        "id": "",
        "domain": "",
        "chunks": encoded,
        "targets": {dim: 0 for dim in label_map.dimensions},
    }
    batch = PageCollator(tokenizer.pad_token_id)([sample])
    with torch.no_grad():
        logits = model(
            batch["input_ids"].to(device),
            batch["attention_mask"].to(device),
            batch["chunk_counts"].to(device),
        )
    prediction = {
        dim: label_map.decode(dim, int(logits[dim].argmax(-1).item()))
        for dim in label_map.dimensions
    }
    return normalize_prediction(prediction)


def main() -> None:
    args = parse_args()
    runtime = load_run(args.run)
    if args.text is not None:
        print(json.dumps(predict_text(args.text, runtime), ensure_ascii=False, indent=2))
        return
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
