#!/usr/bin/env python3
"""逐类错误分析：重载某 run 的最佳权重，在 val 上对齐到原始文档，
打印 (1) 带类名的逐类 P/R/F1/support；(2) 每个头 top confusion 错分对；
(3) 指定头的错分样例（真实类→预测类 + token 长度 + 文本片段）。

用法:
  python3 training/error_analysis.py --run training/runs/lora_v1 \
      --val data/dataset/val.jsonl --show-heads role qwl_layers --n-examples 6
"""
from __future__ import annotations
import sys, os, json, argparse
from contextlib import nullcontext
from collections import Counter

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
os.environ.setdefault("HF_ENDPOINT", "https://hf-mirror.com")
os.environ.setdefault("HF_HUB_OFFLINE", "1")
os.environ.setdefault("TRANSFORMERS_OFFLINE", "1")
os.environ.setdefault("TOKENIZERS_PARALLELISM", "false")

import numpy as np
import torch
from sklearn.metrics import classification_report, confusion_matrix
from torch.utils.data import DataLoader

from config import set_hf_env
from labels import LabelMap, SINGLE, MULTI, ROLE_NULL
from data import JsonlDataset, ChunkCollator, TokenBudgetBatchSampler, doc_lengths
from predict import load_run


def load_raw_text(val_path, tok, max_chunks, max_seq_len):
    """复刻 JsonlDataset 的过滤逻辑，保留每个 sample 的原始文本（用于错分样例）。"""
    rows = [json.loads(l) for l in open(val_path, encoding="utf-8")]
    texts = []
    for r in rows:
        chunks = [c for c in (r.get("chunks") or [r.get("text", "")]) if c and c.strip()]
        if not chunks:
            continue
        chunks = chunks[:max_chunks]
        # 复刻 token 过滤：至少要有块能 encode 出 >=2 token
        ok = any(len(tok.encode(c, add_special_tokens=True, truncation=True,
                                max_length=max_seq_len)) >= 2 for c in chunks)
        if not ok:
            continue
        texts.append(" / ".join(chunks))
    return texts


@torch.no_grad()
def collect_preds_indexed(model, loader, sampler, device, amp):
    """跑 loader，同时记录每个预测对应的 sample 下标（shuffle=False 的 sampler 可复现）。
    只收集 model.active_heads 的维度。"""
    active = list(getattr(model, "active_heads", None) or list(SINGLE) + list(MULTI))
    model.eval()
    idx_order, all_true, all_pred = [], {d: [] for d in active}, {d: [] for d in active}
    for batch_idx, batch in zip(sampler, loader):
        ids = batch["input_ids"].to(device)
        mask = batch["attention_mask"].to(device)
        dcc = batch["doc_chunk_counts"].to(device)
        ctx = torch.autocast(device_type="cuda", dtype=amp) if amp else nullcontext()
        with ctx:
            _, logits = model(ids, mask, dcc, labels=None)
        for d in active:
            if d in SINGLE:
                all_pred[d].append(logits[d].argmax(-1).cpu().numpy())
            else:
                pred = (torch.sigmoid(logits[d].float()) >= 0.5).long().cpu().numpy()
                all_pred[d].append(pred)
            all_true[d].append(batch["labels"][d].numpy())
        idx_order.extend(batch_idx)
    preds = {d: {"true": np.concatenate(all_true[d]), "pred": np.concatenate(all_pred[d])}
             for d in active}
    return preds, np.array(idx_order)


def head_report(dim, yt, yp, classes):
    print(f"\n{'='*70}\n[{dim}]  ({'single' if dim in SINGLE else 'multi'}  {len(classes)} 类)")
    print(classification_report(yt, yp, labels=range(len(classes)),
                                target_names=classes, zero_division=0, digits=3))
    # confusion top 错分对（single: 真类→预类；multi: 每类漏检 FN / 误检 FP）
    if dim in SINGLE:
        cm = confusion_matrix(yt, yp, labels=range(len(classes)))
        pairs = [(int(cm[i, j]), classes[i], classes[j])
                 for i in range(len(classes)) for j in range(len(classes)) if i != j and cm[i, j] > 0]
        pairs.sort(reverse=True)
        if pairs:
            print(f"  top 错分（真→预）:")
            for n, a, b in pairs[:6]:
                print(f"    {n:>3}  {a}  →  {b}")
    else:  # multilabel：逐类 FN(漏)/FP(误)
        yt2, yp2 = np.asarray(yt), np.asarray(yp)
        per = []
        for c in range(len(classes)):
            fn = int(((yt2[:, c] == 1) & (yp2[:, c] == 0)).sum())
            fp = int(((yt2[:, c] == 0) & (yp2[:, c] == 1)).sum())
            if fn or fp:
                per.append((fn, fp, classes[c]))
        per.sort(key=lambda t: t[0] + t[1], reverse=True)
        if per:
            print(f"  逐类 漏检FN/误检FP:")
            for fn, fp, c in per[:8]:
                print(f"    {c:>14}  FN漏={fn}  FP误={fp}")


def show_miscls(dim, yt, yp, classes, idx_order, texts, labels_raw, n):
    """展示某头的前 n 个错分样例。labels_raw: {dim: 原始字符串值 list} 对齐 sample。"""
    role_mask = (yt != ROLE_NULL) if dim == "role" else np.ones(yt.shape[0], bool)
    wrong = np.where(role_mask & (yt != yp if dim in SINGLE else (yt != yp).any(1)))[0]
    print(f"\n  --- 错分样例（前 {min(n,len(wrong))}/{len(wrong)} 个）---")
    for k in wrong[:n]:
        si = idx_order[k]
        raw = labels_raw[dim][si]
        if dim in SINGLE:
            pred_v = int(yp[k]); pred_s = classes[pred_v] if 0 <= pred_v < len(classes) else f"?{pred_v}"
            true_s = classes[int(yt[k])] if yt[k] != ROLE_NULL else "null"
        else:
            pred_v = yp[k].astype(int)
            pred_s = ",".join(c for c, b in zip(classes, pred_v) if b) or "(空)"
            true_s = raw if isinstance(raw, list) else (raw or "(空)")
        snippet = texts[si].replace("\n", " ")[:160]
        print(f"    [#{si}] 真={true_s}  预={pred_s}")
        print(f"          …{snippet}")


def main():
    p = argparse.ArgumentParser()
    p.add_argument("--run", required=True)
    p.add_argument("--val", default="data/dataset/val.jsonl")
    p.add_argument("--show-heads", nargs="*", default=["role", "qwl_layers"])
    p.add_argument("--n-examples", type=int, default=6)
    p.add_argument("--cpu", action="store_true")
    args = p.parse_args()

    device = torch.device("cuda" if (torch.cuda.is_available() and not args.cpu) else "cpu")
    amp = torch.bfloat16 if device.type == "cuda" else None
    cfg, lm, tok, model = load_run(args.run, device)
    set_hf_env(cfg)
    print(f"[run] {args.run} mode={cfg.mode} device={device}")

    val_ds = JsonlDataset(args.val, tok, lm, cfg.max_chunks, cfg.max_seq_len)
    texts = load_raw_text(args.val, tok, cfg.max_chunks, cfg.max_seq_len)
    assert len(texts) == len(val_ds), f"对齐失败 {len(texts)} vs {len(val_ds)}"
    # 原始标签字符串（对齐 sample 顺序）
    rows = [json.loads(l) for l in open(args.val, encoding="utf-8")]
    kept = []
    for r in rows:
        chunks = [c for c in (r.get("chunks") or [r.get("text", "")]) if c and c.strip()]
        if not chunks:
            continue
        chunks = chunks[:cfg.max_chunks]
        if any(len(tok.encode(c, add_special_tokens=True, truncation=True,
                              max_length=cfg.max_seq_len)) >= 2 for c in chunks):
            kept.append(r)
    labels_raw = {d: [r.get(d) for r in kept] for d in SINGLE + MULTI}

    collator = ChunkCollator(tok.pad_token_id)
    sampler = TokenBudgetBatchSampler(doc_lengths(val_ds), max_tokens=cfg.max_tokens,
                                      max_docs=cfg.batch_size, seed=cfg.seed, shuffle=False)
    loader = DataLoader(val_ds, batch_sampler=sampler, collate_fn=collator, num_workers=0)
    preds, idx_order = collect_preds_indexed(model, loader, iter(sampler._batches()), device, amp)

    print(f"\n[对齐] {len(idx_order)} 样本，顺序与原始 val 文档对齐 ✓")
    active = list(getattr(model, "active_heads", None) or list(SINGLE) + list(MULTI))
    for dim in active:
        yt, yp = preds[dim]["true"], preds[dim]["pred"]
        if dim == "role":
            m = yt != ROLE_NULL
            head_report(dim, yt[m], yp[m], lm.dims[dim].classes)
        elif dim in SINGLE:
            head_report(dim, yt, yp, lm.dims[dim].classes)
        else:
            head_report(dim, yt, yp, lm.dims[dim].classes)

    show_heads = [h for h in (args.show_heads or active) if h in active]
    for dim in show_heads:
        yt, yp = preds[dim]["true"], preds[dim]["pred"]
        if dim == "role":
            m = yt != ROLE_NULL
            print(f"\n{'='*70}\n[错分样例: {dim}]")
            show_miscls(dim, yt[m], yp[m], lm.dims[dim].classes,
                        idx_order[m], texts, {dim: labels_raw[dim]}, args.n_examples)
        else:
            print(f"\n{'='*70}\n[错分样例: {dim}]")
            show_miscls(dim, yt, yp, lm.dims[dim].classes,
                        idx_order, texts, labels_raw, args.n_examples)


if __name__ == "__main__":
    main()
