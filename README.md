# data-search — 无线电/声波 关键词扩展 + 网页爬取系统

TypeScript / Node ESM。两个命令，职责分明：
- `expand`：需求提示词 txt → Claude Code agent + DeepSeek v4-pro 自主扩展成关键词（多步推理 + WebSearch 验证，~$0.4/次）
- `search`：关键词 txt → Serper 检索 + 静态 fetch/Playwright 渲染 → 网址/HTML/正文/截图落盘

工作流：`expand prompt.txt` → 产出 `prompt.expanded.txt` → `search prompt.expanded.txt`

## 配置

1. `cp .env.example .env` 并填入：
   - `DEEPSEEK_API_KEY`、`SERPER_API_KEY`
   - `HTTPS_PROXY`（国内访问 Serper/境外站需要）
2. `npm install`
3. 装 Playwright 浏览器（`search` 渲染用）：`npx playwright install chromium`
   **国内** `cdn.playwright.dev` 不通，走镜像：
   `PLAYWRIGHT_DOWNLOAD_HOST=https://cdn.npmmirror.com/binaries/playwright npx playwright install chromium`
4. （可选，`expand --agentic` 用）装 Claude Code agent：
   - 全局 CLI：`npm install -g @anthropic-ai/claude-code`（要求 Node 18+，Windows 需 Git for Windows）
   - 项目 SDK：`npm install @anthropic-ai/claude-agent-sdk --legacy-peer-deps`
   - 复用 `.env` 的 `DEEPSEEK_API_KEY`，走 DeepSeek `/anthropic` 端点，**无需额外配置**
5. `npm run probe` — 验证 DeepSeek 双模型 / Serper / 代理（三绿灯）

## 常用命令

```bash
# 关键词扩展（Claude Code agent + DeepSeek v4-pro，多步推理 + WebSearch 验证）
npm run dev -- expand prompt.txt                        # 整段需求提示词 → 关键词
npm run dev -- expand prompt.txt --no-web-search        # 禁用 WebSearch 省费用
npm run dev -- expand prompt.txt --max-turns 6          # 限制 agent 轮数

# 搜索抓取（用 expand 产出的关键词 txt，不 expand）
npm run dev -- search prompt.expanded.txt                       # 关键词 → 检索 → 抓取 → 落盘
npm run dev -- search prompt.expanded.txt --max-pages 8         # 限制抓取页数
npm run dev -- search prompt.expanded.txt --shots none          # 不截图(更快)
```

## 命令参数详解

### `search <input>`

用关键词 txt 检索 + 抓取 + 落盘。**不做 expand**——关键词由 `expand` 命令生成，职责分明。

典型工作流：`expand prompt.txt` → 产出 `prompt.expanded.txt` → `search prompt.expanded.txt`。

| 参数 | 默认值 | 说明 |
|---|---|---|
| `<input>` | — | **必填**。关键词 txt（每行一个关键词，`#` 注释，空行忽略）。通常接 `expand` 的产出 |
| `--max-pages` | `.env` MAX_PAGES（60） | 最多抓取页数。从搜索结果去重 URL 里取前 N 个。小规模测试建议 3-8 |
| `--shots` | `fallback` | 截图模式，见下方「截图模式」一节 |
| `--dir` | `data/search/<ts>__<slug>` | 爬取产物目录。默认按时间戳 + 文件名自动生成 |

产物：
```
data/search/<ts>__<slug>/
├── urls.txt        ← 搜索到的网址列表
├── raw/            ← HTML（静态页=原始，JS页=渲染后）
├── text/           ← 正文
├── shots/          ← 截图（仅 JS 页，fallback 模式）
├── fetched.txt     ← 抓取结果明细
└── skipped.txt     ← 失败项 + 原因
```

### `expand <input>`

关键词扩展：输入整段需求提示词 txt，调 **Claude Code agent + DeepSeek v4-pro** 自主扩展——多步推理，可用 WebSearch 验证关键词有效性（实测：20 条关键词 / 4 轮 / 90s / ~$0.4）。

| 参数 | 默认值 | 说明 |
|---|---|---|
| `<input>` | — | 需求提示词 txt（整段自然语言描述，不是每行一个种子） |
| `-o, --output` | `<input>.expanded.txt` | 输出关键词文件路径 |
| `--max-turns <n>` | 不限 | agent 最大轮数（不指定则不限，agent 自由跑到完成） |
| `--no-web-search` | off | 禁用 WebSearch（省费用，agent 纯推理扩展） |

## `search` 截图模式（`--shots`）

| 模式 | 静态页（正文 ≥ 200 字） | JS 渲染页（正文 < 200 字） | 截图 PNG |
|---|---|---|---|
| **`fallback`**（默认） | 静态 fetch → 原始 HTML + 正文（快，<1s/页） | Playwright 渲染 → **渲染后 HTML** + 正文 + 截图 | 仅 JS 页 |
| **`none`** | 同上 | Playwright 渲染 → **渲染后 HTML** + 正文（不截图，省几秒） | 无 |
| **`all`** | Playwright 渲染 → 渲染后 HTML + 正文 + 截图（每页开浏览器，5-15s/页） | 同上 | 每页都有 |

**JS 页的 `raw/*.html` 是渲染后的 DOM（JS 已执行），不是原始源码。** 截图是可选的视觉存档。

## 配置

**`.env` 只放凭证 + 环境**（不提交）：

| 参数 | 说明 |
|---|---|
| `DEEPSEEK_API_KEY` | **必填**。DeepSeek API key |
| `DEEPSEEK_BASE_URL` | DeepSeek API 地址（默认 `https://api.deepseek.com`） |
| `SERPER_API_KEY` | **必填**。Serper (Google 搜索 API) key |
| `HTTPS_PROXY` / `HTTP_PROXY` | 代理（国内访问境外站；留空不走代理。实测本环境 Serper 可直连） |
| `NO_PROXY` | 绕过代理的地址（默认含 `api.deepseek.com`，DeepSeek 直连） |

**其他所有参数（超时/并发/RENDER_*/AGENT_*/种子等）在 [src/config.ts](src/config.ts) 的 `config` / `SEEDS` 常量里**，直接改代码调参，不进 .env。常用：

| 常量 | 默认 | 说明 |
|---|---|---|
| `REQUEST_TIMEOUT` | `10` | fetch 超时（秒）。墙外站快速失败 |
| `HTTP_RETRIES` | `1` | fetch 重试次数（连接超时/5xx）。0=不重试 |
| `RENDER_WAIT_MS` / `RENDER_TIMEOUT_MS` | `3000` | Playwright 渲染后等待 / goto 超时（毫秒） |
| `SERPER_PAGES` | `1` | 每关键词取几页（每页 ~10 条，1 credit） |
| `MAX_PAGES` | `60` | 最多抓取页数上限 |
| `AGENT_MAX_TURNS` / `AGENT_MAX_BUDGET_USD` | `20` / `2` | expand agent 轮数上限 / 成本上限（美元） |
| `PAGE_TTL_HOURS` | `168` | 去重 TTL：已抓页(ok)在此时间内跳过（断点续跑/去重用） |

## 架构（src/）

- `config.ts`（`.env` 凭证 + `config`/`SEEDS` 常量）/ `llm.ts`（双模型 + p-limit 并发 + JSON 修复 + token 计数）/ `normalize.ts`（URL/实体/业务归一）/ `models.ts`
- `retriever/serper-search.ts` — Google 搜索结果 API（organic 自然结果 + 知识图谱权威官网 + peopleAlsoAsk 相关问答，按 `SERPER_PAGES` 翻页，每页 ~10 条）
- `search-agent.ts` — v4-pro 关键词扩展 + `retrieveAndRank`(Serper 检索 + 去重排序) + `expandKeywordsForSeeds`(纯扩展)
- `agent-expand.ts` — agentic 扩展(Claude Code agent SDK + DeepSeek v4-pro, 多步推理 + WebSearch, `expand --agentic` 用)
- `fetcher/` — `http.ts`(静态 fetch) + `extract.ts`(readability/cheerio 正文+外链) + `pdf.ts`(unpdf) + `render.ts`(Playwright 渲染 → 渲染后 HTML + 可选截图)
- `storage/` — SQLite + `files.ts`（落盘：raw HTML / 正文 / 截图，按 url_hash 去重）
- `audit.ts`（详尽日志）/ `cli.ts`（commander）

## 注意

- `search` 用 Playwright(Chromium) 渲染 JS 页，**渲染后 HTML 保留 JS 生成内容**，截图 PNG 为可选视觉存档。
- robots 只作 allow/disallow 优先级（allow 先爬），不强制遵守；**不端口扫描/主动探测**；守 ToS、研究用途。
- `data/` 与 `data/logs/` 已在 `.gitignore`。
