#!/usr/bin/env python3
"""按 (keep, role) 双键分层 k-fold CV：每折生成 train/val jsonl，逐折 subprocess 跑 train.py，汇总。

比单次 159-val split 给更稳的"测试"估计（role acc SE~0.035，v1/v2/full 在单 split 上统计并列）。
**重要**：必须把当前最优配置（head-type/ls-per-head/lora-r/w-*/...）透传给每折，否则静默跑 v1 等价 CV。
用法:
  python3 training/folds.py --mode lora --all data/dataset/all.jsonl \
      --label2id data/dataset/label2id.json --folds 5 --epochs 15 \
      --out-root training/runs/lora_v3_cv \
      --head-type mlp --head-hidden 512 --ls-per-head '{"role":0.1}' \
      --lora-r 32 --lora-alpha 64 --w-role 1.5 --w-qwl 1.3
"""
from __future__ import annotations
import sys, os, json, argparse, subprocess, random
from collections import defaultdict

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))


def stratified_folds(rows, k, seed):
    """按 (keep, role) 双键分层分到 k 折，使 keep 与 role 分布都尽量均衡（稀有 role 类分散）。"""
    by_key = defaultdict(list)
    for r in rows:
        key = (r.get("keep", "keep"), r.get("role", "null"))
        by_key[key].append(r)
    folds = [[] for _ in range(k)]
    rng = random.Random(seed)
    # 按类大小降序分（大类先分，保证均衡；稀有类最后散开）
    for key in sorted(by_key, key=lambda kk: -len(by_key[kk])):
        lst = by_key[key][:]; rng.shuffle(lst)
        for i, r in enumerate(lst):
            folds[i % k].append(r)
    return folds


def main():
    p = argparse.ArgumentParser()
    p.add_argument("--mode", default="lora", choices=["frozen", "lora", "full"])
    p.add_argument("--all", required=True)
    p.add_argument("--label2id", required=True)
    p.add_argument("--folds", type=int, default=5)
    p.add_argument("--epochs", type=int, default=12)
    p.add_argument("--out-root", required=True)
    p.add_argument("--seed", type=int, default=42)
    # ---- 透传给 train.py 的超参（与当前最优配置一致）----
    p.add_argument("--lr", type=float, default=None)
    p.add_argument("--lr-heads", type=float, default=None)
    p.add_argument("--batch-size", type=int, default=None)
    p.add_argument("--grad-accum", type=int, default=None)
    p.add_argument("--max-tokens", type=int, default=None)
    p.add_argument("--head-dropout", type=float, default=None)
    p.add_argument("--patience", type=int, default=None)
    p.add_argument("--max-chunks", type=int, default=None)
    p.add_argument("--head-type", default=None, choices=[None, "linear", "mlp"])
    p.add_argument("--head-hidden", type=int, default=None)
    p.add_argument("--label-smoothing", type=float, default=None)
    p.add_argument("--ls-per-head", default=None)
    p.add_argument("--lora-r", type=int, default=None)
    p.add_argument("--lora-alpha", type=int, default=None)
    p.add_argument("--class-weights", default=None, choices=[None, "none", "inverse"])
    p.add_argument("--pos-weight-cap", type=float, default=None)
    p.add_argument("--heads", default=None, help="单/子任务：逗号分隔的头名（如 role）")
    for key in ("--w-keep", "--w-qwl", "--w-role", "--w-seed", "--w-signal"):
        p.add_argument(key, type=float, default=None, dest=key[2:].replace("-", "_"))
    p.add_argument("--cpu", action="store_true")
    args = p.parse_args()

    rows = [json.loads(l) for l in open(args.all, encoding="utf-8")]
    folds = stratified_folds(rows, args.folds, args.seed)
    out_root = args.out_root
    os.makedirs(out_root, exist_ok=True)
    here = os.path.dirname(os.path.abspath(__file__))
    summaries = []

    for i in range(args.folds):
        val = folds[i]
        train = [r for j in range(args.folds) if j != i for r in folds[j]]
        fold_dir = os.path.join(out_root, f"fold{i}")
        os.makedirs(fold_dir, exist_ok=True)
        with open(os.path.join(fold_dir, "train.jsonl"), "w", encoding="utf-8") as f:
            for r in train:
                f.write(json.dumps(r, ensure_ascii=False) + "\n")
        with open(os.path.join(fold_dir, "val.jsonl"), "w", encoding="utf-8") as f:
            for r in val:
                f.write(json.dumps(r, ensure_ascii=False) + "\n")
        print(f"[fold {i+1}/{args.folds}] train={len(train)} val={len(val)}", flush=True)

        cmd = [sys.executable, os.path.join(here, "train.py"),
               "--mode", args.mode,
               "--train", os.path.join(fold_dir, "train.jsonl"),
               "--val", os.path.join(fold_dir, "val.jsonl"),
               "--label2id", args.label2id,
               "--out", fold_dir, "--epochs", str(args.epochs), "--seed", str(args.seed + i)]
        passthrough = [
            ("--lr", args.lr), ("--lr-heads", args.lr_heads),
            ("--batch-size", args.batch_size), ("--grad-accum", args.grad_accum),
            ("--max-tokens", args.max_tokens),
            ("--head-dropout", args.head_dropout), ("--patience", args.patience),
            ("--max-chunks", args.max_chunks), ("--head-type", args.head_type),
            ("--head-hidden", args.head_hidden), ("--label-smoothing", args.label_smoothing),
            ("--ls-per-head", args.ls_per_head),
            ("--lora-r", args.lora_r), ("--lora-alpha", args.lora_alpha),
            ("--class-weights", args.class_weights), ("--pos-weight-cap", args.pos_weight_cap),
            ("--w-keep", args.w_keep), ("--w-qwl", args.w_qwl), ("--w-role", args.w_role),
            ("--w-seed", args.w_seed), ("--w-signal", args.w_signal),
            ("--heads", args.heads),
        ]
        for k, v in passthrough:
            if v is not None:
                cmd += [k, str(v)]
        if args.cpu:
            cmd.append("--cpu")
        rc = subprocess.call(cmd)
        sf = os.path.join(fold_dir, "summary.json")
        if rc == 0 and os.path.exists(sf):
            summaries.append(json.load(open(sf, encoding="utf-8")))
        else:
            print(f"[fold {i+1}] 训练失败 rc={rc}", flush=True)

    if summaries:
        import numpy as np
        agg = {
            "mode": args.mode, "folds": len(summaries),
            "primary_mean": float(np.mean([s["primary_mean"] for s in summaries])),
            "primary_std": float(np.std([s["primary_mean"] for s in summaries])),
            "f1_macro_mean": float(np.mean([s["f1_macro_mean"] for s in summaries])),
            "f1_macro_std": float(np.std([s["f1_macro_mean"] for s in summaries])),
            "exact_match": float(np.mean([s["exact_match"] for s in summaries])),
            "exact_std": float(np.std([s["exact_match"] for s in summaries])),
            "per_fold": [{"fold": i, **{k: s[k] for k in ("primary_mean", "f1_macro_mean", "exact_match")}}
                         for i, s in enumerate(summaries)],
        }
        with open(os.path.join(out_root, "cv_summary.json"), "w", encoding="utf-8") as f:
            json.dump(agg, f, ensure_ascii=False, indent=2)
        print("\n" + "=" * 64)
        print(json.dumps(agg, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
