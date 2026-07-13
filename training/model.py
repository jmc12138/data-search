"""BgeMultiHead：bge-m3 encoder + 多块 mean-pool + 5 个分类头 + role-mask 损失。

核心自定义部分（SetFit/FlagEmbedding 开箱不支持）：
  - 一篇文档的多个 chunks 逐块 encode → 各块 mean-pool(token 维) → 再对块取均值 = doc_vec
  - doc_vec → 5 个并行 Linear 头
  - 损失：keep/seed_value CE；role CE(ignore_index=-100，null 不算类)；qwl/signal BCE
"""
from __future__ import annotations
import torch
import torch.nn as nn
import torch.nn.functional as F
from transformers import AutoModel

from labels import DIMS, SINGLE, MULTI, ROLE_NULL


class _MLPHead(nn.Module):
    """1024 → hidden → n，GELU + dropout。给重叠类（role 9 类等）更多容量。"""
    def __init__(self, in_dim, hidden, out_dim, p):
        super().__init__()
        self.net = nn.Sequential(
            nn.Linear(in_dim, hidden), nn.GELU(), nn.Dropout(p),
            nn.Linear(hidden, out_dim))

    def forward(self, x):
        return self.net(x)


class BgeMultiHead(nn.Module):
    def __init__(self, model_name: str, num_classes: dict, head_dropout: float = 0.1,
                 head_type: str = "linear", head_hidden: int = 512, label_smoothing: float = 0.0,
                 label_smoothing_per_head: dict = None, active_heads=None,
                 torch_dtype=None, attn_impl=None):
        super().__init__()
        kw = {}
        if torch_dtype is not None:
            kw["torch_dtype"] = torch_dtype       # Qwen3-Embedding-8B 用 bf16 省 16GB→8GB 权重显存
        if attn_impl is not None:
            kw["attn_implementation"] = attn_impl  # Hopper cc9.0 → "sdpa" 走 flash 融合核
        self.encoder = AutoModel.from_pretrained(model_name, **kw)
        # 因果模型（Qwen3）默认 use_cache=True，会静默关闭 gradient_checkpointing → 反向时
        # 堆全部 36 层激活，OOM。encoder 模型（bge-m3）无 KV cache，置 False 无副作用。
        self.encoder.config.use_cache = False
        h = self.encoder.config.hidden_size       # bge-m3=1024 / Qwen3-Embedding-4B=2560 / 8B=4096
        self.dropout = nn.Dropout(head_dropout)
        self.head_type = head_type
        # active_heads：只建/只算/只评估这些头。None/空 = 全 5 头（多任务，向后兼容）。
        # 单任务实验：一次传一个头（如 ['role']），encoder 独占该任务。
        self.active_heads = list(active_heads) if active_heads else list(DIMS)
        # 每头独立 label smoothing（默认=全局值；per-head 覆盖）。仅 active SINGLE 头。
        self.label_smoothing = {d: float(label_smoothing) for d in self.active_heads if d in SINGLE}
        if label_smoothing_per_head:
            for d, v in label_smoothing_per_head.items():
                if d in self.label_smoothing:
                    self.label_smoothing[d] = float(v)
        def _build(d):
            if head_type == "mlp":
                return _MLPHead(h, head_hidden, num_classes[d], head_dropout)
            return nn.Linear(h, num_classes[d])
        self.heads = nn.ModuleDict({d: _build(d) for d in self.active_heads})
        self.loss_weights = {d: 1.0 for d in self.active_heads}

        # 类别权重作为 buffer（.to(device) 时自动迁移）。默认全 1（等权）。仅 active 头。
        for d in self.active_heads:
            if d in SINGLE:
                self.register_buffer(f"sw_{d}", torch.ones(num_classes[d]))
            if d in MULTI:
                self.register_buffer(f"pw_{d}", torch.ones(num_classes[d]))

        self._frozen_encoder = False

    # ---- 模式切换（在 train.py 构造后调用）----
    def freeze_encoder(self):
        """frozen 模式：encoder 不训，forward 走 no_grad 省内存；只训头。"""
        self.encoder.requires_grad_(False)
        self.encoder.eval()
        self._frozen_encoder = True

    def set_loss_weights(self, w: dict):
        self.loss_weights = {**self.loss_weights, **w}

    def set_class_weights(self, single: dict, multi: dict):
        # 跳过非 active 头（其 buffer 未建）。train.py 可能对全 5 头算权重，单任务只装 active。
        for d, t in single.items():
            if hasattr(self, f"sw_{d}"):
                getattr(self, f"sw_{d}").copy_(t)
        for d, t in multi.items():
            if hasattr(self, f"pw_{d}"):
                getattr(self, f"pw_{d}").copy_(t)

    def enable_grad_checkpointing(self):
        # LoRA 模式省显存（8192 token 反向很重）。必须同时关 use_cache，否则因果模型
        # （Qwen3）会忽略 gradient_checkpointing（transformers 二者互斥）。
        try:
            self.encoder.config.use_cache = False
            self.encoder.gradient_checkpointing_enable(
                gradient_checkpointing_kwargs={"use_reentrant": False})
        except Exception:
            pass

    # ---- 前向 ----
    def _doc_vec(self, input_ids, attention_mask, doc_chunk_counts):
        if self._frozen_encoder:
            with torch.no_grad():
                out = self.encoder(input_ids=input_ids, attention_mask=attention_mask)
                tok = out.last_hidden_state
        else:
            out = self.encoder(input_ids=input_ids, attention_mask=attention_mask)
            tok = out.last_hidden_state
        mask = attention_mask.unsqueeze(-1).to(tok.dtype)
        chunk_vec = (tok * mask).sum(1) / mask.sum(1).clamp(min=1)  # (N_chunks, h) 每块 mean-pool
        # 同一文档的若干块再取均值 = doc_vec
        doc_vecs, idx = [], 0
        for c in doc_chunk_counts:
            doc_vecs.append(chunk_vec[idx:idx + c].mean(0))
            idx += c
        return torch.stack(doc_vecs)  # (B, h)

    def forward(self, input_ids, attention_mask, doc_chunk_counts, labels=None):
        doc_vec = self.dropout(self._doc_vec(input_ids, attention_mask, doc_chunk_counts))
        logits = {d: self.heads[d](doc_vec) for d in self.active_heads}
        if labels is None:
            return None, logits
        return self._loss(logits, labels), logits

    def _loss(self, logits, labels):
        total = logits[self.active_heads[0]].new_zeros(())
        for d in SINGLE:
            if d not in self.active_heads:
                continue
            tgt = labels[d]  # (B,) long；role 可能有 -100
            w = getattr(self, f"sw_{d}")
            ls = self.label_smoothing[d]
            if d == "role":
                if (tgt != ROLE_NULL).any():  # 整批 role 全 null 时跳过（避免 nan）
                    total = total + self.loss_weights[d] * F.cross_entropy(
                        logits[d], tgt, weight=w, ignore_index=ROLE_NULL, label_smoothing=ls)
            else:
                total = total + self.loss_weights[d] * F.cross_entropy(
                    logits[d], tgt, weight=w, label_smoothing=ls)
        for d in MULTI:
            if d not in self.active_heads:
                continue
            tgt = labels[d]  # (B, n) float
            pw = getattr(self, f"pw_{d}")
            total = total + self.loss_weights[d] * F.binary_cross_entropy_with_logits(
                logits[d], tgt, pos_weight=pw)
        return total
