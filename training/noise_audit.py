#!/usr/bin/env python3
"""训练集噪声审计：用 best 模型重预测 train，找「高置信且与 gold 不符」的样本 = 疑似错标/本质模糊。
这给出 accuracy 的不可约下限 ~(1 - noise_rate)。

  python3 training/noise_audit.py --run training/runs/lora_v2 --train data/dataset/train.jsonl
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
from evaluate import collect_logits_indexed
from error_analysis import load_raw_text


def softmax(x):
    x = x - x.max(-1, keepdims=True)
    e = np.exp(x); return e / e.sum(-1, keepdims=True)


def main():
    p = argparse.ArgumentParser()
    p.add_argument("--run", required=True)
    p.add_argument("--train", default="data/dataset/train.jsonl")
    p.add_argument("--conf", type=float, default=0.85, help="高置信阈值（softmax/sigmoid）")
    p.add_argument("--top", type=int, default=40)
    p.add_argument("--cpu", action="store_true")
    args = p.parse_args()
    device = torch.device("cuda" if (torch.cuda.is_available() and not args.cpu) else "cpu")
    amp = torch.bfloat16 if device.type == "cuda" else None
    cfg, lm, tok, model = load_run(args.run, device)
    set_hf_env(cfg)

    ds = JsonlDataset(args.train, tok, lm, cfg.max_chunks, cfg.max_seq_len)
    texts = load_raw_text(args.train, tok, cfg.max_chunks, cfg.max_seq_len)
    collator = ChunkCollator(tok.pad_token_id)
    sampler = TokenBudgetBatchSampler(doc_lengths(ds), max_tokens=cfg.max_tokens,
                                      max_docs=cfg.batch_size, seed=cfg.seed, shuffle=False)
    loader = DataLoader(ds, batch_sampler=sampler, collate_fn=collator, num_workers=0)
    lg, idx_order = collect_logits_indexed(model, loader, iter(sampler._batches()), device, amp)
    N = len(ds)

    print(f"=== 训练集噪声审计 @ {args.run} (N={N}, conf≥{args.conf}) ===")
    print("「高置信但判错」≈ 疑似错标 或 本质模糊（非纯模型欠拟合）\n")
    cands = []  # (head, file_idx, gold, pred, conf)
    for d in SINGLE:
        if d not in lg:        # 单任务模型只含一个头
            continue
        sm = softmax(lg[d]["logits"]); yt = lg[d]["true"]; pred = sm.argmax(-1)
        mask = (sm.max(-1) >= args.conf)
        if d == "role":
            mask &= (yt != ROLE_NULL); wrong = mask & (pred != yt)
        else:
            wrong = mask & (pred != yt)
        rate = wrong.sum() / max(mask.sum(), 1)
        print(f"  [{d:12s}] 高置信={mask.sum():>4}/{N}  其中判错={wrong.sum():>3}  "
              f"(高置信错误率 {rate*100:.1f}%，占全集 {wrong.sum()/N*100:.1f}%)")
        for k in np.where(wrong)[0][:args.top]:
            si = int(idx_order[k])
            cands.append((d, si, lm.dims[d].classes[int(yt[k])] if yt[k] != ROLE_NULL else "null",
                          lm.dims[d].classes[int(pred[k])], float(sm[k].max())))
    for d in MULTI:
        if d not in lg:
            continue
        prob = 1.0 / (1.0 + np.exp(-lg[d]["logits"])); yt = lg[d]["true"]
        names = lm.dims[d].classes
        fp_hi = (prob >= args.conf) & (yt == 0)
        fn_hi = (prob <= 1 - args.conf) & (yt == 1)
        n_fp, n_fn = int(fp_hi.sum()), int(fn_hi.sum())
        print(f"  [{d:12s}] 高置信误检(FP,疑似漏标)={n_fp}  高置信漏检(FN,疑似误标)={n_fn}")
        for c in range(len(names)):
            for k in np.where(fn_hi[:, c])[0][:3]:
                cands.append((d, int(idx_order[k]), names[c], "(空/未含)", float(prob[k, c])))
            for k in np.where(fp_hi[:, c])[0][:3]:
                cands.append((d, int(idx_order[k]), "(空)", names[c], float(prob[k, c])))

    print(f"\n--- 疑似错标样例（前 {min(args.top,len(cands))}/{len(cands)}，附文本片段）---")
    rows = [json.loads(l) for l in open(args.train, encoding="utf-8")]
    kept = []
    for r in rows:
        chunks = [c for c in (r.get("chunks") or [r.get("text", "")]) if c and c.strip()]
        if not chunks: continue
        if any(len(tok.encode(c, add_special_tokens=True, truncation=True, max_length=cfg.max_seq_len)) >= 2
               for c in chunks[:cfg.max_chunks]):
            kept.append(r)
    for d, si, gold, pred, conf in cands[:args.top]:
        raw = kept[si].get(d)
        print(f"  [file#{si}] {d}: gold={gold}(raw={raw}) 预={pred} conf={conf:.2f}")
        print(f"        …{texts[si].replace(chr(10),' ')[:140]}")
    out = [{"file_idx": si, "id": kept[si].get("id", ""), "head": d,
            "gold": g, "pred": p, "conf": round(c, 3)} for d, si, g, p, c in cands]
    with open(os.path.join(args.run, "noise_audit.json"), "w", encoding="utf-8") as f:
        json.dump({"N": N, "conf_thresh": args.conf, "n_candidates": len(cands),
                   "candidates": out[:200]}, f, ensure_ascii=False, indent=2)
    print(f"\n→ {args.run}/noise_audit.json （{len(cands)} 候选，疑似错标/模糊）")


if __name__ == "__main__":
    main()
