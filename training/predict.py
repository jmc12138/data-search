#!/usr/bin/env python3
"""加载微调 run，对新文本 / jsonl 推理打标。

用法:
  python3 training/predict.py --run training/runs/lora_v1 --text "一段网页正文..."
  python3 training/predict.py --run training/runs/lora_v1 --jsonl data/dataset/val.jsonl --limit 20
  python3 training/predict.py --run training/runs/lora_v1 --db data/search.db --table pages --limit 50

新文本用 chunker.chunk_text 切块（与 build-dataset 同语义），复用训练侧的多块 mean-pool。
"""
from __future__ import annotations
import sys, os, json, argparse
from contextlib import nullcontext

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

# 同 train.py：模型已缓存，import transformers 前强制离线，避免 is_base_mistral 联网。
os.environ.setdefault("HF_ENDPOINT", "https://hf-mirror.com")
os.environ.setdefault("HF_HUB_OFFLINE", "1")
os.environ.setdefault("TRANSFORMERS_OFFLINE", "1")
os.environ.setdefault("TOKENIZERS_PARALLELISM", "false")

import torch
from transformers import AutoTokenizer

from config import TrainConfig, set_hf_env
from labels import LabelMap, SINGLE, MULTI
from chunker import chunk_text
from model import BgeMultiHead


def _reconstruct_cfg(run_dir) -> TrainConfig:
    raw = json.load(open(os.path.join(run_dir, "config.json"), encoding="utf-8"))
    default_keys = set(TrainConfig().__dict__.keys())
    kwargs = {k: (tuple(v) if k == "lora_targets" else v)
              for k, v in raw.items() if k in default_keys}
    return TrainConfig(**kwargs)


def load_run(run_dir, device):
    cfg = _reconstruct_cfg(run_dir)
    set_hf_env(cfg)
    schema = json.load(open(os.path.join(run_dir, "label_schema.json"), encoding="utf-8"))
    lm = LabelMap(schema)
    assert json.load(open(os.path.join(run_dir, "metrics.json"), encoding="utf-8"))["class_order_hash"] \
        == lm.class_order_hash, "类目顺序 hash 不匹配，label2id 已变，拒绝推理"
    tok = AutoTokenizer.from_pretrained(cfg.model_name)
    model = BgeMultiHead(cfg.model_name, lm.num_classes(), head_dropout=0.0,
                         head_type=cfg.head_type, head_hidden=cfg.head_hidden,
                         label_smoothing_per_head=cfg.label_smoothing_per_head,
                         active_heads=tuple(cfg.active_heads) if cfg.active_heads else None)
    if cfg.mode == "lora":
        from peft import LoraConfig, get_peft_model
        lc = LoraConfig(r=cfg.lora_r, lora_alpha=cfg.lora_alpha, lora_dropout=0.0,
                        target_modules=list(cfg.lora_targets))
        model.encoder = get_peft_model(model.encoder, lc)
    model.to(device)
    sd = torch.load(os.path.join(run_dir, "best_model.pt"), map_location=device)
    missing, unexpected = model.load_state_dict(sd, strict=False)
    model.eval()
    return cfg, lm, tok, model


@torch.no_grad()
def _predict_chunks(token_chunks, cfg, lm, tok, model, device, amp):
    L = max(len(x) for x in token_chunks)
    input_ids = torch.full((len(token_chunks), L), tok.pad_token_id, dtype=torch.long)
    attn = torch.zeros((len(token_chunks), L), dtype=torch.long)
    for i, x in enumerate(token_chunks):
        input_ids[i, :len(x)] = torch.tensor(x)
        attn[i, :len(x)] = 1
    dcc = torch.tensor([len(token_chunks)], dtype=torch.long)
    ctx = torch.autocast(device_type="cuda", dtype=amp) if amp else nullcontext()
    with ctx:
        _, logits = model(input_ids.to(device), attn.to(device), dcc.to(device))
    out = {}
    active = list(getattr(model, "active_heads", None) or list(SINGLE) + list(MULTI))
    for d in [x for x in active if x in SINGLE]:
        out[d] = lm.decode_single(d, int(logits[d].argmax(-1)[0]))
    for d in [x for x in active if x in MULTI]:
        prob = torch.sigmoid(logits[d].float()[0])
        out[d] = lm.decode_multi(d, (prob >= 0.5).long().tolist())
        out[d + "_scores"] = {lm.dims[d].classes[i]: round(float(prob[i]), 3)
                              for i in range(prob.numel()) if prob[i] >= 0.3}
    return out


def predict_text(text, cfg, lm, tok, model, device, amp):
    chunks = chunk_text(text, tok, budget=cfg.chunk_budget)[:cfg.max_chunks] or [text[:1]]
    token_chunks = [tok.encode(c, add_special_tokens=True, truncation=True,
                               max_length=cfg.max_seq_len) for c in chunks]
    return _predict_chunks(token_chunks, cfg, lm, tok, model, device, amp)


def _iter_db(db, table, text_col, limit):
    import sqlite3
    con = sqlite3.connect(db)
    con.row_factory = sqlite3.Row
    sql = f"SELECT * FROM {table}"
    rows = con.execute(sql).fetchall()
    if limit:
        rows = rows[:limit]
    for r in rows:
        d = dict(r)
        d["text"] = d.get(text_col) or "\n".join(str(v) for v in d.values() if isinstance(v, str))
        yield d
    con.close()


def main():
    p = argparse.ArgumentParser()
    p.add_argument("--run", required=True)
    p.add_argument("--text", default=None)
    p.add_argument("--jsonl", default=None)
    p.add_argument("--db", default=None)
    p.add_argument("--table", default="pages")
    p.add_argument("--text-col", default="text")
    p.add_argument("--limit", type=int, default=0)
    p.add_argument("--cpu", action="store_true")
    args = p.parse_args()

    device = torch.device("cuda" if (torch.cuda.is_available() and not args.cpu) else "cpu")
    amp = torch.bfloat16 if device.type == "cuda" else None
    cfg, lm, tok, model = load_run(args.run, device)

    def emit(text, rid=""):
        pred = predict_text(text, cfg, lm, tok, model, device, amp)
        print(json.dumps({"id": rid, "pred": pred}, ensure_ascii=False))

    if args.text is not None:
        print(json.dumps(predict_text(args.text, cfg, lm, tok, model, device, amp),
                         ensure_ascii=False, indent=2))
    elif args.jsonl:
        rows = [json.loads(l) for l in open(args.jsonl, encoding="utf-8")]
        for r in (rows[:args.limit] if args.limit else rows):
            emit(r.get("text", ""), r.get("id", ""))
    elif args.db:
        for r in _iter_db(args.db, args.table, args.text_col, args.limit):
            emit(r.get("text", ""), r.get("id", r.get("url", "")))
    else:
        print("给 --text / --jsonl / --db 之一", file=sys.stderr)


if __name__ == "__main__":
    main()
