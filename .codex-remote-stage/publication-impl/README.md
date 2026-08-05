# data-search

网页抓取、资产/发现跳板分类、双模型一致性分析和五头分类训练数据构建。项目要求在 `data-search-docker` 容器内运行。

## 流程

```text
expand → search 或 crawl-urls → classify --model both → compare-labels → dataset → training
```

### 1. 直接从 `urls.txt` 抓取

默认读取 `data/urls.txt`，支持 `rank<TAB>url<TAB>title` 和一行一个 URL；跳过注释、空行、非法 URL，并按规范化 URL 去重。该入口跳过 Serper。

```bash
npm run crawl
npm run crawl -- data/urls.txt --max-pages 10 --no-render
npm run crawl -- data/urls.txt --dir data/search/manual
```

抓取复用静态 fetch、Playwright 渲染、SQLite、raw/text/screenshot、审计、TTL 和断点续跑逻辑。

### 2. Proxychains

抓取代理由 `src/config.ts` 集中控制：

```ts
CRAWL_USE_PROXYCHAINS: true
PROXYCHAINS_BIN: '/usr/bin/proxychains4'
PROXYCHAINS_CONFIG_FILE: 'data/proxychains.conf'
PROXYCHAINS_PROXY_TYPE: 'socks5'
PROXYCHAINS_PROXY_HOST: 'host.docker.internal'
PROXYCHAINS_PROXY_PORT: 29999
```

开启时只把抓取阶段置于 proxychains 子进程；Serper、GLM、DeepSeek 不由该开关强制代理。LLM/API 仍遵循 `HTTP_PROXY`、`HTTPS_PROXY`、`NO_PROXY`。生成配置会绕过 localhost、10/8、172.16/12 和 192.168/16。

### 3. 双模型打标签

```bash
npm run classify -- --model both
npm run classify -- --model glm-5.2
npm run classify -- --model deepseek-pro
npm run classify -- --model both --redo
npm run classify -- --model both --glm-concurrency 5 --deepseek-concurrency 500
npm run classify -- --model qwen4b   # 本地训练好的分类服务，需先起 Triton（见下）
```

GLM 5.2 和 DeepSeek Pro 的结果以 `(url_hash, provider)` 复合主键分别保存。`--redo` 只覆盖所选 provider。
默认并发在 provider 注册表 `src/llm/provider.ts` 的 `PROVIDERS[…].defaultConcurrency` 中按 provider 声明：GLM 5、DeepSeek 500、qwen4b 32。分类器使用固定 worker pool，每条结果完成后立即写入 SQLite；`--concurrency` 可统一覆盖，两个 provider 专用参数可分别覆盖。新增 provider 只需在注册表加一条记录（计费分桶/默认并发/是否参与共识/chat 工厂）。
两者都按官方 Anthropic Messages 协议调用并使用 `x-api-key`：

- GLM Coding Plan：`https://open.bigmodel.cn/api/anthropic/v1/messages`
- DeepSeek：`https://api.deepseek.com/anthropic/v1/messages`

分类字段：

| 字段 | 类型 |
|---|---|
| `is_asset` | boolean |
| `asset_type` | `instance` / `software` / null |
| `is_discovery` | boolean |
| `discovery_type` | `forum` / `directory` / `blog` / null |
| `role` | `vendor_page` / `online_instance` / `code_repo` / `forum` / `directory` / `article` / `documentation` / `paper` / `shop` / `org_gov` / `other` / null |
| `entity_name` | 资产规范名 / null |

`drop` 不存储，由 `!is_asset && !is_discovery` 派生。空页不调用 LLM，也不依据标题或域名猜测。

#### 本地 qwen4b 分类服务（Triton 部署）

`--model qwen4b` 调本地训练好的「encoder + 5 分类头」服务（不是 chat/生成式），不并入 `both` 共识。
生产推荐用 NVIDIA Triton 承载（动态 batching，并发请求自动攒 batch 一次 GPU 前向）：

```bash
# 需 nvidia-container-toolkit；权重目录默认 /data/datasearch-models/qwen4b-lora-v1-merged
docker compose -f training/triton/docker-compose.yml up -d --build
curl http://127.0.0.1:8000/v2/health/ready
npm run classify -- --model qwen4b
```

Node 客户端按 `QWEN_CLASSIFIER_URL` 自动识别协议：默认简易 `training/serve.py`（`http://127.0.0.1:8000/classify`，
FastAPI 全局锁串行，建议 `--concurrency 1~2`）；部署了 Triton 时设
`QWEN_CLASSIFIER_URL=http://127.0.0.1:8000/v2/models/qwen4b_classifier/infer`（KServe v2）。详见 `CLAUDE.md` 和 `training/triton/`。

### 4. 双模型比较

```bash
npm run compare-labels
```

输出：

```text
docs/双模型标签对比.md
docs/双模型标签对比.json
```

统计五个分类字段逐项一致率、五字段完全一致率、规范化资产名一致率、缺失结果、主要冲突组合和典型分歧页面。

### 5. 数据集

```bash
npm run dataset                         # 默认 provider=consensus
npm run dataset -- --provider glm-5.2
npm run dataset -- --provider deepseek-pro
npm run dataset -- --no-tokenizer
```

`consensus` 只保留 GLM 与 DeepSeek Pro 五个分类字段完全一致的页面。输出行：

```ts
{
  id, text, title, domain, provider,
  is_asset, asset_type, is_discovery, discovery_type, role, entity_name,
  token_len, char_len, overflow, chunks, n_chunks
}
```

分块保持 `chunks.join('') === text`。默认从 `/models/bge-m3` 加载 tokenizer，失败或 `--no-tokenizer` 时使用保守字符预算。
train/val 按 domain 分组，禁止同一网站泄漏到两边；`disagreements.jsonl` 保存双模型分歧页供人工复核，不进入 consensus 训练集。

### 6. Python 训练

训练代码按新数据集重写为层级五头：

```text
is_asset → asset_type（仅 is_asset=true 时计算子头损失）
is_discovery → discovery_type（仅 is_discovery=true 时计算子头损失）
role（独立页面形态）
```

所有显存相关参数都在配置文件：BGE-M3 用 `training/config.example.json`，Qwen 4B/8B 分别用 `training/config.qwen4b.example.json`、`training/config.qwen8b.example.json`。可配置模型路径、frozen/LoRA/full、precision、序列长度、chunk 选择、batch token 预算、梯度累积和 LoRA 参数。长页面默认保留头尾 chunks，batch 按实际 `总 chunks × padding 长度` 预算。

```bash
python3 -m unittest training.test_labels training.test_training
python3 training/smoke_data.py --out data/smoke --schema data/dataset/label2id.json --n 40
python3 training/train.py \
  --config training/config.example.json \
  --train data/smoke/train.jsonl \
  --val data/smoke/val.jsonl \
  --label2id data/smoke/label2id.json \
  --out training/runs/smoke \
  --smoke

python3 training/predict.py \
  --run training/runs/smoke \
  --text "网页正文"
```

多 GPU 使用 Accelerate：

```bash
accelerate launch training/train.py --config training/config.example.json
```

支持 bge-m3、Qwen3-Embedding-4B 和 Qwen3-Embedding-8B，以及 frozen、LoRA、full 三种模式。

### 7. 聚焦爬虫 + 四线闭环流水线（外链扩展）

在种子基础上自动向外扩展、边抓边分类、发现新资产/跳板并回灌队列，形成闭环：

```text
focus-crawl（抓取+分类+外链打分入队）
   → extract（flash 抽取实体/资产 + 产出 related_urls / 新实体关键词）
   → search-expand（Serper 按关键词搜索，结果入候选）
   → score-candidates（候选打分，达标入 frontier）→ 回到 focus-crawl
```

一键编排（四线，两种模式）：

```bash
# 并行模式（默认，config.PIPELINE.PARALLEL=true）：crawl 常驻产出，
# extract/search-expand/score-candidates 以 watch 常驻消费，同时跑，吞吐最高。
npm run pipeline -- --seeds data/seed-focus.txt --db data/run.db --out data/run --budget 20

npm run pipeline -- --serial   # 串行模式：四线按轮轮转（调试/低资源用）
```

- **预算与断点续跑**：`--budget <USD>` 设定 DeepSeek 花费上限，跨轮次累计写入同一 SQLite 账本，达预算优雅收尾；中断后**同命令重跑即断点续跑**（frontier / 队列 / 花费账本都在同一 db），预算接着累计。
- **常驻并行**：并行模式下 crawl 单次常驻，BGE-M3 / 分类器只加载一次（免分段重载开销）；frontier 暂空时等下游回灌，全链无活或预算耗尽才收工。
- 单独跑某一线：`npm run focus-crawl` / `npm run extract` / `npm run search-expand` / `npm run score-candidates`（均支持 `--watch` 常驻）。

**主题 profile（`--topic`）**：「爬什么主题」的业务数据（主题词、枢纽域、URL 正负词、role 基分、双黑名单）已从 config 拆到 `src/core/topic-profile.ts`，按 run 加载，换主题不改代码：

```bash
npm run pipeline -- --seeds data/seed.txt --db data/run.db --topic topics/my-topic.json
```

profile JSON 支持部分覆盖（未声明字段沿用内置 SDR 默认值），模板见 `topics/sdr.example.json`；`focus-crawl` / `score-candidates` / `pipeline` 均接受 `--topic`。

调优参数集中在 `src/config.ts`（只留权重公式/并发等基础设施参数）：

```ts
CONCURRENCY: 120,        // 静态抓取并发（网络等待为主，上限看代理出口带宽）
RENDER_CONCURRENCY: 20,  // Playwright 渲染并发
LLM_CONCURRENCY: 400,    // DeepSeek 抽取并发（429 自动退避）
PIPELINE: { PARALLEL, CRAWL_PAGES_PER_ROUND, EXTRACT_BATCH, SEARCH_BATCH, ... },
FRONTIER: {
  PER_DOMAIN_CONCURRENCY: 2,     // 同域在飞请求上限（礼貌抓取，防 429/封禁）
  DEQUEUE_DOMAIN_SPREAD: true,   // 出队域名分散：同批先取不同域，避免并发堆在同域闸门前排队
  ...                            // 融合打分权重、深度/饱和惩罚、相关度门槛等（主题词/枢纽域等在 topic profile）
},
```

**Serper 多密钥**：`SERPER_API_KEY` 支持逗号分隔多个密钥，随机轮询（总并发 = 单 key 并发 × key 数），某 key 额度用尽自动摘除、剩余 key 继续。关键词按 `keyword_norm` 去重，搜过标 done 不再重复搜。

## 代码结构

```text
src/
  core/             纯领域模块（taxonomy / models / normalize / topic-profile / label-contract 等，无 IO 依赖）
  scripts/          一次性运维脚本（mig-check / gen-seeds / backfill-domains / db-rebuild-derived 等，tsx 直跑）
  interfaces/http/  HTTP 层：router.ts 路由表分发 + background-job.ts 通用后台任务 + routes/ 按域分组的路由模块
  llm/              LLM 基础设施：provider.ts 注册表（PROVIDERS 单表声明分桶/并发/共识/chat 工厂）+ transport / usage / budget
  storage/          SQLite 生命周期（database.ts 开库/迁移/只读，全库统一 SqliteDatabase 类型）
  commands/cli.ts   统一 CLI 入口：搜索/抓取子命令 + 透传子命令（pipeline/classify/dataset 等，各入口也可 tsx 直跑）
topics/             主题 profile JSON（--topic 加载，见 sdr.example.json）
```

各入口文件均导出 `main(argv)`，既可被主 CLI 透传调用，也可 `tsx src/<entry>.ts` 独立直跑。

## Docker 内验证

```bash
npm test
npm run build
python3 -m unittest training.test_labels training.test_training
nvidia-smi
python3 -c "import torch; print(torch.cuda.is_available(), torch.version.cuda)"
```

不要在宿主环境直接运行 Node/Python 构建、测试、抓取或训练。
# 数据库生命周期

写入型 CLI 会在启动时完成 migration、参考数据 seed 和派生数据重建；报表、对比和数据集查询使用只读连接，不会创建或修改数据库。旧 SQLite 库会通过 `schema_migrations` 中的前向 migration 保留业务数据并补齐结构。

需要手动重建派生列或关系边时运行：

```text
npm run db:rebuild-derived -- --db <path>
```

生产切换前先执行 SQLite online backup；若新版本迁移失败，保留原库备份并回滚程序版本，不对线上库执行 down migration。

## 增量发布与 Web 运行方式

来源流水线数据库与 Web 主数据库通过 `Publisher` 增量发布，不再由 Web 进程创建或重建主库检索索引。发布账本、备份、Bootstrap、回滚和故障排查步骤见 [`docs/operations/incremental-publication-runbook.md`](docs/operations/incremental-publication-runbook.md)。

Web 使用主库只读连接；聊天/LLM 费用账本使用独立的 `--runtime-db`（默认 `<主库>.web-runtime.db`）。发布器负责主库写入和 FTS/向量索引维护，Web 进程不应再执行写入型 reindex。
