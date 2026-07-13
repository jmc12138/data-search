"""JsonlDataset + ChunkCollator。

读 data/dataset/*.jsonl（每行：chunks:str[] + 原始标签），**预 tokenize 各 chunk**（跨 epoch 复用，
省去重复分词），collator 把一个 batch 的多文档多块展平 + 填充。

契约（来自 build-dataset.ts，已核对）：
  - chunks.join("") === text；每块 bge-m3 token ≤ 8190（加 <s></s> ≤8192）。
  - 标签是原始干净值，编码交给 LabelMap。
"""
from __future__ import annotations
import json
import random
import torch
from torch.utils.data import Dataset

from labels import LabelMap, SINGLE, MULTI


class TokenBudgetBatchSampler:
    """按 token 预算打包 batch：长文档少装、短文档多装，最大化吞吐且避免病态超大 batch。

    每 batch 满足 (doc 数 × 该批最大 chunk 长度) ≤ max_tokens 且 doc 数 ≤ max_docs。
    数据 95% 是短文档（median ~1016 token）：短文档可一批发上百个吃满显存，
    长文档（≤8192）自动少装，单批 token 上限封顶，H200 140GB 可放心给大预算。
    每 epoch：随机打乱 → 按长度排序贪心切块 → 打乱 batch 顺序。
    """

    def __init__(self, lengths, max_tokens=49152, max_docs=64, seed=0, shuffle=True):
        self.lengths = list(lengths)
        self.max_tokens = max_tokens
        self.max_docs = max_docs
        self.seed = seed
        self.shuffle = shuffle
        self.epoch = 0
        self._n = None

    def set_epoch(self, e):
        self.epoch = e

    def _batches(self):
        rng = random.Random(self.seed + self.epoch)
        idx = list(range(len(self.lengths)))
        rng.shuffle(idx)
        idx.sort(key=lambda i: self.lengths[i])          # 长度排序：相近的聚一起
        batches, cur, cur_max = [], [], 0
        for i in idx:
            new_max = max(cur_max, self.lengths[i])
            if cur and (len(cur) + 1) * new_max > self.max_tokens:
                batches.append(cur); cur, cur_max = [i], self.lengths[i]
            else:
                cur.append(i); cur_max = new_max
            if len(cur) >= self.max_docs:
                batches.append(cur); cur, cur_max = [], 0
        if cur:
            batches.append(cur)
        if self.shuffle:
            rng.shuffle(batches)
        return batches

    def __iter__(self):
        return iter(self._batches())

    def __len__(self):
        if self._n is None:
            saved, self.epoch = self.epoch, 0
            self._n = len(self._batches())
            self.epoch = saved
        return self._n


def doc_lengths(dataset) -> list:
    """每篇文档的代表性长度 = 该 doc 各 chunk 的最大 token 数（决定 padding）。"""
    return [max((len(c) for c in s["chunks"]), default=1) for s in dataset.samples]




class JsonlDataset(Dataset):
    def __init__(self, path, tokenizer, label_map: LabelMap,
                 max_chunks: int = 6, max_seq_len: int = 8192, limit: int = 0):
        self.lm = label_map
        self.max_chunks = max_chunks
        self.max_seq_len = max_seq_len
        rows = [json.loads(l) for l in open(path, encoding="utf-8")]
        if limit:
            rows = rows[:limit]
        self.samples = []
        for r in rows:
            chunks = [c for c in (r.get("chunks") or [r.get("text", "")]) if c and c.strip()]
            if not chunks:
                continue
            chunks = chunks[:max_chunks]
            tok_chunks = []
            for ch in chunks:
                ids = tokenizer.encode(
                    ch, add_special_tokens=True, truncation=True, max_length=max_seq_len)
                if len(ids) >= 2:  # 至少 <s></s>
                    tok_chunks.append(ids)
            if not tok_chunks:
                continue
            labels = {}
            for d in SINGLE:
                labels[d] = label_map.encode_single(d, r.get(d))
            for d in MULTI:
                labels[d] = label_map.encode_multi(d, r.get(d))
            self.samples.append({"chunks": tok_chunks, "labels": labels, "id": r.get("id", "")})

    def __len__(self):
        return len(self.samples)

    def __getitem__(self, i):
        return self.samples[i]


class ChunkCollator:
    """把 B 篇文档的 chunks 展平 + 填充到 batch 内最长。

    返回:
      input_ids        (N_chunks, L) long
      attention_mask   (N_chunks, L) long
      doc_chunk_counts (B,) long —— 每篇文档的块数（model 用来重组 doc_vec）
      labels           {dim: (B,) long | (B, n) float}
    """

    def __init__(self, pad_id: int):
        self.pad_id = pad_id

    def __call__(self, batch):
        all_ids, counts = [], []
        for s in batch:
            all_ids.extend(s["chunks"])
            counts.append(len(s["chunks"]))
        L = max(len(ids) for ids in all_ids)
        N = len(all_ids)
        input_ids = torch.full((N, L), self.pad_id, dtype=torch.long)
        attn = torch.zeros((N, L), dtype=torch.long)
        for i, ids in enumerate(all_ids):
            input_ids[i, :len(ids)] = torch.tensor(ids, dtype=torch.long)
            attn[i, :len(ids)] = 1
        labels = {}
        for d in SINGLE:
            labels[d] = torch.tensor([s["labels"][d] for s in batch], dtype=torch.long)
        for d in MULTI:
            labels[d] = torch.tensor([s["labels"][d] for s in batch], dtype=torch.float)
        return {
            "input_ids": input_ids,
            "attention_mask": attn,
            "doc_chunk_counts": torch.tensor(counts, dtype=torch.long),
            "labels": labels,
        }
