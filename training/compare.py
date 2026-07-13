#!/usr/bin/env python3
"""对比多个 run（frozen / lora / 全量 / 各优化版）的指标，打印胜负表。

每个 run 目录下需有 summary.json（单次）或 cv_summary.json（k-fold）。用法:
  python3 training/compare.py --runs training/runs/frozen_v1 training/runs/lora_v1
  python3 training/compare.py --dirs training/runs      # 扫目录下所有 run
"""
from __future__ import annotations
import sys, os, json, argparse


def load_run(d):
    out = {"run": os.path.basename(os.path.normpath(d)), "kind": "—"}
    cv = os.path.join(d, "cv_summary.json")
    sm = os.path.join(d, "summary.json")
    if os.path.exists(cv):
        j = json.load(open(cv, encoding="utf-8"))
        out.update(kind=f"CV×{j.get('folds')}", mode=j.get("mode"),
                   primary=j.get("primary_mean"), macro=j.get("f1_macro_mean"),
                   exact=j.get("exact_match"),
                   note=f"±{j.get('primary_std', 0):.3f}")
    elif os.path.exists(sm):
        j = json.load(open(sm, encoding="utf-8"))
        out.update(kind="single", mode=j.get("mode"),
                   primary=j.get("primary_mean"), macro=j.get("f1_macro_mean"),
                   exact=j.get("exact_match"), note=f"ep{ j.get('best_epoch')}")
    else:
        return None
    return out


def main():
    p = argparse.ArgumentParser()
    p.add_argument("--runs", nargs="*", default=[])
    p.add_argument("--dirs", nargs="*", default=[],
                   help="扫描这些目录下的每个子目录（各算一个 run）")
    args = p.parse_args()
    runs = list(args.runs)
    for d in args.dirs:
        if os.path.isdir(d):
            runs += [os.path.join(d, x) for x in sorted(os.listdir(d))
                     if os.path.isdir(os.path.join(d, x))]
    rows = [r for r in (load_run(d) for d in runs) if r]
    if not rows:
        print("没找到任何含 summary.json/cv_summary.json 的 run"); return
    rows.sort(key=lambda r: (r.get("primary") or -1), reverse=True)
    hdr = f"{'run':<24}{'kind':<9}{'mode':<7}{'primary':>9}{'macro':>8}{'exact':>8}  note"
    print(hdr); print("-" * len(hdr))
    for r in rows:
        print(f"{r['run'][:23]:<24}{r['kind']:<9}{str(r.get('mode','')):<7}"
              f"{r.get('primary',0):>9.4f}{r.get('macro',0):>8.4f}{r.get('exact',0):>8.4f}  {r.get('note','')}")
    best = rows[0]
    print("-" * len(hdr))
    print(f"最佳: {best['run']} (primary={best.get('primary'):.4f}, macro={best.get('macro'):.4f})")


if __name__ == "__main__":
    main()
