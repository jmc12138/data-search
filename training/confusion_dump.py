#!/usr/bin/env python3
"""dump 某 run 在 val 上的逐头混淆矩阵 + 每类 P/R/F1 + 错分样本索引（对齐原始 val 文档）。
single 头：NxN 混淆矩阵（行=gold，列=pred）。multi 头：每类 TP/FP/FN/TN。
multi 阈值取 run 的 thresholds.json（若有）否则 0.5。

  python3 training/confusion_dump.py --run training/runs/lora_v2 --val data/dataset/val.jsonl
输出：stdout 打印矩阵；<run>/confusion_dump.json 供分析 agent 读取。
"""
from __future__ import annotations
import sys, os, json, argparse

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
os.environ.setdefault("HF_ENDPOINT", "https://hf-mirror.com")
os.environ.setdefault("HF_HUB_OFFLINE", "1")
os.environ.setdefault("TRANSFORMERS_OFFLINE", "1")
os.environ.setdefault("TOKENIZERS_PARALLELISM", "false")

import numpy as np
import torch
from torch.utils.data import DataLoader

from config import set_hf_env
from labels import SINGLE, MULTI, ROLE_NULL
from data import JsonlDataset, ChunkCollator, TokenBudgetBatchSampler, doc_lengths
from predict import load_run
from evaluate import collect_logits_indexed
from error_analysis import load_raw_text


def load_thr(run):
    p = os.path.join(run, "thresholds.json")
    if not os.path.exists(p):
        return {}
    raw = json.load(open(p, encoding="utf-8"))
    return raw.get("thresholds", raw)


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
    thr = load_thr(args.run)
    active = list(getattr(model, "active_heads", None) or list(SINGLE) + list(MULTI))

    ds = JsonlDataset(args.val, tok, lm, cfg.max_chunks, cfg.max_seq_len)
    collator = ChunkCollator(tok.pad_token_id)
    sampler = TokenBudgetBatchSampler(doc_lengths(ds), max_tokens=cfg.max_tokens,
                                      max_docs=cfg.batch_size, seed=cfg.seed, shuffle=False)
    loader = DataLoader(ds, batch_sampler=sampler, collate_fn=collator, num_workers=0)
    lg, idx_order = collect_logits_indexed(model, loader, iter(sampler._batches()), device, amp)
    texts = load_raw_text(args.val, tok, cfg.max_chunks, cfg.max_seq_len)  # 对齐 Dataset（过滤后）

    def snippet(fi):
        return (texts[fi].replace("\n", " ")[:160]) if 0 <= fi < len(texts) else ""

    dump = {"run": args.run, "active_heads": active, "heads": {}}
    for d in active:
        classes = lm.dims[d].classes
        logits = lg[d]["logits"]; yt = lg[d]["true"]
        if d in SINGLE:
            yp = logits.argmax(-1)
            if d == "role":
                m = yt != ROLE_NULL
                yt_e, yp_e, idx_e = yt[m], yp[m], idx_order[m]
            else:
                yt_e, yp_e, idx_e = yt, yp, idx_order
            n = len(classes)
            cm = np.zeros((n, n), dtype=int)
            for g, pr in zip(yt_e, yp_e):
                cm[g, pr] += 1
            # 每类 P/R/F1（在评估集上）
            per = {}
            for c in range(n):
                tp = int(cm[c, c]); fp = int(cm[:, c].sum() - tp); fn = int(cm[c, :].sum() - tp)
                p_ = tp / (tp + fp) if tp + fp else 0.0
                r_ = tp / (tp + fn) if tp + fn else 0.0
                f1 = 2 * p_ * r_ / (p_ + r_) if p_ + r_ else 0.0
                per[classes[c]] = {"P": round(p_, 3), "R": round(r_, 3), "F1": round(f1, 3),
                                   "support": int(cm[c, :].sum())}
            # 错分样本（gold→pred），附 file_idx
            errors = []
            for k in range(len(yt_e)):
                if yt_e[k] != yp_e[k]:
                    errors.append({"file_idx": int(idx_e[k]),
                                   "gold": classes[int(yt_e[k])], "pred": classes[int(yp_e[k])],
                                   "snippet": snippet(int(idx_e[k]))})
            dump["heads"][d] = {"type": "single", "classes": classes,
                                "matrix": cm.tolist(), "per_class": per, "errors": errors,
                                "n_scored": int(len(yt_e))}
        else:
            prob = 1.0 / (1.0 + np.exp(-logits))
            t = thr.get(d, 0.5)
            if isinstance(t, dict):
                tvec = np.array([t.get(c, 0.5) for c in classes])
            else:
                tvec = np.full(len(classes), t)
            yp = (prob >= tvec[None, :]).astype(int)
            per = {}
            errors = []
            for c, cname in enumerate(classes):
                tp = int(((yt[:, c] == 1) & (yp[:, c] == 1)).sum())
                fp = int(((yt[:, c] == 0) & (yp[:, c] == 1)).sum())
                fn = int(((yt[:, c] == 1) & (yp[:, c] == 0)).sum())
                tn = int(((yt[:, c] == 0) & (yp[:, c] == 0)).sum())
                p_ = tp / (tp + fp) if tp + fp else 0.0
                r_ = tp / (tp + fn) if tp + fn else 0.0
                f1 = 2 * p_ * r_ / (p_ + r_) if p_ + r_ else 0.0
                per[cname] = {"P": round(p_, 3), "R": round(r_, 3), "F1": round(f1, 3),
                              "TP": tp, "FP": fp, "FN": fn, "TN": tn,
                              "support": int(yt[:, c].sum())}
            # 错分样本（任一类 FP 或 FN）
            wrong_mask = (yt != yp).any(1)
            for k in np.where(wrong_mask)[0]:
                fi = int(idx_order[k])
                gold_c = [classes[c] for c in range(len(classes)) if yt[k, c] == 1]
                pred_c = [classes[c] for c in range(len(classes)) if yp[k, c] == 1]
                errors.append({"file_idx": fi, "gold": gold_c, "pred": pred_c, "snippet": snippet(fi)})
            dump["heads"][d] = {"type": "multi", "classes": classes,
                                "per_class": per, "errors": errors, "n": int(len(yt))}

    out = os.path.join(args.run, "confusion_dump.json")
    with open(out, "w", encoding="utf-8") as f:
        json.dump(dump, f, ensure_ascii=False, indent=2)

    # ---- 打印 ----
    print(f"\n{'='*90}\n混淆矩阵 @ {args.run} (val={len(ds)})  [行=gold, 列=pred]\n{'='*90}")
    for d in active:
        h = dump["heads"][d]
        classes = h["classes"]
        print(f"\n### [{d}]  ({h['type']}, {len(classes)} 类)")
        if h["type"] == "single":
            cm = np.array(h["matrix"])
            cw = max(6, max(len(c) for c in classes) + 1)
            hdr = "gold\\pred".ljust(cw) + "".join(c[:cw-1].ljust(cw) for c in classes) + "| recall"
            print(hdr); print("-" * len(hdr))
            for i, cname in enumerate(classes):
                row = cname[:cw-1].ljust(cw)
                tot = cm[i].sum()
                for j in range(len(classes)):
                    cell = str(cm[i, j]) if cm[i, j] else "."
                    row += cell.ljust(cw)
                rec = cm[i, i] / tot if tot else 0
                row += f"| {rec:.2f}"
                print(row)
            print(f"  (n_scored={h['n_scored']}, accuracy={np.trace(cm)/max(cm.sum(),1):.3f})")
        else:
            print(f"  {'类':<22}{'P':>7}{'R':>7}{'F1':>7}{'TP':>5}{'FP':>5}{'FN':>5}{'support':>9}")
            for cname, m in h["per_class"].items():
                print(f"  {cname:<22}{m['P']:>7.3f}{m['R']:>7.3f}{m['F1']:>7.3f}"
                      f"{m['TP']:>5}{m['FP']:>5}{m['FN']:>5}{m['support']:>9}")
        # 每类 F1 升序 → 最弱类
        pc = h["per_class"]
        weakest = sorted(pc.items(), key=lambda kv: (kv[1].get("F1", kv[1].get("F1")),))[:3]
        print(f"  最弱类(F1): {[(c, m['F1']) for c, m in weakest]}")
    print(f"\n→ {out}")


if __name__ == "__main__":
    main()
