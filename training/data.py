"""新五维数据集加载、分块选择和按真实 padding 成本组 batch。"""
from __future__ import annotations

import json
import random
from pathlib import Path

import torch
from torch.utils.data import Dataset, Sampler

try:
    from .labels import LabelMap
except ImportError:
    from labels import LabelMap


def load_jsonl(path: str) -> list[dict]:
    with Path(path).open(encoding="utf-8") as file:
        return [json.loads(line) for line in file if line.strip()]


def select_chunks(chunks: list[str], maximum: int, strategy: str) -> list[str]:
    if len(chunks) <= maximum:
        return chunks
    if strategy == "head":
        return chunks[:maximum]
    head = (maximum + 1) // 2
    tail = maximum - head
    return chunks[:head] + (chunks[-tail:] if tail else [])


class PageDataset(Dataset):
    def __init__(
        self,
        path: str,
        tokenizer,
        labels: LabelMap,
        max_chunks: int,
        max_seq_len: int,
        chunk_selection: str,
        limit: int = 0,
    ):
        rows = load_jsonl(path)
        if limit:
            rows = rows[:limit]
        self.dimensions = labels.dimensions
        self.samples = []
        for row in rows:
            raw_chunks = [chunk for chunk in row.get("chunks", []) if chunk and chunk.strip()]
            if not raw_chunks and row.get("text", "").strip():
                raw_chunks = [row["text"]]
            raw_chunks = select_chunks(raw_chunks, max_chunks, chunk_selection)
            encoded = [
                tokenizer.encode(
                    chunk,
                    add_special_tokens=True,
                    truncation=True,
                    max_length=max_seq_len,
                )
                for chunk in raw_chunks
            ]
            encoded = [chunk for chunk in encoded if len(chunk) >= 2]
            if not encoded:
                continue
            targets = {
                dim: labels.encode(dim, row.get(dim))
                for dim in self.dimensions
            }
            self.samples.append({
                "id": row.get("id", ""),
                "domain": row.get("domain", ""),
                "chunks": encoded,
                "targets": targets,
                "is_disagreement": bool(row.get("is_disagreement", False)),
            })

    def __len__(self) -> int:
        return len(self.samples)

    def __getitem__(self, index: int) -> dict:
        return self.samples[index]


def sample_shapes(dataset: PageDataset) -> list[tuple[int, int]]:
    return [
        (len(sample["chunks"]), max(len(chunk) for chunk in sample["chunks"]))
        for sample in dataset.samples
    ]


class TokenBudgetBatchSampler(Sampler[list[int]]):
    def __init__(
        self,
        shapes: list[tuple[int, int]],
        max_tokens: int,
        max_docs: int,
        seed: int,
        shuffle: bool,
    ):
        self.shapes = shapes
        self.max_tokens = max_tokens
        self.max_docs = max_docs
        self.seed = seed
        self.shuffle = shuffle
        self.epoch = 0

    def set_epoch(self, epoch: int) -> None:
        self.epoch = epoch

    def _build(self) -> list[list[int]]:
        rng = random.Random(self.seed + self.epoch)
        indices = list(range(len(self.shapes)))
        if self.shuffle:
            rng.shuffle(indices)
        indices.sort(key=lambda index: self.shapes[index][1])
        batches: list[list[int]] = []
        current: list[int] = []
        chunks = 0
        max_len = 0
        for index in indices:
            n_chunks, length = self.shapes[index]
            next_chunks = chunks + n_chunks
            next_max = max(max_len, length)
            # Padding cost is total chunks in the batch times its longest chunk.
            next_cost = next_chunks * next_max
            if current and (next_cost > self.max_tokens or len(current) >= self.max_docs):
                batches.append(current)
                current = [index]
                chunks = n_chunks
                max_len = length
            else:
                current.append(index)
                chunks = next_chunks
                max_len = next_max
        if current:
            batches.append(current)
        if self.shuffle:
            rng.shuffle(batches)
        return batches

    def __iter__(self):
        return iter(self._build())

    def __len__(self) -> int:
        return len(self._build())


class PageCollator:
    def __init__(self, pad_token_id: int):
        self.pad_token_id = pad_token_id

    def __call__(self, samples: list[dict]) -> dict:
        chunks = [chunk for sample in samples for chunk in sample["chunks"]]
        max_len = max(len(chunk) for chunk in chunks)
        input_ids = torch.full(
            (len(chunks), max_len),
            self.pad_token_id,
            dtype=torch.long,
        )
        attention_mask = torch.zeros_like(input_ids)
        for index, chunk in enumerate(chunks):
            input_ids[index, :len(chunk)] = torch.tensor(chunk, dtype=torch.long)
            attention_mask[index, :len(chunk)] = 1
        return {
            "input_ids": input_ids,
            "attention_mask": attention_mask,
            "chunk_counts": torch.tensor(
                [len(sample["chunks"]) for sample in samples],
                dtype=torch.long,
            ),
            "targets": {
                dim: torch.tensor(
                    [sample["targets"][dim] for sample in samples],
                    dtype=torch.long,
                )
                for dim in samples[0]["targets"]
            },
            "is_disagreement": torch.tensor(
                [sample["is_disagreement"] for sample in samples],
                dtype=torch.bool,
            ),
            "ids": [sample["id"] for sample in samples],
            "domains": [sample["domain"] for sample in samples],
        }
