"""训练配置 + 工具函数。"""
from __future__ import annotations
import os
import random
from dataclasses import dataclass, asdict


def seed_everything(seed: int) -> None:
    os.environ["PYTHONHASHSEED"] = str(seed)
    random.seed(seed)
    try:
        import numpy as np
        np.random.seed(seed)
    except ImportError:
        pass
    try:
        import torch
        torch.manual_seed(seed)
        if torch.cuda.is_available():
            torch.cuda.manual_seed_all(seed)
    except ImportError:
        pass


@dataclass
class TrainConfig:
    # ---- 模式 ----
    mode: str = "frozen"            # frozen | lora
    smoke: bool = False             # 合成数据 smoke
    cpu: bool = False               # 强制 CPU（frozen smoke 用）

    # ---- 数据路径（相对 cwd=/app；也可用绝对路径）----
    train: str = "data/dataset/train.jsonl"
    val: str = "data/dataset/val.jsonl"
    all_path: str = "data/dataset/all.jsonl"
    label2id: str = "data/dataset/label2id.json"
    out: str = "training/runs/exp"

    # ---- 模型 ----
    model_name: str = "BAAI/bge-m3"
    chunk_budget: int = 8000        # predict 时复用；训练数据已预算好

    # ---- 训练 ----
    epochs: int = 20
    lr: float = 1e-3                # frozen=heads LR；lora=LoRA LR；full=encoder LR
    lr_heads: float = 1e-3          # lora/full 模式 heads LR
    batch_size: int = 1             # 每 batch 最多 doc 数（doc 上限；token 上限见 max_tokens）
    grad_accum: int = 32            # frozen 32 / lora 16
    max_tokens: int = 49152         # 每 batch token 预算上限（doc 数 × 该批最大块长），长少装短多装
    warmup_ratio: float = 0.1
    weight_decay: float = 0.01
    max_grad_norm: float = 1.0
    head_dropout: float = 0.3       # frozen 0.3 / lora 0.1
    max_chunks: int = 6             # 单 doc 最多块数（超则截前几块）
    max_seq_len: int = 8192
    patience: int = 5
    seed: int = 42

    # ---- 头结构 / loss 增强（v2）----
    head_type: str = "linear"       # linear | mlp（mlp=1024→head_hidden→n, GELU+dropout）
    head_hidden: int = 512          # mlp 头隐层宽度
    label_smoothing: float = 0.0    # 单头 CE 全局 label smoothing（重叠类软化边界，0=关）
    label_smoothing_per_head: dict = None  # {dim: ls} 覆盖全局；error_analysis 发现 LS 对 keep/seed 有害，只给 role/signal/qwl 开
    active_heads: tuple = ()        # 空元组=全 5 头（多任务）；非空=只训/评这些头（单任务实验，如 ('role',)）

    # ---- 损失 / 类别不均衡 ----
    class_weights: str = "inverse"          # none | inverse
    pos_weight_cap: float = 10.0            # BCE pos_weight 上限（防 1 样本类炸）
    # 各头损失权重（默认等权）
    w_keep: float = 1.0
    w_qwl: float = 1.0
    w_role: float = 1.0
    w_seed: float = 1.0
    w_signal: float = 1.0

    # ---- LoRA ----
    lora_r: int = 16
    lora_alpha: int = 32
    lora_dropout: float = 0.05
    lora_targets: tuple = ("query", "key", "value", "dense")

    # ---- 运行 ----
    limit: int = 0                  # 0=全量；调试取前 N
    folds: int = 0                  # >0 时 compare 跑 k-fold
    num_workers: int = 0            # DataLoader workers（CPU smoke 用 0）
    hf_home: str = ""               # 非空则 set HF_HOME
    hf_endpoint: str = "https://hf-mirror.com"

    def to_dict(self) -> dict:
        d = asdict(self)
        d["lora_targets"] = list(self.lora_targets)
        return d


def set_hf_env(cfg: TrainConfig) -> None:
    """国内：走 hf-mirror；HF_HOME 指到挂载路径下时容器内可见、持久化。"""
    if cfg.hf_home:
        os.environ["HF_HOME"] = cfg.hf_home
    if cfg.hf_endpoint:
        os.environ.setdefault("HF_ENDPOINT", cfg.hf_endpoint)
    os.environ.setdefault("TOKENIZERS_PARALLELISM", "false")
