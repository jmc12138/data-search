#!/usr/bin/env python3
"""集成多个 run（logit 平均）：single→avg(softmax).argmax；multi→avg(sigmoid)≥阈值。
成员用同一 shuffle=False sampler，顺序对齐（assert true 标签一致）。

  python3 training/ensemble_eval.py --runs training/runs/lora_v2 training/runs/lora_v3 \
      --val data/dataset/val.jsonl
可选 --thresholds run1.json run2.json（各成员 multi 阈值；否则 0.5）。
"""
from __future__ import annotations
import sys, os, json, argparse
from contextlib import nullcontext

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
os.environ.setdefault("HF_ENDPOINT", "https://hf-mirror.com")
os.environ.setdefault("HF_HUB_OFFLINE", "1")
os.environ.setdefault("TRANSFORMERS_OFFLINE", "1")
os.environ.setdefault("TOKENIZERS_PARALLELISM", "false")

import numpy as np
import torch
from torch.utils.data import DataLoader

from config import set_hf_env
from labels import LabelMap, SINGLE, MULTI, ROLE_NULL
from data import JsonlDataset, ChunkCollator, TokenBudgetBatchSampler, doc_lengths
from predict import load_run
from evaluate import collect_logits, evaluate


def softmax(x):
    x = x - x.max(-1, keepdims=True); e = np.exp(x); return e / e.sum(-1, keepdims=True)


def load_thr(path):
    if not path: return None
    raw = json.load(open(path, encoding="utf-8"))
    return raw.get("thresholds", raw)  # 兼容 {thresholds:{}} 或直接 {}


def main():
    p = argparse.ArgumentParser()
    p.add_argument("--runs", nargs="+", required=True)
    p.add_argument("--val", default="data/dataset/val.jsonl")
    p.add_argument("--thresholds", nargs="*", default=None)
    p.add_argument("--cpu", action="store_true")
    args = p.parse_args()
    device = torch.device("cuda" if (torch.cuda.is_available() and not args.cpu) else "cpu")
    amp = torch.bfloat16 if device.type == "cuda" else None

    members = []
    for r in args.runs:
        cfg, lm, tok, model = load_run(r, device)
        set_hf_env(cfg)
        ds = JsonlDataset(args.val, tok, lm, cfg.max_chunks, cfg.max_seq_len)
        collator = ChunkCollator(tok.pad_token_id)
        sampler = TokenBudgetBatchSampler(doc_lengths(ds), max_tokens=cfg.max_tokens,
                                          max_docs=cfg.batch_size, seed=cfg.seed, shuffle=False)
        loader = DataLoader(ds, batch_sampler=sampler, collate_fn=collator, num_workers=0)
        lg = collect_logits(model, loader, device, amp)
        members.append((r, cfg, lm, lg))
        del model; torch.cuda.empty_cache()
    print(f"集成 {len(members)} 成员: {[m[0] for m in members]}")

    # 对齐校验：所有成员 true 标签必须一致
    base_lm = members[0][2]; base_lg = members[0][3]
    for r, _, _, lg in members[1:]:
        for d in SINGLE + MULTI:
            assert np.array_equal(lg[d]["true"], base_lg[d]["true"]), f"{r} 与 base 的 {d} true 不一致"
    print("成员 true 标签对齐 ✓")

    # 加载各成员 multi 阈值
    thrs = {}
    if args.thresholds:
        for r, thr_path in zip(args.runs, args.thresholds):
            thrs[r] = load_thr(thr_path)

    # 平均概率
    from labels import DIMS
    n = len(base_lg["keep"]["true"])
    probs = {}
    for d in SINGLE:
        acc = np.mean([softmax(m[3][d]["logits"]) for m in members], axis=0)
        probs[d] = acc
    for d in MULTI:
        acc = np.mean([1/(1+np.exp(-m[3][d]["logits"])) for m in members], axis=0)
        probs[d] = acc
    # 阈值：成员各自阈值平均（近似），或 0.5
    multi_thr = {}
    for d in MULTI:
        cls = base_lm.dims[d].classes
        per_member = []
        for r, cfg, _, _ in members:
            t = thrs.get(r)
            if t and d in t:
                per_member.append([t[d][c] if isinstance(t[d], dict) else t[d] for c in cls])
            else:
                per_member.append([0.5]*len(cls))
        multi_thr[d] = np.mean(per_member, axis=0)

    preds = {}
    for d in SINGLE:
        yt = base_lg[d]["true"]; pred = probs[d].argmax(-1)
        preds[d] = {"true": yt, "pred": pred}
    for d in MULTI:
        yt = base_lg[d]["true"]; pred = (probs[d] >= multi_thr[d][None, :]).astype(int)
        preds[d] = {"true": yt, "pred": pred}

    metrics = evaluate(preds, base_lm)
    print("\n=== 集成结果 ===")
    for d in SINGLE + MULTI:
        m = metrics[d]
        key = "acc" if d in SINGLE else "f1_weighted"
        print(f"  {d:14s} {key}={m[key]:.3f}  macro={m['f1_macro']:.3f}")
    c = metrics["_composite"]
    print(f"  → primary={c['primary_mean']:.4f}  macro={c['f1_macro_mean']:.4f}  exact={metrics['_exact_match']:.4f}")
    # 各单成员对比
    print("\n  成员单独:")
    for r, _, lm, lg in members:
        from evaluate import evaluate_logits
        mt = {d: thrs.get(r, {}).get(d, 0.5) for d in MULTI} if thrs.get(r) else None
        # 重建 per-class
        mt2 = None
        if thrs.get(r):
            mt2 = {}
            for d in MULTI:
                cls = lm.dims[d].classes; t = thrs[r]
                if d in t: mt2[d] = np.array([t[d][c] if isinstance(t[d],dict) else t[d] for c in cls])
        mm = evaluate_logits(lg, lm, mt2)
        cc = mm["_composite"]
        print(f"    {r}: primary={cc['primary_mean']:.4f} macro={cc['f1_macro_mean']:.4f} exact={mm['_exact_match']:.4f}")


if __name__ == "__main__":
    main()
