"""JSON 驱动的训练配置。"""
from __future__ import annotations

import json
import os
import random
from dataclasses import asdict, dataclass, fields
from pathlib import Path


@dataclass
class TrainConfig:
    train: str = "data/dataset/train.jsonl"
    val: str = "data/dataset/val.jsonl"
    label2id: str = "data/dataset/label2id.json"
    out: str = "training/runs/default"

    model_name: str = "/models/bge-m3"
    mode: str = "frozen"
    precision: str = "bf16"
    attention_impl: str = "sdpa"
    trust_remote_code: bool = True
    gradient_checkpointing: bool = False

    epochs: int = 12
    learning_rate: float = 1e-5
    head_learning_rate: float = 1e-3
    weight_decay: float = 0.01
    warmup_ratio: float = 0.1
    max_grad_norm: float = 1.0
    grad_accum_steps: int = 32
    max_batch_tokens: int = 8192
    max_docs_per_batch: int = 4
    max_seq_len: int = 8192
    max_chunks: int = 6
    chunk_selection: str = "head_tail"
    token_pooling: str = "mean"
    chunk_pooling: str = "attention"

    head_hidden: int = 512
    head_dropout: float = 0.2
    class_weights: str = "inverse_sqrt"
    early_stopping_patience: int = 4
    disagreement_weight: float = 1.0

    lora_r: int = 16
    lora_alpha: int = 32
    lora_dropout: float = 0.05
    lora_targets: tuple[str, ...] = ("query", "key", "value", "dense")

    seed: int = 42
    limit: int = 0
    num_workers: int = 0
    hf_home: str = ""
    hf_endpoint: str = "https://hf-mirror.com"

    @classmethod
    def from_json(cls, path: str) -> "TrainConfig":
        raw = json.loads(Path(path).read_text(encoding="utf-8"))
        legacy_weighting = raw.pop("disagreement_weighting", None)
        legacy_initial_weight = raw.pop("disagreement_initial_weight", 0.5)
        raw.pop("disagreement_min_weight", None)
        raw.pop("disagreement_regularization", None)
        raw.pop("disagreement_weight_learning_rate", None)
        if "disagreement_weight" not in raw:
            raw["disagreement_weight"] = (
                legacy_initial_weight
                if legacy_weighting == "learned"
                else 1.0
            )
        allowed = {field.name for field in fields(cls)}
        unknown = sorted(set(raw) - allowed)
        if unknown:
            raise ValueError(f"未知训练配置项: {', '.join(unknown)}")
        if "lora_targets" in raw:
            raw["lora_targets"] = tuple(raw["lora_targets"])
        cfg = cls(**raw)
        cfg.validate()
        return cfg

    def validate(self) -> None:
        if self.mode not in {"frozen", "lora", "full"}:
            raise ValueError("mode 必须是 frozen、lora 或 full")
        if self.precision not in {"no", "fp16", "bf16"}:
            raise ValueError("precision 必须是 no、fp16 或 bf16")
        if self.chunk_selection not in {"head", "head_tail"}:
            raise ValueError("chunk_selection 必须是 head 或 head_tail")
        if self.token_pooling not in {"mean", "cls"}:
            raise ValueError("token_pooling 必须是 mean 或 cls")
        if self.chunk_pooling not in {"mean", "attention"}:
            raise ValueError("chunk_pooling 必须是 mean 或 attention")
        if self.class_weights not in {"none", "inverse", "inverse_sqrt"}:
            raise ValueError("class_weights 必须是 none、inverse 或 inverse_sqrt")
        if not 0 < self.disagreement_weight <= 1:
            raise ValueError("disagreement_weight 必须大于 0 且不超过 1")
        positive_values = {
            "epochs": self.epochs,
            "grad_accum_steps": self.grad_accum_steps,
            "max_batch_tokens": self.max_batch_tokens,
            "max_docs_per_batch": self.max_docs_per_batch,
            "max_seq_len": self.max_seq_len,
            "max_chunks": self.max_chunks,
        }
        for name, value in positive_values.items():
            if value <= 0:
                raise ValueError(f"{name} 必须大于 0")

    def to_dict(self) -> dict:
        data = asdict(self)
        data["lora_targets"] = list(self.lora_targets)
        return data


def seed_everything(seed: int) -> None:
    os.environ["PYTHONHASHSEED"] = str(seed)
    random.seed(seed)
    try:
        import numpy as np
        np.random.seed(seed)
    except ImportError:
        pass
    import torch
    torch.manual_seed(seed)
    if torch.cuda.is_available():
        torch.cuda.manual_seed_all(seed)


def set_hf_env(cfg: TrainConfig) -> None:
    if cfg.hf_home:
        os.environ["HF_HOME"] = cfg.hf_home
    if cfg.hf_endpoint:
        os.environ.setdefault("HF_ENDPOINT", cfg.hf_endpoint)
    os.environ.setdefault("HF_HUB_OFFLINE", "1")
    os.environ.setdefault("TRANSFORMERS_OFFLINE", "1")
    os.environ.setdefault("TOKENIZERS_PARALLELISM", "false")
