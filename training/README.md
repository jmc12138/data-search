# bge-m3 5 头微调（data-search/training）

把 **BAAI/bge-m3**（XLM-RoBERTa-large，8192 token 上下文）微调成**网页 5 维分类器**，输入是 `npm run dataset` 产出的 jsonl。两种模式都跑、用 5-fold CV 对比哪个好：

- **frozen**：encoder 冻结，只训 5 个头（= docs 里推荐的 bge-m3+LR 起步，CPU 可跑）
- **lora**：encoder 加 LoRA(r=16) + 5 头（适配无线电/声波领域，需 GPU）

## 数据契约（来自 build-dataset.ts，已核对）

读 `data/dataset/{train,val,all}.jsonl` + `label2id.json`。每行：
```
{id, text, title, domain, keep:str, qwl_layers:str[], role:str|null,
 seed_value:str, signal_domains:str[], token_len, char_len, overflow, chunks:str[], n_chunks}
```
- 标签是**原始干净值**，非预编码；编码由训练侧做。
- `chunks.join("") === text`；逐块 bge-m3 编码后 **mean-pool** → 文档向量 → 5 头。
- **类目顺序 = `label2id.json` 里排好序的 classes，id=下标**。绝不能硬编码 `classify.ts` 的 const 顺序——例：`qwl_layers` 在 json 里是 `['云','器','网','链']`，不是 `['器','网','链','云']`。

| 维度 | 类型 | 类数 | 损失 | 备注 |
|---|---|---|---|---|
| keep | single | 4 | CE | |
| qwl_layers | multi | 4 | BCE | multi-hot |
| role | single | 9 | CE(`ignore_index=-100`) | **null→mask**（null 不是类）|
| seed_value | single | 4 | CE | |
| signal_domains | multi | 9 | BCE | `安防监控视频` 仅 1 样本（退化）|

## 架构

```
chunks: string[]
  → 每块 tokenize(max_len=8192) → encoder.forward
  → 每块 last_hidden_state 对非pad token mean-pool → chunk_vec
  → 同一文档的 chunk_vec 取均值 → doc_vec(1024)
  → dropout → 5 个 Linear(1024, n) 头
loss = CE(keep) + CE(role, ignore=-100) + CE(seed_value) + BCE(qwl_layers) + BCE(signal_domains)
```

## 文件

| 文件 | 职责 |
|---|---|
| `labels.py` | 读 label2id.json；类目↔id 编解码；类目顺序 hash 不变量 |
| `config.py` | TrainConfig + seed_everything + HF 环境变量 |
| `chunker.py` | build-dataset.ts 的 splitUnits+packChunks 的 Python 复刻（predict 用）|
| `model.py` | BgeMultiHead：encoder + 多块 mean-pool + 5 头 + role-mask 损失 |
| `data.py` | JsonlDataset + ChunkCollator（变长 n_chunks 展开填充）|
| `train.py` | CLI 入口；纯 PyTorch loop；frozen/lora 切换；存最佳 + artifacts |
| `evaluate.py` | 每维度 sklearn 指标 + 复合 macro-F1 |
| `folds.py` | 按 keep 分层 k-fold（复刻 build-dataset 划分语义）|
| `compare.py` | frozen×lora 跨 fold 对比，输出胜负表 |
| `predict.py` | 加载微调模型，对新 text/search.db 打标 |
| `smoke_data.py` | 造合成 jsonl+label2id，CPU 无数据也能跑通管线 |
| `requirements.txt` | peft（其余镜像里有）|

## 超参（默认）

| 参数 | frozen | lora |
|---|---|---|
| LR (encoder/LoRA) | — | 2e-4 |
| LR (heads) | 1e-3 | 1e-3 |
| batch / grad-accum | 1 / 32 | 1 / 16 |
| epochs / patience | 20 / 5 | 15 / 4 |
| head dropout | 0.3 | 0.1 |
| 精度 | fp16/bf16 或 CPU no | bf16 |
| grad checkpointing | off | on |
| LoRA r/alpha/targets | — | 16 / 32 / query,key,value,dense |
| class weights | inverse（BCE pos_weight 上限 10）| 同 |

## 运行（容器内，cwd=/app）

```bash
pip install -r training/requirements.txt          # 装 peft

# smoke（CPU，无真实数据，~1min）
python3 training/smoke_data.py --out /tmp/smoke --n 24
python3 training/train.py --mode frozen --train /tmp/smoke/train.jsonl \
  --val /tmp/smoke/val.jsonl --label2id /tmp/smoke/label2id.json \
  --out training/runs/smoke --epochs 2 --cpu --smoke

# 真实数据
python3 training/train.py --mode frozen --train data/dataset/train.jsonl \
  --val data/dataset/val.jsonl --label2id data/dataset/label2id.json --out training/runs/frozen_v1
python3 training/train.py --mode lora ... --out training/runs/lora_v1   # 需 GPU

# 对比 + 推理
python3 training/compare.py --all data/dataset/all.jsonl --label2id data/dataset/label2id.json --folds 5
python3 training/predict.py --run training/runs/lora_v1 --db data/search.db --limit 50
```

## 验证

1. **CPU smoke**（现在就能跑）：管线跑通、5 维指标表打印、`runs/smoke/` 有 `best_model`+`config.json`+`metrics.json`。
2. **宿主直接验证**：宿主已装 torch(CPU)+transformers+sklearn，frozen 模式可在宿主跑小批正确性验证（完整训练要 GPU）。
3. **GPU 全量**（待 nvidia-container-toolkit + docker 权限）：frozen/LoRA 各跑、5-fold 对比、predict 产物 schema 对齐 `page_labels`。

## 已知坑

1. **类目顺序**：必须动态读 `label2id.json`，存 `class_order_hash` 到 run config，predict 时再断言。
2. **role mask**：null→`-100`，CE `ignore_index`；role 指标只在非 null 上算（train 18 null）。整批 role 全 null 时 loss 置 0。
3. **退化类**：`signal_domains.安防监控视频` 仅 1 样本，inverse pos_weight 会爆炸→clamp 上限 10。
4. **8192 显存**：LoRA 开 grad checkpointing，batch=1 doc，bf16 优于 fp16（长序列 fp16 易 NaN）。
5. **HF 缓存**：容器内设 `HF_HOME=/app/.hf-cache`（在挂载的 /app 内），否则每次重启重下 2.3GB。
6. **peft targets**：用后缀名 `query,key,value,dense`（XLM-R 的 q/k/v + 三个 dense），`print_trainable_parameters` 应见 ~5-8M LoRA 参数。
7. **tokenizer 一致**：Python 侧统一 `AutoTokenizer.from_pretrained("BAAI/bge-m3")`（与 Xenova/transformers.js 同 vocab）。
