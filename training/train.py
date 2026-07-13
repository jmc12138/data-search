#!/usr/bin/env python3
"""bge-m3 5 头微调入口。frozen / lora 两种模式，纯 PyTorch loop。

设计见 README.md。要点：
  - frozen: encoder 冻结只训 5 头；forward 走 no_grad 省显存。
  - lora:    peft LoRA 套在 encoder 上 + 头；grad checkpointing；bf16。
  - 类别不均衡: inverse class weight（single CE）+ pos_weight（multi BCE，clamp 上限）。
  - role null→-100 mask；整批 role 全 null 时 loss 跳过该项。
  - 每轮 val 评估，存最佳（仅可训练参数）+ config + label_schema + metrics；早停。
"""
from __future__ import annotations
import sys, os, json, math, time, argparse
from contextlib import nullcontext
from collections import Counter

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

# 模型已全量缓存。必须在 import transformers **之前**设：huggingface_hub 的 ENDPOINT /
# HF_HUB_OFFLINE 在 import 时冻结，且 transformers 5.x 加载 tokenizer 时 is_base_mistral()
# 会联网查 HF API，本机到 huggingface.co 不可达 → Network is unreachable。强制离线绕过。
os.environ.setdefault("HF_ENDPOINT", "https://hf-mirror.com")
os.environ.setdefault("HF_HUB_OFFLINE", "1")
os.environ.setdefault("TRANSFORMERS_OFFLINE", "1")
os.environ.setdefault("TOKENIZERS_PARALLELISM", "false")

import numpy as np
import torch
from torch.utils.data import DataLoader
from torch.optim import AdamW
from transformers import AutoTokenizer, get_linear_schedule_with_warmup

from config import TrainConfig, seed_everything, set_hf_env
from labels import load_label2id, DIMS, SINGLE, MULTI
from data import JsonlDataset, ChunkCollator, TokenBudgetBatchSampler, doc_lengths
from model import BgeMultiHead
from evaluate import collect_preds, evaluate, format_report


# ----------------------------- CLI -----------------------------
def build_cfg(argv=None) -> TrainConfig:
    p = argparse.ArgumentParser(description="bge-m3 5 头微调")
    p.add_argument("--mode", default="frozen", choices=["frozen", "lora", "full"])
    p.add_argument("--train", required=True)
    p.add_argument("--val", required=True)
    p.add_argument("--label2id", required=True)
    p.add_argument("--out", required=True)
    p.add_argument("--epochs", type=int)
    p.add_argument("--lr", type=float)
    p.add_argument("--lr-heads", type=float)
    p.add_argument("--batch-size", type=int)
    p.add_argument("--grad-accum", type=int)
    p.add_argument("--max-tokens", type=int)
    p.add_argument("--head-dropout", type=float)
    p.add_argument("--head-type", choices=["linear", "mlp"], default=None)
    p.add_argument("--head-hidden", type=int)
    p.add_argument("--label-smoothing", type=float)
    p.add_argument("--ls-per-head", default=None,
                   help='per-head label smoothing JSON, 如 \'{"role":0.1,"signal_domains":0.1,"keep":0}\'')
    p.add_argument("--heads", default=None,
                   help="只训/评这些头（逗号分隔，如 role）；空=全 5 头多任务。单任务实验用")
    p.add_argument("--max-chunks", type=int)
    p.add_argument("--max-seq-len", type=int)
    p.add_argument("--lora-r", type=int)
    p.add_argument("--lora-alpha", type=int)
    p.add_argument("--lora-targets", default=None)
    p.add_argument("--lora-dropout", type=float)
    p.add_argument("--warmup-ratio", type=float)
    p.add_argument("--weight-decay", type=float)
    p.add_argument("--patience", type=int)
    p.add_argument("--class-weights", choices=["none", "inverse"])
    p.add_argument("--pos-weight-cap", type=float)
    p.add_argument("--seed", type=int)
    p.add_argument("--limit", type=int)
    p.add_argument("--max-grad-norm", type=float)
    p.add_argument("--hf-home", default=None)
    # 各头损失权重
    for d, key in (("keep", "w-keep"), ("qwl_layers", "w-qwl"),
                   ("role", "w-role"), ("seed_value", "w-seed"), ("signal_domains", "w-signal")):
        p.add_argument(f"--{key}", type=float, dest=f"w_{d}")
    p.add_argument("--cpu", action="store_true")
    p.add_argument("--smoke", action="store_true")
    p.add_argument("--model-name", default=None,
                   help="encoder 模型（默认 cfg.model_name=BAAI/bge-m3；Qwen 跑 Qwen/Qwen3-Embedding-4B/8B）")
    p.add_argument("--torch-dtype", default=None, choices=[None, "bf16", "fp32"],
                   help="模型加载精度（Qwen 建议 bf16 省显存；None=transformers 默认）")
    p.add_argument("--attn-impl", default=None, choices=[None, "sdpa", "eager", "flash_attention_2"],
                   help="注意力实现（Hopper 建议 sdpa；None=默认）")
    p.add_argument("--eval-every", type=int, default=1, help="每 N 步 eval（默认每 epoch）")
    args = p.parse_args(argv)

    cfg = TrainConfig()
    cfg.mode = args.mode
    cfg.train, cfg.val, cfg.label2id, cfg.out = args.train, args.val, args.label2id, args.out
    cfg.smoke, cfg.cpu = args.smoke, args.cpu
    num_fields = ["epochs", "lr", "lr_heads", "batch_size", "grad_accum", "max_tokens",
                  "head_dropout", "max_chunks", "max_seq_len", "lora_r", "lora_alpha",
                  "lora_dropout", "warmup_ratio", "weight_decay", "patience",
                  "pos_weight_cap", "seed", "limit", "max_grad_norm",
                  "head_hidden", "label_smoothing"]
    for f in num_fields:
        v = getattr(args, f, None)
        if v is not None:
            setattr(cfg, f, v)
    if args.class_weights:
        cfg.class_weights = args.class_weights
    if args.head_type:
        cfg.head_type = args.head_type
    if args.ls_per_head:
        cfg.label_smoothing_per_head = json.loads(args.ls_per_head)
    if args.lora_targets:
        cfg.lora_targets = tuple(args.lora_targets.split(","))
    if args.heads:
        cfg.active_heads = tuple(d.strip() for d in args.heads.split(",") if d.strip())
    if args.hf_home:
        cfg.hf_home = args.hf_home
    for d in DIMS:
        v = getattr(args, f"w_{d}", None)
        if v is not None:
            setattr(cfg, f"w_{d}", v)
    if args.model_name:
        cfg.model_name = args.model_name
    cfg._torch_dtype_str = args.torch_dtype     # main 里转 torch.dtype
    cfg._attn_impl = args.attn_impl
    cfg._eval_every = args.eval_every
    return cfg


# ----------------------------- 类别权重 -----------------------------
def compute_class_weights(ds: JsonlDataset, pos_weight_cap: float):
    """inverse freq：single→CE weight；multi→BCE pos_weight（clamp 上限，防 1 样本类爆炸）。"""
    n = len(ds)
    single_w, multi_pw = {}, {}
    for d in SINGLE:
        cnt = Counter()
        for s in ds.samples:
            v = s["labels"][d]
            if v >= 0:           # role null=-100 不参与
                cnt[v] += 1
        k = len(cnt) or 1
        w = []
        for i in range(len(ds.lm.dims[d].classes)):
            c = cnt.get(i, 0)
            # inverse: n/(k*c)；0 样本类权重给 0（永不被索引）
            w.append(0.0 if c == 0 else n / (k * c))
        single_w[d] = torch.tensor(w, dtype=torch.float)
    for d in MULTI:
        arr = np.array([s["labels"][d] for s in ds.samples])  # (N, n_cls)
        pos = arr.sum(0)
        neg = n - pos
        pw = np.where(pos > 0, neg / np.maximum(pos, 1), pos_weight_cap)
        pw = np.minimum(pw, pos_weight_cap)
        multi_pw[d] = torch.tensor(pw, dtype=torch.float)
    return single_w, multi_pw


# ----------------------------- 训练 -----------------------------
def main():
    cfg = build_cfg()
    seed_everything(cfg.seed)
    set_hf_env(cfg)

    device = torch.device("cuda" if (torch.cuda.is_available() and not cfg.cpu) else "cpu")
    amp_dtype = torch.bfloat16 if device.type == "cuda" else None
    print(f"[env] device={device} amp={amp_dtype} mode={cfg.mode} "
          f"frozen-encoder={'Y' if cfg.mode=='frozen' else 'N'}", flush=True)

    lm = load_label2id(cfg.label2id)
    num_classes = lm.num_classes()
    print(f"[data] class_order_hash={lm.class_order_hash} num_classes={num_classes}", flush=True)

    tok = AutoTokenizer.from_pretrained(cfg.model_name)
    if tok.pad_token_id is None:
        tok.pad_token = tok.eos_token   # Qwen 等因果模型无 pad → 用 eos 凑
        print(f"[tok] pad_token 缺失，用 eos (id={tok.pad_token_id}) 顶替", flush=True)

    train_ds = JsonlDataset(cfg.train, tok, lm, cfg.max_chunks, cfg.max_seq_len, cfg.limit)
    val_ds = JsonlDataset(cfg.val, tok, lm, cfg.max_chunks, cfg.max_seq_len)
    print(f"[data] train={len(train_ds)} val={len(val_ds)} "
          f"(limit={cfg.limit})", flush=True)
    assert len(train_ds) and len(val_ds), "数据集为空"

    collator = ChunkCollator(tok.pad_token_id)
    train_sampler = TokenBudgetBatchSampler(doc_lengths(train_ds), max_tokens=cfg.max_tokens,
                                            max_docs=cfg.batch_size, seed=cfg.seed, shuffle=True)
    val_sampler = TokenBudgetBatchSampler(doc_lengths(val_ds), max_tokens=cfg.max_tokens,
                                          max_docs=cfg.batch_size, seed=cfg.seed, shuffle=False)
    train_loader = DataLoader(train_ds, batch_sampler=train_sampler,
                              collate_fn=collator, num_workers=0)
    val_loader = DataLoader(val_ds, batch_sampler=val_sampler,
                            collate_fn=collator, num_workers=0)

    # ---- 模型 ----
    _dtype = {"bf16": torch.bfloat16, "fp32": torch.float32}.get(cfg._torch_dtype_str)
    model = BgeMultiHead(cfg.model_name, num_classes, head_dropout=cfg.head_dropout,
                         head_type=cfg.head_type, head_hidden=cfg.head_hidden,
                         label_smoothing=cfg.label_smoothing,
                         label_smoothing_per_head=cfg.label_smoothing_per_head,
                         active_heads=cfg.active_heads or None,
                         torch_dtype=_dtype, attn_impl=cfg._attn_impl)
    if cfg.active_heads:
        print(f"[model] active_heads={list(cfg.active_heads)} （单/子任务：encoder 独占这些头）", flush=True)
    # 损失权重
    model.set_loss_weights({"keep": cfg.w_keep, "qwl_layers": cfg.w_qwl,
                            "role": cfg.w_role, "seed_value": cfg.w_seed,
                            "signal_domains": cfg.w_signal})
    if cfg.mode == "lora":
        from peft import LoraConfig, get_peft_model
        lc = LoraConfig(r=cfg.lora_r, lora_alpha=cfg.lora_alpha,
                        lora_dropout=cfg.lora_dropout, target_modules=list(cfg.lora_targets))
        model.encoder = get_peft_model(model.encoder, lc)
        model.enable_grad_checkpointing()
        print("[model] LoRA applied", flush=True)
    elif cfg.mode == "full":
        model.enable_grad_checkpointing()
        print("[model] full fine-tune（全 568M 可训，grad checkpointing on）", flush=True)
    else:
        model.freeze_encoder()

    model.to(device)

    # 类别权重（搬到 device 后再 copy 进 buffer）
    if cfg.class_weights == "inverse":
        sw, pw = compute_class_weights(train_ds, cfg.pos_weight_cap)
        model.set_class_weights({d: t.to(device) for d, t in sw.items()},
                                {d: t.to(device) for d, t in pw.items()})
        print(f"[loss] class_weights=inverse (pos_weight_cap={cfg.pos_weight_cap})", flush=True)
    else:
        print("[loss] class_weights=none", flush=True)

    # ---- 优化器（头单独 lr；lora/full 另给 encoder 组 lr）----
    head_params = list(model.heads.parameters())
    if cfg.mode == "lora":
        lora_params = [p for n, p in model.named_parameters()
                       if p.requires_grad and "lora_" in n.lower()]
        optim = AdamW([
            {"params": head_params, "lr": cfg.lr_heads},
            {"params": lora_params, "lr": cfg.lr},
        ], weight_decay=cfg.weight_decay)
        n_train = sum(p.numel() for p in head_params) + sum(p.numel() for p in lora_params)
    elif cfg.mode == "full":
        enc_params = [p for n, p in model.encoder.named_parameters() if p.requires_grad]
        optim = AdamW([
            {"params": enc_params, "lr": cfg.lr},        # encoder 低 LR（如 1e-5）
            {"params": head_params, "lr": cfg.lr_heads}, # 头高 LR（如 1e-3）
        ], weight_decay=cfg.weight_decay)
        n_train = sum(p.numel() for p in enc_params) + sum(p.numel() for p in head_params)
    else:
        optim = AdamW(head_params, lr=cfg.lr, weight_decay=cfg.weight_decay)
        n_train = sum(p.numel() for p in head_params)
    trainable_keys = {n for n, p in model.named_parameters() if p.requires_grad}
    print(f"[optim] trainable params={n_train/1e6:.2f}M | heads_lr={cfg.lr_heads} "
          f"{'lora_lr='+str(cfg.lr) if cfg.mode=='lora' else ''}", flush=True)

    steps_per_epoch = math.ceil(len(train_loader) / cfg.grad_accum)
    total_steps = steps_per_epoch * cfg.epochs
    warmup = int(cfg.warmup_ratio * total_steps)
    sched = get_linear_schedule_with_warmup(optim, warmup, total_steps)
    print(f"[sched] total_steps={total_steps} warmup={warmup} "
          f"steps/epoch={steps_per_epoch} accum={cfg.grad_accum}", flush=True)

    os.makedirs(cfg.out, exist_ok=True)
    best_primary, best_epoch, bad = -1.0, -1, 0
    t_start = time.time()
    for epoch in range(1, cfg.epochs + 1):
        model.train()
        train_sampler.set_epoch(epoch - 1)
        if cfg.mode == "frozen":
            model.encoder.eval()       # encoder 保持 eval（dropout off），头在 train
        optim.zero_grad()
        run_loss, seen, micro = 0.0, 0, 0
        te = time.time()
        for i, batch in enumerate(train_loader):
            ids = batch["input_ids"].to(device)
            mask = batch["attention_mask"].to(device)
            dcc = batch["doc_chunk_counts"].to(device)
            labels = {d: batch["labels"][d].to(device) for d in model.active_heads}
            ctx = (torch.autocast(device_type="cuda", dtype=amp_dtype)
                   if amp_dtype else nullcontext())
            with ctx:
                loss, _ = model(ids, mask, dcc, labels=labels)
                loss = loss / cfg.grad_accum
            loss.backward()
            run_loss += float(loss) * cfg.grad_accum
            seen += dcc.size(0)
            if (i + 1) % cfg.grad_accum == 0:
                torch.nn.utils.clip_grad_norm_(
                    (p for p in model.parameters() if p.requires_grad), cfg.max_grad_norm)
                optim.step()
                sched.step()
                optim.zero_grad()
                micro += 1
        # flush 残留梯度（epoch 末不足 grad_accum 的那几个 micro-batch，否则白累加）
        if micro * cfg.grad_accum < len(train_loader):
            torch.nn.utils.clip_grad_norm_(
                (p for p in model.parameters() if p.requires_grad), cfg.max_grad_norm)
            optim.step()
            sched.step()
            optim.zero_grad()
            micro += 1

        # ---- eval ----
        preds = collect_preds(model, val_loader, device, amp_dtype)
        metrics = evaluate(preds, lm)
        primary = metrics["_composite"]["primary_mean"]
        dt = time.time() - te
        flag = ""
        if primary > best_primary + 1e-6:
            best_primary, best_epoch, bad = primary, epoch, 0
            _save_best(model, cfg, lm, metrics, epoch, primary, trainable_keys)
            flag = " ★ saved"
        else:
            bad += 1
        print(f"[epoch {epoch:>2}/{cfg.epochs}] loss={run_loss/max(micro,1):.4f} "
              f"primary={primary:.4f} macro={metrics['_composite']['f1_macro_mean']:.4f} "
              f"exact={metrics['_exact_match']:.4f} | best={best_primary:.4f}@{best_epoch}"
              f" patience={bad}/{cfg.patience} ({dt:.0f}s){flag}", flush=True)

        if bad >= cfg.patience:
            print(f"[early-stop] {cfg.patience} 轮无提升，停止。", flush=True)
            break

    # ---- 最终报告 ----
    print("\n" + "=" * 72)
    print(f"最佳模型: epoch {best_epoch} | 复合主指标={best_primary:.4f}")
    # 重载最佳权重再打一次完整报告
    best_ckpt = os.path.join(cfg.out, "best_model.pt")
    if os.path.exists(best_ckpt):
        sd = torch.load(best_ckpt, map_location=device)
        model.load_state_dict(sd, strict=False)
    preds = collect_preds(model, val_loader, device, amp_dtype)
    metrics = evaluate(preds, lm)
    print(format_report(preds, lm, metrics))
    summary = {
        "best_epoch": best_epoch, "best_primary": best_primary,
        "primary_mean": metrics["_composite"]["primary_mean"],
        "f1_macro_mean": metrics["_composite"]["f1_macro_mean"],
        "exact_match": metrics["_exact_match"],
        "elapsed_sec": round(time.time() - t_start, 1),
        "device": str(device), "mode": cfg.mode,
    }
    with open(os.path.join(cfg.out, "summary.json"), "w", encoding="utf-8") as f:
        json.dump(summary, f, ensure_ascii=False, indent=2)
    print(f"\n[done] {json.dumps(summary, ensure_ascii=False)}", flush=True)


def _save_best(model, cfg, lm, metrics, epoch, primary, trainable_keys):
    sd = {k: v for k, v in model.state_dict().items()
          if k in trainable_keys or any(k.startswith(p) for p in
             ("sw_", "pw_"))}  # 头权重 + 类权重 buffer（小）
    torch.save(sd, os.path.join(cfg.out, "best_model.pt"))
    with open(os.path.join(cfg.out, "config.json"), "w", encoding="utf-8") as f:
        json.dump(cfg.to_dict(), f, ensure_ascii=False, indent=2)
    with open(os.path.join(cfg.out, "label_schema.json"), "w", encoding="utf-8") as f:
        json.dump(lm.to_schema(), f, ensure_ascii=False, indent=2)
    with open(os.path.join(cfg.out, "metrics.json"), "w", encoding="utf-8") as f:
        json.dump({"class_order_hash": lm.class_order_hash,
                   "best_composite": primary, "epoch": epoch,
                   "metrics": metrics}, f, ensure_ascii=False, indent=2)


if __name__ == "__main__":
    main()
