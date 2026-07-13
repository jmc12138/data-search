#!/usr/bin/env python3
"""multi 头阈值扫描：默认 0.5 从未调过。对每个 multi 类独立找 F1 最优阈值，
报告 before/after 的 weighted-F1 / macro-F1 / composite，阈值存入 run 目录。

  python3 training/threshold_sweep.py --run training/runs/lora_v2 --val data/dataset/val.jsonl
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
from sklearn.metrics import f1_score

from config import set_hf_env
from labels import LabelMap, MULTI
from data import JsonlDataset, ChunkCollator, TokenBudgetBatchSampler, doc_lengths
from predict import load_run
from evaluate import collect_logits, evaluate_logits


def per_class_thresholds(prob, yt):
    """对每个类独立扫阈值，找该类 F1 最优。prob,(N,n) 概率；yt,(N,n) 0/1。"""
    n = prob.shape[1]
    best = np.full(n, 0.5)
    grid = np.arange(0.20, 0.66, 0.025)
    for c in range(n):
        yc = yt[:, c]
        if yc.sum() == 0:   # val 无正样本，保留 0.5
            continue
        best_f1, best_t = -1, 0.5
        for t in grid:
            pc = (prob[:, c] >= t).astype(int)
            f1 = f1_score(yc, pc, zero_division=0)
            if f1 > best_f1:
                best_f1, best_t = f1, t
        best[c] = best_t
    return best


def main():
    p = argparse.ArgumentParser()
    p.add_argument("--run", required=True)
    p.add_argument("--val", default="data/dataset/val.jsonl")
    p.add_argument("--cpu", action="store_true")
    args = p.parse_args()
    device = torch.device("cuda" if (torch.cuda.is_available() and not args.cpu) else "cpu")
    amp = torch.bfloat16 if device.type == "cuda" else None
    cfg, lm, tok, model = load_run(args.run, device)
    set_hf_env(cfg)

    ds = JsonlDataset(args.val, tok, lm, cfg.max_chunks, cfg.max_seq_len)
    collator = ChunkCollator(tok.pad_token_id)
    sampler = TokenBudgetBatchSampler(doc_lengths(ds), max_tokens=cfg.max_tokens,
                                      max_docs=cfg.batch_size, seed=cfg.seed, shuffle=False)
    loader = DataLoader(ds, batch_sampler=sampler, collate_fn=collator, num_workers=0)
    lg = collect_logits(model, loader, device, amp)

    print(f"=== 阈值扫描 @ {args.run} (val={len(ds)}) ===")
    thr = {}
    for d in MULTI:
        if d not in lg:        # 单任务模型可能不含该多头
            continue
        logits = lg[d]["logits"]; yt = lg[d]["true"]
        prob = 1.0 / (1.0 + np.exp(-logits))
        names = lm.dims[d].classes
        best = per_class_thresholds(prob, yt)
        thr[d] = best.tolist()
        m0 = evaluate_logits(lg, lm)[d]
        m1 = evaluate_logits(lg, lm, {d: best})[d]
        print(f"\n[{d}]  before(0.5): w_f1={m0['f1_weighted']:.3f} macro={m0['f1_macro']:.3f}"
              f"  → after: w_f1={m1['f1_weighted']:.3f} macro={m1['f1_macro']:.3f}")
        for i, nm in enumerate(names):
            print(f"    {nm:>14}  thr={best[i]:.3f}")

    # composite 对比（全部维度，single 不受阈值影响）
    comp0 = evaluate_logits(lg, lm)["_composite"]
    comp1 = evaluate_logits(lg, lm, thr)["_composite"]
    em0 = evaluate_logits(lg, lm)["_exact_match"]
    em1 = evaluate_logits(lg, lm, thr)["_exact_match"]
    print(f"\ncomposite primary: {comp0['primary_mean']:.4f} → {comp1['primary_mean']:.4f}"
          f"  | macro: {comp0['f1_macro_mean']:.4f} → {comp1['f1_macro_mean']:.4f}"
          f"  | exact: {em0:.4f} → {em1:.4f}")
    with open(os.path.join(args.run, "thresholds.json"), "w", encoding="utf-8") as f:
        json.dump({"thresholds": {d: {lm.dims[d].classes[i]: round(t, 3) for i, t in enumerate(arr)}
                                  for d, arr in thr.items()},
                   "primary_0.5": comp0["primary_mean"], "primary_tuned": comp1["primary_mean"],
                   "macro_0.5": comp0["f1_macro_mean"], "macro_tuned": comp1["f1_macro_mean"],
                   "exact_0.5": em0, "exact_tuned": em1}, f, ensure_ascii=False, indent=2)
    print(f"→ 阈值已存 {args.run}/thresholds.json")


if __name__ == "__main__":
    main()
