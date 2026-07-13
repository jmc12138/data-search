#!/usr/bin/env python3
"""单任务 vs 多任务逐头对比。

读 lora_v2（多任务，5 头）的 metrics.json 取每头主指标；读 5 个单任务 run 的
summary/metrics/thresholds 取该头主指标（multi 头用阈值调优后值）。打印逐头 delta。

  python3 training/compare_single.py
"""
from __future__ import annotations
import sys, os, json

HERE = os.path.dirname(os.path.abspath(__file__))
RUNS = os.path.join(HERE, "runs")
SINGLE_RUNS = {  # head -> run_dir
    "keep": "single_keep", "qwl_layers": "single_qwl", "role": "single_role",
    "seed_value": "single_seed", "signal_domains": "single_signal",
}
SINGLE_TYPE = {"keep", "role", "seed_value"}          # single-label → acc
MULTI_TYPE = {"qwl_layers", "signal_domains"}         # multi-label → weighted-F1


def load_json(p):
    return json.load(open(p, encoding="utf-8")) if os.path.exists(p) else None


def multi_metric(dim, metrics):
    """该头主指标：single→acc，multi→f1_weighted。metrics=metrics.json 的 metrics 块。"""
    return metrics[dim]["acc"] if dim in SINGLE_TYPE else metrics[dim]["f1_weighted"]


def main():
    # 多任务 lora_v2 逐头
    mt = load_json(os.path.join(RUNS, "lora_v2", "metrics.json"))
    if not mt:
        print("缺 lora_v2/metrics.json"); return
    mtm = mt["metrics"]
    # lora_v2 multi 头阈值调优后 per-head（来自 RESULTS.md，单 split；单任务同口径）
    MT_TUNED = {"qwl_layers": 0.744, "signal_domains": 0.842}

    print("=" * 80)
    print(f"{'头':<16}{'类型':<8}{'多任务(raw)':>13}{'多任务(+阈值)':>15}{'单任务(raw)':>13}{'单任务(+阈值)':>15}{'Δ(raw)':>9}")
    print("-" * 80)
    for dim in ("keep", "qwl_layers", "role", "seed_value", "signal_domains"):
        typ = "single" if dim in SINGLE_TYPE else "multi"
        base = multi_metric(dim, mtm)
        mt_tuned = MT_TUNED.get(dim, base)
        st = load_json(os.path.join(RUNS, SINGLE_RUNS[dim], "summary.json"))
        st_thr = load_json(os.path.join(RUNS, SINGLE_RUNS[dim], "thresholds.json"))
        if not st:
            print(f"{dim:<16}{typ:<8}{base:>13.4f}{'-':>15}{'(未完成)':>13}"); continue
        stm = load_json(os.path.join(RUNS, SINGLE_RUNS[dim], "metrics.json"))["metrics"]
        st_base = multi_metric(dim, stm)
        st_tuned = st_thr.get("primary_tuned", st_base) if (dim in MULTI_TYPE and st_thr) else st_base
        delta = st_base - base
        print(f"{dim:<16}{typ:<8}{base:>13.4f}{(f'{mt_tuned:.4f}' if dim in MULTI_TYPE else '-'):>15}"
              f"{st_base:>13.4f}{(f'{st_tuned:.4f}' if dim in MULTI_TYPE else '-'):>15}{delta:>+9.4f}")
    print("=" * 80)
    print("注：val=159 单 split，role/seed acc SE~0.035；|Δ|<~0.04 视为噪声内并列。seed Δ=-0.126 超出噪声。")


if __name__ == "__main__":
    main()
