"""label2id.json 加载 + 类目↔id 编解码 + 类目顺序不变量。

⚠️ 关键：classes 是**排序后**的数组，id = 下标。绝不能硬编码 src/classify.ts 里的
const 顺序。例：qwl_layers 在 label2id.json 里是 ['云','器','网','链']（Unicode 排序），
不是 classify.ts 里的 ['器','网','链','云']。硬编码会把每个标签的 id 都搞错。
"""
from __future__ import annotations
import json
import hashlib
from dataclasses import dataclass
from pathlib import Path

# 维度顺序（固定）。build-dataset.ts 的 label2id.json labels 块就是这 5 个。
DIMS = ("keep", "qwl_layers", "role", "seed_value", "signal_domains")
SINGLE = ("keep", "role", "seed_value")        # 单标签 → CrossEntropy
MULTI = ("qwl_layers", "signal_domains")        # 多标签 → BCE multi-hot
# role 为 null 时 target 用这个哨兵值；CE 的 ignore_index=-100 正好跳过它。
# null **不是**一个类（role.classes 里只有 9 个真实角色字符串）。
ROLE_NULL = -100


@dataclass
class DimSpec:
    type: str               # 'single' | 'multi'
    classes: list[str]      # 已排序；id = 下标
    nullable: bool = False  # 仅 role

    @property
    def n(self) -> int:
        return len(self.classes)


class LabelMap:
    """label2id.json 的内存表示 + 编解码工具。"""

    def __init__(self, schema: dict):
        labels = schema["labels"]
        self.dims: dict[str, DimSpec] = {}
        for d in DIMS:
            spec = labels[d]
            self.dims[d] = DimSpec(
                type=spec["type"],
                classes=list(spec["classes"]),
                nullable=bool(spec.get("nullable", False)),
            )
        # 不变量：classes 必须排序（与 build-dataset 的 [...set].sort() 一致）。
        # CJK/ASCII 都是 BMP 字符，Python codepoint 排序 == JS UTF-16 排序。
        for d, spec in self.dims.items():
            assert spec.classes == sorted(spec.classes), (
                f"[{d}] classes 未排序，label2id 契约被破坏：{spec.classes}"
            )
        self._hash = self._compute_hash()

    # ---- 编码（训练侧：原始标签 → tensor target）----
    def encode_single(self, dim: str, value) -> int:
        if value is None:
            assert self.dims[dim].nullable, f"[{dim}] 不可为空，却收到 None"
            return ROLE_NULL
        return self.dims[dim].classes.index(value)

    def encode_multi(self, dim: str, values) -> list[int]:
        s = set(values or [])
        return [1 if c in s else 0 for c in self.dims[dim].classes]

    # ---- 解码（推理侧：logits → 标签字符串）----
    def decode_single(self, dim: str, idx) -> str | None:
        if idx == ROLE_NULL:
            return None
        return self.dims[dim].classes[idx]

    def decode_multi(self, dim: str, multihot, threshold: float = 0.5) -> list[str]:
        return [c for c, b in zip(self.dims[dim].classes, multihot) if b >= threshold]

    def num_classes(self) -> dict[str, int]:
        return {d: s.n for d, s in self.dims.items()}

    # ---- 类目顺序 hash（存到 run config，predict 时再断言，防止数据集重新生成后错位）----
    def _compute_hash(self) -> str:
        h = hashlib.sha1()
        for d in DIMS:
            s = self.dims[d]
            h.update(d.encode())
            h.update(s.type.encode())
            h.update(str(s.nullable).encode())
            for c in s.classes:
                h.update(c.encode())
                h.update(b"\x00")
        return h.hexdigest()[:16]

    @property
    def class_order_hash(self) -> str:
        return self._hash

    def to_schema(self) -> dict:
        """还原成 label2id.json 的 schema 形状（存到 run 目录，让 predict 自包含）。"""
        return {
            "labels": {
                d: {"type": s.type, "nullable": s.nullable, "classes": s.classes}
                for d, s in self.dims.items()
            }
        }


def load_label2id(path) -> LabelMap:
    return LabelMap(json.loads(Path(path).read_text(encoding="utf-8")))
