# data-search — 无线电/声波 关键词扩展 + 网页爬取 + 打标 + 微调数据集

TypeScript / Node ESM。一条完整管线，四个阶段，各一个命令：

```
expand → search → classify → dataset
 关键词    爬取入库    打 5 维标签   构建微调数据集
```

| 阶段 | 命令 | 输入 → 输出 |
|---|---|---|
| `expand` | `npm run dev -- expand prompt.txt` | 需求提示词 → 关键词 txt（Claude Code agent + DeepSeek v4-pro 多步推理 + WebSearch） |
| `search` | `npm run dev -- search kw.txt` | 关键词 → Serper 检索 → 静态抓 raw → JS 渲染 → 网址/HTML/正文/截图 + SQLite（pages/links） |
| `classify` | `npm run classify` | 有正文的 pages → page_labels 5 维标签（keep/qwl_layers/role/seed_value/signal_domains） |
| `dataset` | `npm run dataset` | pages + page_labels → `data/dataset/{train,val,all}.jsonl` + `label2id.json`（bge-m3 微调） |

工作流：`expand prompt.txt` → `prompt.expanded.txt` → `search prompt.expanded.txt` → `npm run classify` → `npm run dataset`

## 配置

1. `cp .env.example .env` 填凭证：`DEEPSEEK_API_KEY`、`SERPER_API_KEY`（+ `HTTPS_PROXY` 如需代理）
2. `npm install`（仓库带 `.npmrc` 已开 `legacy-peer-deps`，无需再手动加 flag；claude-agent-sdk 的 peer 要 zod@^4 而本项目用 zod@^3，故必须 legacy）
3. 装 Playwright 浏览器（`search` 渲染用）：`npx playwright install chromium`
   **国内** `cdn.playwright.dev` 不通，走镜像：`PLAYWRIGHT_DOWNLOAD_HOST=https://cdn.npmmirror.com/binaries/playwright npx playwright install chromium`
4. （expand 用）装 Claude Code agent：全局 `npm install -g @anthropic-ai/claude-code`（`@anthropic-ai/claude-agent-sdk` 已在 package.json，第 2 步已装）。复用 `.env` 的 `DEEPSEEK_API_KEY`，走 DeepSeek `/anthropic` 端点，无需额外配置
5. `npm run probe` — 验证 DeepSeek 双模型 / Serper / 代理

## 常用命令

```bash
# 关键词扩展（Claude Code agent + DeepSeek v4-pro，多步推理 + WebSearch）
npm run dev -- expand prompt.txt                        # 整段需求提示词 → 关键词
npm run dev -- expand prompt.txt --no-web-search        # 禁用 WebSearch 省费用

# 搜索爬取（检索 → 静态抓 raw → JS 渲染全部 → 落盘）
npm run dev -- search prompt.expanded.txt               # 默认：抓 raw + 渲染全部 ok 页(正文+截图)
npm run dev -- search prompt.expanded.txt --no-render   # 只抓 raw，不渲染（快）
npm run dev -- search prompt.expanded.txt --max-pages 50  # 限制抓取/渲染页数
npm run dev -- search prompt.expanded.txt --resume <dir>  # 断点续跑（从 urls.txt 继续 + 跳过已抓）

# 打标签（pages → page_labels 5 维分类，DeepSeek v4-pro）
npm run classify                                        # 分类全部有正文、未打标的页
npm run classify -- --redo --concurrency 8             # 重标全部（覆盖已有标签）
npm run classify -- --limit 100 --dry-run              # 只跑 100 页、不写库（看 LLM 输出）
npm run classify -- --rollup-only                       # 只做域级汇总，不逐页分类

# 构建微调数据集（pages + page_labels → bge-m3 分块正文 + 5 维标签）
npm run dataset                                         # 默认 budget=8000 / val-ratio=10 / seed=42（bge-m3 真 token 分块）
npm run dataset -- --val-ratio 15 --budget 6000        # 调验证集比例与每块 token 预算
npm run dataset -- --no-tokenizer                       # 字符降级分块（不联网/不装 tokenizer）
```

## 命令详解

### `search <input>`

关键词 txt → 检索 → 静态抓 raw → JS 渲染 → 落盘。两步：

```
[1/2] 静态抓取 N 个网址(并发 CONCURRENCY)…   ← fetchPage 拿 raw HTML + 静态正文 + 外链，快
[2/2] JS 渲染 M 个 ok 页(并发 RENDER_CONCURRENCY)…  ← Playwright 重新访问 url，渲染后正文覆盖 + 截图
```

| 参数 | 默认 | 说明 |
|---|---|---|
| `<input>` | — | **必填**。关键词 txt（每行一个，`#` 注释） |
| `--no-render` | off | 只静态抓 raw，跳过 JS 渲染（快，但 JS 页正文少） |
| `--max-pages <n>` | 全部 | 最多抓取/渲染页数 |
| `--dir <path>` | `data/search/<ts>__<slug>` | 产物目录 |
| `--resume <dir>` | — | 续跑：从已有产物目录的 urls.txt 继续，跳过 DB 已抓(ok 且 TTL 内)的 |

产物：
```
data/search/<ts>__<slug>/
├── urls.txt     ← 搜索到的网址（rank\turl\ttitle，黑名单过滤+去重）
├── raw/         ← 静态抓的原始 HTML
├── text/        ← 正文（渲染后覆盖静态；--no-render 则是静态正文）
├── shots/       ← JS 渲染截图 PNG（--no-render 无）
└── 数据存 SQLite（pages/links，正文/标题/外链/raw_html_path）
```

**去重/续跑**：DB 记录每个 url 的 status+fetched_at。重跑时 `status=ok` 且 `PAGE_TTL_HOURS(168h)` 内的跳过静态抓；渲染对所有 ok 页跑。中断后 `--resume <dir>` 续上。

### `expand <input>`

需求提示词 txt → Claude Code agent + DeepSeek v4-pro 自主扩展关键词（多步推理 + WebSearch 验证，结构化输出强制 JSON）。

| 参数 | 默认 | 说明 |
|---|---|---|
| `<input>` | — | 需求提示词 txt（整段自然语言描述） |
| `-o, --output` | `<input>.expanded.txt` | 输出关键词文件路径 |
| `--max-turns <n>` | `AGENT_MAX_TURNS`(20) | agent 最大轮数 |
| `--no-web-search` | off | 禁用 WebSearch（省费用，纯推理扩展） |

### `classify`

对有正文的 `pages` 逐页打 5 维标签，写 `page_labels` 表。模型 DeepSeek v4-pro（强），空正文页确定性判 `borderline` 不送 LLM。

5 个维度（详见 [docs/](docs/) 与 [src/classify.ts](src/classify.ts) 的 SYSTEM_PROMPT）：
- `keep`（single）：`keep` / `drop_lowinfo` / `drop_offtopic` / `borderline`
- `qwl_layers`（multi）：`器` / `网` / `链` / `云`
- `role`（single, 可空）：vendor / distributor / network_platform / software_project / community_forum / academic / blog_tutorial / org_gov_standard / directory_list
- `seed_value`（single）：hub / entity / mention / dead_end
- `signal_domains`（multi）：SDR-HF/VHF无线电 / 航海AIS / 航空ADS-B / 卫星地面站 / 安防监控视频 / 声波/声学 / APRS/其他业余数据 / 雷电/气象 / 其他

| 参数 | 默认 | 说明 |
|---|---|---|
| `--limit <n>` | 全部 | 只处理 n 页 |
| `--concurrency <n>` | `8` | LLM 并发（pro 慢，比 search 低） |
| `--redo` | off | 重标：覆盖已有 page_labels |
| `--dry-run` | off | 不写库，只打印 LLM 输出 |
| `--random` | off | 随机顺序处理（而非按 url_hash） |
| `--rollup-only` | off | 跳过逐页分类，只做域级（domain_labels）汇总 |
| `--db <path>` | `data/search.db` | 数据库路径 |

### `dataset`

从 `pages`（正文）+ `page_labels`（5 维标签）构建微调数据集：**输入整页正文（分块）→ 输出 5 维分类**，目标模型 **bge-m3**（XLM-RoBERTa，8192 token 编码器 + 分类头）。

**分块（解决 >8k 长页）**：大模型按整页「整体感觉」打标，但 bge-m3 单次只吃 8192 token。做法——整页正文按句界切成 unit，用 bge-m3 tokenizer batch 编码各 unit 取长度，按 token 预算（8000/块）贪心打包成 `chunks[]`：
- **短页**（≤ 预算）：`chunks=[全文]`，单次前向，与单块模型等价（1510/1587 页）。
- **长页**（多块）：训练侧逐块 bge-m3 编码后 mean-pool（或 attention）得文档向量 → 5 个分类头；`chunks.join("")===text`，**信息零损失**，复刻老师的整体感（仅 77/1587 页溢出）。

产物（默认 `data/dataset/`）：
```
data/dataset/
├── all.jsonl / train.jsonl / val.jsonl   ← 每行 {id,text,title,domain,keep,qwl_layers,role,seed_value,signal_domains,token_len,char_len,overflow,chunks,n_chunks}
├── label2id.json                          ← 类目表（id = classes 下标）+ 输入/分块/编码说明
├── stats.json                             ← 计数/n_chunks 分布/overflow/字符与 token 长度分桶/各维分布
└── README.md                              ← 数据集自述
```

编码约定（训练脚本据此把标签转 id，本模块只交付干净标签 + chunks）：
- 输入：`chunks: string[]`，逐块 `bge_m3.encode(c)` → mean-pool → 文档向量
- single：`y = classes.indexOf(value)`；`role` 为 null 时训练 mask 该样本的 role 头
- multi：`y = classes.map(c => value.includes(c) ? 1 : 0)`（multi-hot）

> **性能**：实测 transformers.js 对长串 `encode` 超线性（30k 字符要 15s），故全程只在 unit 空间操作（batch 编 5000 unit 仅 170ms），永不 encode 长全文/长块。1587 页约 1m40s。
> **国内**：bge-m3 tokenizer 走 `hf-mirror.com`（`env.remoteHost`，首次联网下 `tokenizer.json` 后本地缓存）；无网/加载失败自动降级字符预算分块（`--no-tokenizer` 强制）。

| 参数 | 默认 | 说明 |
|---|---|---|
| `--budget <n>` | `8000` | 每块 token 预算（按 unit token 之和打包；留余量到 8192） |
| `--val-ratio <p>` | `10` | 验证集占比（百分比，按 `keep` 分层抽样，小组保护至少留 1 条给 train） |
| `--seed <n>` | `42` | 划分种子（mulberry32 + Fisher-Yates，结果可复现） |
| `--no-tokenizer` | off | 强制字符降级分块（不联网、不装 tokenizer） |
| `--out <dir>` | `data/dataset` | 输出目录 |
| `--limit <n>` | 全部 | 只取前 n 条（调试） |
| `--db <path>` | `data/search.db` | 数据库路径 |

## 配置参数

**`.env`（只凭证 + 环境）**：`DEEPSEEK_API_KEY`、`DEEPSEEK_BASE_URL`、`SERPER_API_KEY`、`HTTPS_PROXY`/`HTTP_PROXY`/`NO_PROXY`。

**其他参数在 [src/config.ts](src/config.ts) 的 `config` 常量**（改代码调参）：

| 常量 | 默认 | 说明 |
|---|---|---|
| `SERPER_CONCURRENCY` | `5` | Serper 检索并发（Serper 限 5 req/s，太高 429） |
| `CONCURRENCY` | `60` | 静态抓取并发（fetchPage，HTTP 轻，可高） |
| `RENDER_CONCURRENCY` | `10` | JS 渲染并发（Playwright，每页 ~50-100MB，太高 OOM） |
| `REQUEST_TIMEOUT` | `8` | fetch 超时（秒）。连不上的页快速失败 |
| `HTTP_RETRIES` | `1` | fetch 重试次数（连接超时/5xx）。0=不重试 |
| `RENDER_WAIT_MS` | `3000` | Playwright 渲染后等待（ms），给 JS 动态列表加载 |
| `RENDER_TIMEOUT_MS` | `3000` | Playwright goto 超时（ms） |
| `SERPER_PAGES` | `1` | 每关键词取几页（每页 ~10 条，1 credit） |
| `PAGE_TTL_HOURS` | `168` | 去重 TTL：已抓页(ok)在此时间内跳过 |
| `AGENT_MAX_TURNS` | `20` | expand agent 最大轮数 |
| `AGENT_MAX_BUDGET_USD` | `20` | expand agent 成本上限（美元），超过自动停 |
| `BLACKLIST_DOMAINS` | youtube 等 13 个 | 抓取过滤的域名（社交/视频/电商） |

## 测试

`vitest`（单元测试，无外部网络/API 依赖）：

```bash
npm test          # 跑全部（= vitest run）
npx vitest        # watch 模式
```

覆盖：`normalize`（URL/实体归一）、`serper`（结果解析）、`agent-expand`、`extract`（title/外链/正文提取）、`sqlite-store`（`statusOf`/`hasFreshPage`/`upsertPage`/`pageStats` + schema 单一来源）、`build-dataset`（句界切分/贪心打包/字符降级分块/类目表/mulberry32 确定性/分层划分，`join` 还原不变式）、`args`（参数校验）。

## 架构（src/）

- `config.ts`（`.env` 凭证 + `config` 常量）/ `llm.ts`（DeepSeek 双模型 + p-limit 并发 + JSON 修复 + token 计数）/ `normalize.ts`（URL/实体归一 + 端点校验）/ `models.ts`
- `retriever/serper-search.ts` — Google 搜索结果 API（organic + 知识图谱 + peopleAlsoAsk，按 `SERPER_PAGES` 翻页）
- `search-agent.ts` — `retrieveAndRank`（Serper 并发检索 + 黑名单过滤 + URL 去重）
- `agent-expand.ts` — agentic 扩展（Claude Code agent SDK + DeepSeek v4-pro，多步推理 + WebSearch，结构化输出）
- `fetcher/` — `http.ts`（静态 fetch + 重试）+ `extract.ts`（readability/cheerio 正文+外链）+ `pdf.ts`（unpdf）+ `render.ts`（Playwright 渲染 + 截图）
- `storage/` — `schema.ts`（[schema.sql](src/storage/schema.sql) 单一 DDL 来源，`applySchema()` 建全部表）+ `sqlite-store.ts`（pages/links/page_labels/domain_labels）+ `files.ts`（raw/text/shots 落盘，按 url_hash 去重）
- `args.ts`（`--limit`/`--concurrency` 等参数校验，`ArgError`）/ `classify.ts`（pages → 5 维 page_labels，pro 模型 + 空正文确定性 borderline）/ `build-dataset.ts`（pages+page_labels → bge-m3 微调数据集：句界分块/类目表/分层划分，unit 空间 batch 编码提速）
- `audit.ts`（详尽日志，每 run 写 `data/logs/<run>/` 的 manifest + timeline + JSONL）/ `cli.ts`（commander）

## 注意

- `search` 步骤2 渲染会重新联网访问 url（Playwright goto），不是处理本地 raw 文件——JS 动态内容靠 JS 执行+联网拿到。
- 渲染只对 ok 页（静态抓成功的）；skip 的（连不上）render 也连不上，不浪费时间。
- 没配代理时，境外站大量 `fetch failed`（预期）。配 `HTTPS_PROXY` 可大幅提高成功率。
- `data/` 与 `data/logs/` 已在 `.gitignore`。
