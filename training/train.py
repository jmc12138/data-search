#!/usr/bin/env python3
"""配置驱动的层级五头训练。多卡用 accelerate launch 启动。"""
from __future__ import annotations

import argparse
import json
import time
from pathlib import Path

from config import TrainConfig, seed_everything, set_hf_env


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser()
    parser.add_argument("--config", default="training/config.example.json")
    parser.add_argument("--train")
    parser.add_argument("--val")
    parser.add_argument("--label2id")
    parser.add_argument("--out")
    parser.add_argument("--limit", type=int)
    parser.add_argument("--epochs", type=int)
    parser.add_argument("--smoke", action="store_true")
    return parser.parse_args()


def apply_overrides(cfg: TrainConfig, args: argparse.Namespace) -> TrainConfig:
    if args.train is not None:
        cfg.train = args.train
    if args.val is not None:
        cfg.val = args.val
    if args.label2id is not None:
        cfg.label2id = args.label2id
    if args.out is not None:
        cfg.out = args.out
    if args.limit is not None:
        cfg.limit = args.limit
    if args.epochs is not None:
        cfg.epochs = args.epochs
    if args.smoke:
        cfg.epochs = min(cfg.epochs, 1)
        cfg.limit = cfg.limit or 32
        cfg.max_seq_len = min(cfg.max_seq_len, 256)
        cfg.max_chunks = min(cfg.max_chunks, 2)
        cfg.max_batch_tokens = min(cfg.max_batch_tokens, 4096)
        cfg.max_docs_per_batch = min(cfg.max_docs_per_batch, 4)
        cfg.early_stopping_patience = 1
    cfg.validate()
    return cfg


def class_weights(dataset, label_map, strategy: str):
    import torch
    from labels import NULL_VALUE

    if strategy == "none":
        return None
    result = {}
    for dim in label_map.dimensions:
        counts = torch.zeros(label_map.dims[dim].n, dtype=torch.float)
        for sample in dataset.samples:
            target = sample["targets"][dim]
            if target != NULL_VALUE:
                counts[target] += 1
        counts = counts.clamp_min(1)
        weights = counts.reciprocal()
        if strategy == "inverse_sqrt":
            weights = weights.sqrt()
        result[dim] = weights / weights.mean()
    return result


def evaluate(model, loader, accelerator, dimensions):
    import numpy as np
    import torch
    from metrics import compute_metrics

    model.eval()
    predictions = {dim: [] for dim in dimensions}
    targets = {dim: [] for dim in dimensions}
    losses = []
    with torch.no_grad():
        for batch in loader:
            logits = model(
                batch["input_ids"].to(accelerator.device),
                batch["attention_mask"].to(accelerator.device),
                batch["chunk_counts"].to(accelerator.device),
            )
            for dim in dimensions:
                pred = logits[dim].argmax(-1)
                truth = batch["targets"][dim]
                predictions[dim].append(pred.cpu().numpy())
                targets[dim].append(truth.cpu().numpy())
    merged_predictions = {dim: np.concatenate(values) for dim, values in predictions.items()}
    merged_targets = {dim: np.concatenate(values) for dim, values in targets.items()}
    return compute_metrics(merged_predictions, merged_targets), losses


def save_best(model, accelerator, cfg: TrainConfig, label_map, metrics: dict) -> None:
    if not accelerator.is_main_process:
        return
    out = Path(cfg.out)
    out.mkdir(parents=True, exist_ok=True)
    unwrapped = accelerator.unwrap_model(model)
    trainable = {
        name: parameter.detach().cpu()
        for name, parameter in unwrapped.named_parameters()
        if parameter.requires_grad
    }
    accelerator.save(trainable, out / "trainable_state.pt")
    (out / "config.json").write_text(
        json.dumps(cfg.to_dict(), ensure_ascii=False, indent=2) + "\n",
        encoding="utf-8",
    )
    (out / "label2id.json").write_text(
        json.dumps(label_map.to_schema(), ensure_ascii=False, indent=2) + "\n",
        encoding="utf-8",
    )
    (out / "metrics.json").write_text(
        json.dumps(metrics, ensure_ascii=False, indent=2) + "\n",
        encoding="utf-8",
    )


def main() -> None:
    args = parse_args()
    cfg = apply_overrides(TrainConfig.from_json(args.config), args)
    set_hf_env(cfg)
    seed_everything(cfg.seed)

    import torch
    from accelerate import Accelerator
    from accelerate.utils import DistributedDataParallelKwargs
    from peft import LoraConfig, TaskType, get_peft_model
    from torch.optim import AdamW
    from torch.utils.data import DataLoader
    from transformers import AutoTokenizer, get_cosine_schedule_with_warmup

    from data import PageCollator, PageDataset, TokenBudgetBatchSampler, sample_shapes
    from labels import load_label2id
    from model import HierarchicalPageClassifier, hierarchical_loss

    accelerator = Accelerator(
        mixed_precision=cfg.precision,
        gradient_accumulation_steps=cfg.grad_accum_steps,
        kwargs_handlers=[
            DistributedDataParallelKwargs(find_unused_parameters=True),
        ],
    )
    label_map = load_label2id(cfg.label2id)
    tokenizer = AutoTokenizer.from_pretrained(
        cfg.model_name,
        trust_remote_code=cfg.trust_remote_code,
        local_files_only=True,
    )
    if tokenizer.pad_token_id is None:
        tokenizer.pad_token = tokenizer.eos_token

    train_data = PageDataset(
        cfg.train, tokenizer, label_map, cfg.max_chunks, cfg.max_seq_len,
        cfg.chunk_selection, cfg.limit,
    )
    val_data = PageDataset(
        cfg.val, tokenizer, label_map, cfg.max_chunks, cfg.max_seq_len,
        cfg.chunk_selection, cfg.limit,
    )
    train_sampler = TokenBudgetBatchSampler(
        sample_shapes(train_data), cfg.max_batch_tokens, cfg.max_docs_per_batch,
        cfg.seed, True,
    )
    val_sampler = TokenBudgetBatchSampler(
        sample_shapes(val_data), cfg.max_batch_tokens, cfg.max_docs_per_batch,
        cfg.seed, False,
    )
    collator = PageCollator(tokenizer.pad_token_id)
    train_loader = DataLoader(
        train_data, batch_sampler=train_sampler, collate_fn=collator,
        num_workers=cfg.num_workers,
    )
    val_loader = DataLoader(
        val_data, batch_sampler=val_sampler, collate_fn=collator,
        num_workers=cfg.num_workers,
    )

    dtype = torch.bfloat16 if cfg.precision == "bf16" else (
        torch.float16 if cfg.precision == "fp16" else None
    )
    model = HierarchicalPageClassifier(
        cfg.model_name,
        label_map.num_classes(),
        cfg.head_hidden,
        cfg.head_dropout,
        cfg.token_pooling,
        cfg.chunk_pooling,
        cfg.trust_remote_code,
        cfg.attention_impl,
        dtype,
    )
    if cfg.mode == "frozen":
        model.freeze_encoder()
    elif cfg.mode == "lora":
        model.encoder = get_peft_model(
            model.encoder,
            LoraConfig(
                task_type=TaskType.FEATURE_EXTRACTION,
                r=cfg.lora_r,
                lora_alpha=cfg.lora_alpha,
                lora_dropout=cfg.lora_dropout,
                target_modules=list(cfg.lora_targets),
            ),
        )
    if cfg.gradient_checkpointing:
        model.enable_gradient_checkpointing()

    encoder_parameters = [
        parameter for parameter in model.encoder.parameters() if parameter.requires_grad
    ]
    head_parameters = [
        parameter
        for name, parameter in model.named_parameters()
        if parameter.requires_grad and not name.startswith("encoder.")
    ]
    groups = [{"params": head_parameters, "lr": cfg.head_learning_rate}]
    if encoder_parameters:
        groups.append({"params": encoder_parameters, "lr": cfg.learning_rate})
    optimizer = AdamW(groups, weight_decay=cfg.weight_decay)
    total_steps = max(1, len(train_loader) * cfg.epochs // cfg.grad_accum_steps)
    scheduler = get_cosine_schedule_with_warmup(
        optimizer,
        num_warmup_steps=int(total_steps * cfg.warmup_ratio),
        num_training_steps=total_steps,
    )
    weights = class_weights(train_data, label_map, cfg.class_weights)

    model, optimizer, train_loader, scheduler = accelerator.prepare(
        model, optimizer, train_loader, scheduler
    )
    if weights:
        weights = {dim: value.to(accelerator.device) for dim, value in weights.items()}

    best_score = -1.0
    stale_epochs = 0
    history = []
    training_started = time.perf_counter()
    for epoch in range(cfg.epochs):
        epoch_started = time.perf_counter()
        train_sampler.set_epoch(epoch)
        model.train()
        running_loss = 0.0
        optimizer.zero_grad()
        for batch in train_loader:
            with accelerator.accumulate(model):
                logits = model(
                    batch["input_ids"],
                    batch["attention_mask"],
                    batch["chunk_counts"],
                )
                loss, _ = hierarchical_loss(
                    logits,
                    batch["targets"],
                    weights,
                    batch["is_disagreement"],
                    cfg.disagreement_weight,
                )
                accelerator.backward(loss)
                if accelerator.sync_gradients:
                    accelerator.clip_grad_norm_(model.parameters(), cfg.max_grad_norm)
                optimizer.step()
                scheduler.step()
                optimizer.zero_grad()
            running_loss += float(loss.detach())

        metrics, _ = evaluate(
            model,
            val_loader,
            accelerator,
            label_map.dimensions,
        )
        score = metrics["summary"]["macro_f1_mean"]
        epoch_result = {
            "epoch": epoch + 1,
            "train_loss": running_loss / max(1, len(train_loader)),
            "validation": metrics,
            "epoch_seconds": round(time.perf_counter() - epoch_started, 2),
        }
        history.append(epoch_result)
        accelerator.print(
            f"epoch={epoch + 1} loss={epoch_result['train_loss']:.4f} "
            f"macro_f1={score:.4f} exact={metrics['summary']['exact_match']:.4f}"
        )
        if score > best_score:
            best_score = score
            stale_epochs = 0
            save_best(
                model,
                accelerator,
                cfg,
                label_map,
                {"best_epoch": epoch + 1, "history": history, "best": metrics},
            )
        else:
            stale_epochs += 1
            if stale_epochs >= cfg.early_stopping_patience:
                break

    accelerator.wait_for_everyone()
    max_memory_mib = (
        torch.cuda.max_memory_allocated(accelerator.device) / (1024 * 1024)
        if accelerator.device.type == "cuda"
        else 0.0
    )
    if accelerator.is_main_process:
        Path(cfg.out).mkdir(parents=True, exist_ok=True)
        (Path(cfg.out) / "runtime.json").write_text(
            json.dumps({
                "device": str(accelerator.device),
                "processes": accelerator.num_processes,
                "precision": cfg.precision,
                "max_cuda_memory_mib": round(max_memory_mib, 2),
                "train_samples": len(train_data),
                "val_samples": len(val_data),
                "elapsed_seconds": round(
                    time.perf_counter() - training_started,
                    2,
                ),
            }, ensure_ascii=False, indent=2) + "\n",
            encoding="utf-8",
        )
    accelerator.print(
        f"训练完成: train={len(train_data)} val={len(val_data)} "
        f"best_macro_f1={best_score:.4f} max_cuda_memory={max_memory_mib:.0f}MiB out={cfg.out}"
    )
    accelerator.end_training()


if __name__ == "__main__":
    main()
