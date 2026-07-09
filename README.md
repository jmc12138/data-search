# data-search — 无线电/声波 关键词扩展 + 网页爬取系统

TypeScript / Node ESM。两个命令，职责分明：
- `expand`：需求提示词 txt → Claude Code agent + DeepSeek v4-pro 自主扩展成关键词（多步推理 + WebSearch 验证）
- `search`：关键词 txt → Serper 检索 → 静态抓 raw → JS 渲染全部 → 网址/HTML/正文/截图落盘

工作流：`expand prompt.txt` → `prompt.expanded.txt` → `search prompt.expanded.txt`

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
└── 数据存 SQLite（pages/links/domain_stats + 审计表）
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

覆盖：`normalize`（URL/实体归一）、`serper`（结果解析）、`agent-expand`、`extract`（title/外链/正文提取）、`sqlite-store`（内存库测 `statusOf`/`hasFreshPage`/`upsertPage`/`pageStats`）。

## 架构（src/）

- `config.ts`（`.env` 凭证 + `config` 常量）/ `llm.ts`（DeepSeek 双模型 + p-limit 并发 + JSON 修复 + token 计数）/ `normalize.ts`（URL/实体归一 + 端点校验）/ `models.ts`
- `retriever/serper-search.ts` — Google 搜索结果 API（organic + 知识图谱 + peopleAlsoAsk，按 `SERPER_PAGES` 翻页）
- `search-agent.ts` — `retrieveAndRank`（Serper 并发检索 + 黑名单过滤 + URL 去重）
- `agent-expand.ts` — agentic 扩展（Claude Code agent SDK + DeepSeek v4-pro，多步推理 + WebSearch，结构化输出）
- `fetcher/` — `http.ts`（静态 fetch + 重试）+ `extract.ts`（readability/cheerio 正文+外链）+ `pdf.ts`（unpdf）+ `render.ts`（Playwright 渲染 + 截图）
- `storage/` — `sqlite-store.ts`（pages/links/domain_stats/审计表）+ `files.ts`（raw/text/shots 落盘，按 url_hash 去重）
- `audit.ts`（详尽日志，每 run 写 `data/logs/<run>/`）/ `cli.ts`（commander）

## 注意

- `search` 步骤2 渲染会重新联网访问 url（Playwright goto），不是处理本地 raw 文件——JS 动态内容靠 JS 执行+联网拿到。
- 渲染只对 ok 页（静态抓成功的）；skip 的（连不上）render 也连不上，不浪费时间。
- 没配代理时，境外站大量 `fetch failed`（预期）。配 `HTTPS_PROXY` 可大幅提高成功率。
- `data/` 与 `data/logs/` 已在 `.gitignore`。
