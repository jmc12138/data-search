#!/usr/bin/env python3
"""造合成 jsonl + label2id，让管线在没有真实数据时也能跑通（CPU/GPU smoke）。

注入**可学习信号**：每维标签由明确 marker token 编码进文本（如 [KEEP=keep] [ROLE=vendor]）。
bge-m3 + 线性头 2 epoch 就能拟合，从而验证 模型/损失/指标/存档 全链路正确——
如果 smoke 后指标≈随机，说明管线有 bug；如果指标接近 1.0，管线 OK。

默认复用真实 label2id.json（--schema data/dataset/label2id.json），保证契约一致。
"""
from __future__ import annotations
import sys, os, json, argparse, random

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

LOREM = ("无线电 SDR 接收机 天线 信号 频率 噪声 接收 发射 滤波 放大 调制 解调 "
         "频谱 信道 带宽 增益 衰减 阻抗 匹配 馈线 振荡 混频 检波 " * 8)


def gen_one(rid, rng, schema_labels, multi_chunk_prob=0.25):
    labels, markers = {}, []
    for dim, spec in schema_labels.items():
        if spec["type"] == "single":
            if spec.get("nullable") and rng.random() < 0.1:
                v = None
            else:
                v = rng.choice(spec["classes"])
            labels[dim] = v
            if v is not None:
                markers.append(f"[{dim.upper()}={v}]")
        else:
            k = rng.randint(1, min(3, len(spec["classes"])))
            v = rng.sample(spec["classes"], k)
            labels[dim] = v
            markers.extend(f"[{dim.upper()}={x}]" for x in v)
    head = " ".join(markers)
    noise_len = rng.randint(60, 500)
    body = head + "\n" + (LOREM[:noise_len])
    # 多块样本：让 collator 的多块 mean-pool 路径也被覆盖
    if rng.random() < multi_chunk_prob:
        parts = body.split("\n", 1)
        chunks = [parts[0], parts[1] if len(parts) > 1 else LOREM[:100]]
        chunks = [c for c in chunks if c.strip()]
    else:
        chunks = [body]
    text = "".join(chunks)
    return {
        "id": f"smoke-{rid}", "text": text, "title": f"smoke-{rid}", "domain": "smoke.test",
        **labels, "token_len": len(text) // 3, "char_len": len(text),
        "overflow": False, "chunks": chunks, "n_chunks": len(chunks),
    }


def main():
    p = argparse.ArgumentParser()
    p.add_argument("--out", required=True)
    p.add_argument("--schema", default=None, help="真实 label2id.json 路径（复用 classes）")
    p.add_argument("--n", type=int, default=200)
    p.add_argument("--val-frac", type=float, default=0.15)
    p.add_argument("--seed", type=int, default=0)
    args = p.parse_args()
    rng = random.Random(args.seed)
    if args.schema and os.path.exists(args.schema):
        schema = json.load(open(args.schema, encoding="utf-8"))
    else:
        schema = {"labels": {
            "keep": {"type": "single", "nullable": False, "classes": ["a", "b", "c", "d"]},
            "qwl_layers": {"type": "multi", "classes": ["云", "器", "网", "链"]},
            "role": {"type": "single", "nullable": True,
                     "classes": ["r1", "r2", "r3", "r4", "r5", "r6", "r7", "r8", "r9"]},
            "seed_value": {"type": "single", "nullable": False, "classes": ["s1", "s2", "s3", "s4"]},
            "signal_domains": {"type": "multi", "classes": ["d1", "d2", "d3", "d4", "d5", "d6", "d7", "d8", "d9"]},
        }}
    labels_schema = schema["labels"]
    rows = [gen_one(i, rng, labels_schema) for i in range(args.n)]
    rng.shuffle(rows)
    nv = max(1, int(args.n * args.val_frac))
    val, train = rows[:nv], rows[nv:]
    os.makedirs(args.out, exist_ok=True)
    for name, lst in (("train.jsonl", train), ("val.jsonl", val), ("all.jsonl", rows)):
        with open(os.path.join(args.out, name), "w", encoding="utf-8") as f:
            for r in lst:
                f.write(json.dumps(r, ensure_ascii=False) + "\n")
    with open(os.path.join(args.out, "label2id.json"), "w", encoding="utf-8") as f:
        json.dump(schema, f, ensure_ascii=False, indent=2)
    print(f"smoke 数据: train={len(train)} val={len(val)} all={len(rows)} → {args.out}")


if __name__ == "__main__":
    main()
