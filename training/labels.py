"""五维层级标签 schema、编码和推理解码。"""
from __future__ import annotations

import hashlib
import json
from dataclasses import dataclass
from pathlib import Path


DIMS = ("is_asset", "asset_type", "is_discovery", "discovery_type", "role")
PARENT_HEAD = {
    "asset_type": "is_asset",
    "discovery_type": "is_discovery",
}
NULL_VALUE = -100


@dataclass(frozen=True)
class DimSpec:
    classes: tuple[str, ...]
    nullable: bool

    @property
    def n(self) -> int:
        return len(self.classes)


class LabelMap:
    def __init__(self, schema: dict):
        labels = schema["labels"]
        self.dims: dict[str, DimSpec] = {}
        self.dimensions = DIMS
        for dim in self.dimensions:
            spec = labels[dim]
            classes = tuple(spec["classes"])
            if classes != tuple(sorted(classes)):
                raise ValueError(f"{dim} classes 必须排序: {classes}")
            self.dims[dim] = DimSpec(classes=classes, nullable=bool(spec.get("nullable", False)))
        self.class_order_hash = self._class_order_hash()

    def encode(self, dim: str, value) -> int:
        spec = self.dims[dim]
        if value is None:
            if not spec.nullable:
                raise ValueError(f"{dim} 不允许 null")
            return NULL_VALUE
        normalized = ("true" if value else "false") if isinstance(value, bool) else str(value)
        try:
            return spec.classes.index(normalized)
        except ValueError as exc:
            raise ValueError(f"{dim} 非法标签: {value}") from exc

    def decode(self, dim: str, index: int):
        value = self.dims[dim].classes[index]
        return value == "true" if dim in {"is_asset", "is_discovery"} else value

    def num_classes(self) -> dict[str, int]:
        return {dim: spec.n for dim, spec in self.dims.items()}

    def to_schema(self) -> dict:
        return {
            "labels": {
                dim: {
                    "type": "single",
                    "nullable": spec.nullable,
                    "classes": list(spec.classes),
                }
                for dim, spec in self.dims.items()
            }
        }

    def _class_order_hash(self) -> str:
        digest = hashlib.sha1()
        for dim in self.dimensions:
            digest.update(dim.encode())
            digest.update(str(self.dims[dim].nullable).encode())
            for value in self.dims[dim].classes:
                digest.update(value.encode())
                digest.update(b"\0")
        return digest.hexdigest()[:16]


def load_label2id(path: str) -> LabelMap:
    return LabelMap(json.loads(Path(path).read_text(encoding="utf-8")))


def normalize_prediction(prediction: dict) -> dict:
    result = dict(prediction)
    if result.get("is_asset") is False:
        result["asset_type"] = None
    if result.get("is_discovery") is False:
        result["discovery_type"] = None
    return result
