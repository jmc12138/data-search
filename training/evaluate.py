"""逐维度指标 + 复合指标 + 推理预测收集。

主指标（"成功率"代理）= 各头 weighted-F1（multi）/ accuracy（single）的均值。
另外报 macro-F1 与严格全对率，透明呈现稀有类/退化类的影响。
role 只在非 null 上计（null→target -100，mask 掉）。
"""
from __future__ import annotations
from contextlib import nullcontext
import numpy as np
import torch
from sklearn.metrics import f1_score, accuracy_score, classification_report

from labels import LabelMap, DIMS, SINGLE, MULTI, ROLE_NULL


@torch.no_grad()
def collect_preds(model, loader, device, amp_dtype=None):
    """跑一遍 loader，收集每维度的 true/pred。返回 {dim: {"true":np.array,"pred":np.array}}。
    只收集 model.active_heads 的维度（单任务时仅该头）。"""
    active = list(getattr(model, "active_heads", None) or DIMS)
    act_single = [d for d in active if d in SINGLE]
    act_multi = [d for d in active if d in MULTI]
    model.eval()
    all_true = {d: [] for d in active}
    all_pred = {d: [] for d in active}
    for batch in loader:
        ids = batch["input_ids"].to(device)
        mask = batch["attention_mask"].to(device)
        dcc = batch["doc_chunk_counts"].to(device)
        ctx = (torch.autocast(device_type="cuda", dtype=amp_dtype)
               if amp_dtype else nullcontext())
        with ctx:
            _, logits = model(ids, mask, dcc, labels=None)
        for d in act_single:
            all_pred[d].append(logits[d].argmax(-1).cpu().numpy())
            all_true[d].append(batch["labels"][d].numpy())
        for d in act_multi:
            pred = (torch.sigmoid(logits[d].float()) >= 0.5).long().cpu().numpy()
            all_pred[d].append(pred)
            all_true[d].append(batch["labels"][d].numpy())
    return {d: {"true": np.concatenate(all_true[d]),
                "pred": np.concatenate(all_pred[d])} for d in active}


@torch.no_grad()
def collect_logits(model, loader, device, amp_dtype=None):
    """同 collect_preds，但返回原始 logits（single）/ 原始 logits（multi，未 sigmoid）。
    供阈值扫描 / 集成平均用。shuffle=False 的 sampler 保证跨 run 顺序对齐。仅 active 维度。"""
    active = list(getattr(model, "active_heads", None) or DIMS)
    model.eval()
    all_true = {d: [] for d in active}
    all_logits = {d: [] for d in active}
    for batch in loader:
        ids = batch["input_ids"].to(device)
        mask = batch["attention_mask"].to(device)
        dcc = batch["doc_chunk_counts"].to(device)
        ctx = (torch.autocast(device_type="cuda", dtype=amp_dtype)
               if amp_dtype else nullcontext())
        with ctx:
            _, logits = model(ids, mask, dcc, labels=None)
        for d in active:
            all_logits[d].append(logits[d].detach().float().cpu().numpy())
            all_true[d].append(batch["labels"][d].numpy())
    return {d: {"logits": np.concatenate(all_logits[d]),
                "true": np.concatenate(all_true[d])} for d in active}


@torch.no_grad()
def collect_logits_indexed(model, loader, batch_iter, device, amp_dtype=None):
    """同 collect_logits，但额外返回 sample 下标顺序（来自 sampler 的 batch 列表），
    用于回映原始文档（raw 标签 / 文本片段）。batch_iter 与 loader 必须同序。仅 active 维度。"""
    active = list(getattr(model, "active_heads", None) or DIMS)
    model.eval()
    all_true = {d: [] for d in active}
    all_logits = {d: [] for d in active}
    idx_order = []
    for batch_idx, batch in zip(batch_iter, loader):
        ids = batch["input_ids"].to(device)
        mask = batch["attention_mask"].to(device)
        dcc = batch["doc_chunk_counts"].to(device)
        ctx = (torch.autocast(device_type="cuda", dtype=amp_dtype)
               if amp_dtype else nullcontext())
        with ctx:
            _, logits = model(ids, mask, dcc, labels=None)
        for d in active:
            all_logits[d].append(logits[d].detach().float().cpu().numpy())
            all_true[d].append(batch["labels"][d].numpy())
        idx_order.extend(batch_idx)
    out = {d: {"logits": np.concatenate(all_logits[d]),
               "true": np.concatenate(all_true[d])} for d in active}
    return out, np.array(idx_order)


def _eval_head(dim, yt, yp, classes):
    out = {}
    if dim == "role":
        m = yt != ROLE_NULL
        out["n_total"] = int(yt.size)
        out["n_scored"] = int(m.sum())
        yt, yp = yt[m], yp[m]
    if dim in SINGLE:
        out["acc"] = float(accuracy_score(yt, yp)) if len(yt) else 0.0
        out["f1_macro"] = float(f1_score(yt, yp, average="macro", zero_division=0))
        out["f1_weighted"] = float(f1_score(yt, yp, average="weighted", zero_division=0))
    else:
        out["f1_micro"] = float(f1_score(yt, yp, average="micro", zero_division=0))
        out["f1_macro"] = float(f1_score(yt, yp, average="macro", zero_division=0))
        out["f1_weighted"] = float(f1_score(yt, yp, average="weighted", zero_division=0))
        out["subset_acc"] = float((yt == yp).all(1).mean()) if len(yt) else 0.0
    return out


def evaluate_logits(logit_data: dict, lm: LabelMap, multi_thresholds: dict = None) -> dict:
    """logit_data[dim]={"logits","true"}。single→argmax；multi→sigmoid≥阈值（默认 0.5，可 per-class）。
    multi_thresholds: {dim: np.array(n_cls)} 或 {dim: float}。返回同 evaluate()。"""
    import torch.nn.functional as F
    preds = {}
    mt = multi_thresholds or {}
    for d in DIMS:
        if d not in logit_data:
            continue
        logits = logit_data[d]["logits"]
        yt = logit_data[d]["true"]
        if d in SINGLE:
            preds[d] = {"true": yt, "pred": logits.argmax(-1)}
        else:
            prob = 1.0 / (1.0 + np.exp(-logits))  # sigmoid
            thr = mt.get(d, 0.5)
            thr = np.full(prob.shape[1], thr) if np.isscalar(thr) else np.asarray(thr)
            preds[d] = {"true": yt, "pred": (prob >= thr[None, :]).astype(int)}
    return evaluate(preds, lm)


def evaluate(preds: dict, lm: LabelMap) -> dict:
    """preds[dim]={"true","pred"}。返回 {dim: metrics, "_composite": {...}, "_exact_match": float}。
    只评估 preds 中出现的维度（单任务时仅该头；多任务全 5 头）。"""
    res = {}
    primary = []          # 各头主指标（acc / weighted-F1）
    macros = []
    present = [d for d in DIMS if d in preds]
    for dim in present:
        p = preds[dim]
        m = _eval_head(dim, p["true"], p["pred"], lm.dims[dim].classes)
        res[dim] = m
        primary.append(m["acc"] if dim in SINGLE else m["f1_weighted"])
        macros.append(m["f1_macro"])
    # 严格全对率：所有 present 维度（role 仅非 null 文档参与；null 文档的 role 不计）
    n = None
    correct = None
    for dim in present:
        yt, yp = preds[dim]["true"], preds[dim]["pred"]
        if dim == "role":
            m = yt != ROLE_NULL
            ok = (yt[m] == yp[m])
            # null 文档视为该维通过（不惩罚）
            full = np.ones(yt.size, dtype=bool)
            full[m] = ok
        else:
            if dim in SINGLE:
                full = (yt == yp)
            else:
                full = (yt == yp).all(1)
        correct = full.copy() if correct is None else (correct & full)
        n = len(full) if n is None else n
    res["_composite"] = {
        "primary_mean": float(np.mean(primary)),   # ← 主指标（成功率代理；present 头均值）
        "f1_macro_mean": float(np.mean(macros)),
    }
    res["_exact_match"] = float(correct.mean()) if n else 0.0
    return res


def format_report(preds: dict, lm: LabelMap, metrics: dict) -> str:
    lines = []
    present = [d for d in DIMS if d in preds]
    head = (f"{'维度':<16}{'类型':<7}{'主指标':>8}{'f1_macro':>10}{'f1_w/micro':>11}"
            f"{'subset/acc':>11}{'n':>6}")
    lines.append(head)
    lines.append("-" * len(head))
    for dim in present:
        m = metrics[dim]
        typ = "single" if dim in SINGLE else "multi"
        if dim in SINGLE:
            lines.append(f"{dim:<16}{typ:<7}{m['acc']:>8.3f}{m['f1_macro']:>10.3f}"
                         f"{m['f1_weighted']:>11.3f}{'':>11}{m.get('n_scored', m.get('n_total', 0)):>6}")
        else:
            lines.append(f"{dim:<16}{typ:<7}{m['f1_weighted']:>8.3f}{m['f1_macro']:>10.3f}"
                         f"{m['f1_micro']:>11.3f}{m['subset_acc']:>11.3f}{preds[dim]['true'].shape[0]:>6}")
    lines.append("-" * len(head))
    lines.append(f"复合主指标(present 头 acc/weighted-F1 均值): {metrics['_composite']['primary_mean']:.4f}")
    lines.append(f"复合 macro-F1 均值:                          {metrics['_composite']['f1_macro_mean']:.4f}")
    lines.append(f"严格全对率(present 头同时正确):              {metrics['_exact_match']:.4f}")
    # 逐类明细（最弱类一目了然）
    lines.append("\n逐类明细（看哪些类拖后腿）:")
    for dim in present:
        yt, yp = preds[dim]["true"], preds[dim]["pred"]
        if dim == "role":
            m = yt != ROLE_NULL
            yt, yp = yt[m], yp[m]
        rep = classification_report(
            yt, yp, labels=range(len(lm.dims[dim].classes)),
            target_names=lm.dims[dim].classes, zero_division=0, digits=3)
        lines.append(f"\n[{dim}]\n{rep}")
    return "\n".join(lines)
