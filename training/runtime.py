"""Shared tokenizer, classifier, and checkpoint construction."""
from __future__ import annotations

from pathlib import Path


def precision_dtype(torch_module, precision: str, device_type: str | None = None):
    if device_type is not None and device_type != "cuda":
        return None
    if precision == "bf16":
        return torch_module.bfloat16
    if precision == "fp16":
        return torch_module.float16
    return None


def build_tokenizer(cfg):
    from transformers import AutoTokenizer

    tokenizer = AutoTokenizer.from_pretrained(
        cfg.model_name,
        trust_remote_code=cfg.trust_remote_code,
        local_files_only=True,
    )
    if tokenizer.pad_token_id is None:
        tokenizer.pad_token = tokenizer.eos_token
    return tokenizer


def build_classifier(cfg, label_map, dtype):
    try:
        from .model import HierarchicalPageClassifier
    except ImportError:
        from model import HierarchicalPageClassifier

    return HierarchicalPageClassifier(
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


def apply_lora(model, cfg) -> None:
    from peft import LoraConfig, TaskType, get_peft_model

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


def configure_training_model(model, cfg, lora_applier=None) -> None:
    if cfg.mode == "frozen":
        model.freeze_encoder()
    elif cfg.mode == "lora":
        (lora_applier or apply_lora)(model, cfg)
    if cfg.gradient_checkpointing:
        model.enable_gradient_checkpointing()


def configure_inference_model(model, cfg, lora_applier=None) -> None:
    if cfg.mode == "lora":
        (lora_applier or apply_lora)(model, cfg)


def load_inference_run(run_dir: str):
    import torch

    try:
        from .config import TrainConfig, set_hf_env
        from .labels import load_label2id
    except ImportError:
        from config import TrainConfig, set_hf_env
        from labels import load_label2id

    run = Path(run_dir)
    cfg = TrainConfig.from_json(str(run / "config.json"))
    set_hf_env(cfg)
    label_map = load_label2id(str(run / "label2id.json"))
    tokenizer = build_tokenizer(cfg)
    device = torch.device("cuda" if torch.cuda.is_available() else "cpu")
    dtype = precision_dtype(torch, cfg.precision, device.type)
    model = build_classifier(cfg, label_map, dtype)
    configure_inference_model(model, cfg)
    state = torch.load(
        run / "trainable_state.pt",
        map_location="cpu",
        weights_only=True,
    )
    model.load_state_dict(state, strict=False)
    model.to(device)
    if dtype is not None:
        model.to(dtype=dtype)
    model.eval()
    return cfg, label_map, tokenizer, model, device
