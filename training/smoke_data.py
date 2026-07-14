#!/usr/bin/env python3
"""生成符合父子约束的可学习 smoke 数据。"""
from __future__ import annotations

import argparse
import json
import random
from pathlib import Path

from labels import LabelMap, load_label2id


DEFAULT_SCHEMA = {
    "labels": {
        "is_asset": {"type": "single", "nullable": False, "classes": ["false", "true"]},
        "asset_type": {"type": "single", "nullable": True, "classes": ["instance", "software"]},
        "is_discovery": {"type": "single", "nullable": False, "classes": ["false", "true"]},
        "discovery_type": {"type": "single", "nullable": True, "classes": ["blog", "directory", "forum"]},
        "role": {
            "type": "single",
            "nullable": True,
            "classes": [
                "article", "code_repo", "directory", "documentation", "forum",
                "online_instance", "org_gov", "other", "paper", "shop", "vendor_page",
            ],
        },
    },
}


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--out", required=True)
    parser.add_argument("--schema", default="data/dataset/label2id.json")
    parser.add_argument("--n", type=int, default=120)
    parser.add_argument("--seed", type=int, default=42)
    args = parser.parse_args()

    labels = load_label2id(args.schema) if Path(args.schema).exists() else LabelMap(DEFAULT_SCHEMA)
    rng = random.Random(args.seed)
    rows = []
    for index in range(args.n):
        is_asset = index % 2 == 0
        is_discovery = index % 3 == 0
        asset_type = rng.choice(labels.dims["asset_type"].classes) if is_asset else None
        discovery_type = rng.choice(labels.dims["discovery_type"].classes) if is_discovery else None
        role = rng.choice(labels.dims["role"].classes)
        values = {
            "is_asset": is_asset,
            "asset_type": asset_type,
            "is_discovery": is_discovery,
            "discovery_type": discovery_type,
            "role": role,
        }
        markers = " ".join(f"[{key}={value}]" for key, value in values.items())
        text = markers + "\n" + ("无线电 软件 平台 文档 社区 目录 文章 " * 30)
        rows.append({
            "id": f"smoke-{index}",
            "domain": f"domain-{index // 4}.test",
            "title": f"smoke {index}",
            "text": text,
            "chunks": [text],
            **values,
        })
    rng.shuffle(rows)
    val_domains = {f"domain-{index}.test" for index in range(max(1, args.n // 40))}
    val = [row for row in rows if row["domain"] in val_domains]
    train = [row for row in rows if row["domain"] not in val_domains]

    out = Path(args.out)
    out.mkdir(parents=True, exist_ok=True)
    for name, data in (("all.jsonl", rows), ("train.jsonl", train), ("val.jsonl", val)):
        (out / name).write_text(
            "\n".join(json.dumps(row, ensure_ascii=False) for row in data) + "\n",
            encoding="utf-8",
        )
    (out / "label2id.json").write_text(
        json.dumps(labels.to_schema(), ensure_ascii=False, indent=2) + "\n",
        encoding="utf-8",
    )
    print(f"smoke 数据: train={len(train)} val={len(val)} -> {out}")


if __name__ == "__main__":
    main()
