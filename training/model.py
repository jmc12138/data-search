"""层级五头网页分类模型。"""
from __future__ import annotations

import torch
import torch.nn as nn
import torch.nn.functional as F
from transformers import AutoModel

try:
    from .labels import NULL_VALUE
except ImportError:
    from labels import NULL_VALUE


class MlpHead(nn.Module):
    def __init__(self, input_size: int, hidden_size: int, output_size: int, dropout: float):
        super().__init__()
        self.layers = nn.Sequential(
            nn.LayerNorm(input_size),
            nn.Linear(input_size, hidden_size),
            nn.GELU(),
            nn.Dropout(dropout),
            nn.Linear(hidden_size, output_size),
        )

    def forward(self, features: torch.Tensor) -> torch.Tensor:
        return self.layers(features)


class HierarchicalPageClassifier(nn.Module):
    def __init__(
        self,
        model_name: str,
        num_classes: dict[str, int],
        head_hidden: int,
        dropout: float,
        token_pooling: str,
        chunk_pooling: str,
        trust_remote_code: bool,
        attention_impl: str,
        torch_dtype: torch.dtype | None,
    ):
        super().__init__()
        load_args = {
            "trust_remote_code": trust_remote_code,
            "dtype": torch_dtype,
        }
        if attention_impl:
            load_args["attn_implementation"] = attention_impl
        self.encoder = AutoModel.from_pretrained(model_name, **load_args)
        hidden_size = int(self.encoder.config.hidden_size)
        self.token_pooling = token_pooling
        self.chunk_pooling = chunk_pooling
        self.chunk_score = nn.Linear(hidden_size, 1) if chunk_pooling == "attention" else None
        self.dropout = nn.Dropout(dropout)

        self.heads = nn.ModuleDict({
            "is_asset": MlpHead(hidden_size, head_hidden, num_classes["is_asset"], dropout),
            "asset_type": MlpHead(hidden_size + num_classes["is_asset"], head_hidden, num_classes["asset_type"], dropout),
            "is_discovery": MlpHead(hidden_size, head_hidden, num_classes["is_discovery"], dropout),
            "discovery_type": MlpHead(hidden_size + num_classes["is_discovery"], head_hidden, num_classes["discovery_type"], dropout),
            "role": MlpHead(hidden_size, head_hidden, num_classes["role"], dropout),
        })
    def freeze_encoder(self) -> None:
        for parameter in self.encoder.parameters():
            parameter.requires_grad = False

    def enable_gradient_checkpointing(self) -> None:
        self.encoder.gradient_checkpointing_enable()
        self.encoder.enable_input_require_grads()

    def _pool_tokens(
        self,
        hidden: torch.Tensor,
        attention_mask: torch.Tensor,
    ) -> torch.Tensor:
        if self.token_pooling == "cls":
            return hidden[:, 0]
        mask = attention_mask.unsqueeze(-1).to(hidden.dtype)
        return (hidden * mask).sum(1) / mask.sum(1).clamp_min(1)

    def _pool_chunks(
        self,
        chunks: torch.Tensor,
        chunk_counts: torch.Tensor,
    ) -> torch.Tensor:
        documents = []
        offset = 0
        for count_tensor in chunk_counts:
            count = int(count_tensor.item())
            current = chunks[offset:offset + count]
            if self.chunk_score is None:
                document = current.mean(0)
            else:
                weights = torch.softmax(self.chunk_score(current).squeeze(-1), dim=0)
                document = (current * weights.unsqueeze(-1)).sum(0)
            documents.append(document)
            offset += count
        return torch.stack(documents)

    def forward(
        self,
        input_ids: torch.Tensor,
        attention_mask: torch.Tensor,
        chunk_counts: torch.Tensor,
    ) -> dict[str, torch.Tensor]:
        encoded = self.encoder(input_ids=input_ids, attention_mask=attention_mask)
        chunk_vectors = self._pool_tokens(encoded.last_hidden_state, attention_mask)
        document = self.dropout(self._pool_chunks(chunk_vectors, chunk_counts))

        is_asset = self.heads["is_asset"](document)
        # Child heads see the parent prediction, but their loss must not update the parent head.
        asset_context = torch.cat([document, torch.softmax(is_asset.detach(), dim=-1)], dim=-1)
        is_discovery = self.heads["is_discovery"](document)
        discovery_context = torch.cat(
            [document, torch.softmax(is_discovery.detach(), dim=-1)],
            dim=-1,
        )
        logits = {
            "is_asset": is_asset,
            "asset_type": self.heads["asset_type"](asset_context),
            "is_discovery": is_discovery,
            "discovery_type": self.heads["discovery_type"](discovery_context),
            "role": self.heads["role"](document),
        }
        return logits


def hierarchical_loss(
    logits: dict[str, torch.Tensor],
    targets: dict[str, torch.Tensor],
    class_weights: dict[str, torch.Tensor] | None = None,
    is_disagreement: torch.Tensor | None = None,
    disagreement_weight: float = 1.0,
) -> tuple[torch.Tensor, dict[str, float]]:
    losses = {}
    total = logits["is_asset"].new_zeros(())
    for dim in targets:
        target = targets[dim]
        if dim in {"asset_type", "discovery_type", "role"} and not (target != NULL_VALUE).any():
            continue
        weight = class_weights.get(dim) if class_weights else None
        per_sample = F.cross_entropy(
            logits[dim],
            target,
            weight=weight,
            ignore_index=NULL_VALUE,
            reduction="none",
        )
        valid = target != NULL_VALUE
        if is_disagreement is not None and disagreement_weight < 1:
            sample_weight = torch.where(
                is_disagreement.bool(),
                per_sample.new_tensor(disagreement_weight),
                per_sample.new_ones(()),
            )
            loss = (per_sample[valid] * sample_weight[valid]).sum() / valid.sum()
        else:
            loss = per_sample[valid].mean()
        losses[dim] = float(loss.detach().cpu())
        total = total + loss
    return total, losses
