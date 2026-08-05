# data-search 项目结构、运行路径与数据地图

> **2026-08-04 架构更新：** 本文其余内容保留为 2026-08-03 的历史快照。当前生产数据架构已改为单库直写：`/shared-data/budget20.db` 是唯一业务数据库，后续 Pipeline 必须显式使用 `--db /shared-data/budget20.db`；Web 只读该主库并把运行态写入 `/shared-data/budget20.db.web-runtime.db`。常驻 Publisher 已退役，`/shared-data/run-underwater3/pipeline.db` 只作历史审计和一次性修复，不再接收新任务。旧路径 `/data/huanghao/datasearch/data-search` 不存在，远端工作目录仍为 `/archive/datasearch2/datasearch`。完整操作约束见 `docs/operations/incremental-publication-runbook.md`。

> 快照时间：2026-08-03 09:16 CST
>
> 远端工作目录：`/archive/datasearch2/datasearch`
>
> 当前分支：`restore/original-20260722`
>
> 当前已提交版本：`c4406b8`
>
> 本文描述的是**当前真实代码、运行进程和数据**，不是未来目标架构。

## 1. 先说结论

1. 当前唯一的 Node 运行时代码是 `src/`，仓库中没有 `next/`。不要再按旧的 A/B 双实现思路寻找代码。
2. 服务器当前实际运行的项目进程只有看板/问答服务：
   `node --import tsx src/server.ts --db /shared-data/budget20.db --host 0.0.0.0 --port 8888`。
3. 线上服务实际使用容器内 `/app` 的 TypeScript 源码；宿主机
   `/archive/datasearch2/datasearch` 以读写方式直接挂载到 `/app`。它**不使用**仓库里的 `dist/`。
4. 线上服务使用的主数据是 `/shared-data/budget20.db`，对应宿主机
   `/archive/datasearch2/data/budget20.db`。快照时数据库约 `6.4G`，另有约 `15.7M` WAL。
5. 当前没有 pipeline、爬虫、抽取或训练任务在运行。最新的独立运行库是
   `/archive/datasearch2/data/run-underwater3/pipeline.db`；其进程已经消失，但运行台账仍为 `running`，属于异常中断而非正常完成。
6. `datasearch-dev` 从 2026-07-30 15:35 CST 起运行，健康且零重启。源码虽然直接挂载，Node/tsx 已加载模块仍不会自动热更新；磁盘代码变更后需要受控重启才会进入当前服务进程。
7. `dist/` 是被 `.gitignore` 忽略的构建产物，可能落后于 `src/`；只有先执行 `npm run build` 后，`npm start` 才可信。
8. 活动数据库中的 `crawl_jobs` 是历史残留表，当前源码没有任何引用，不能把它当成现行功能。

## 2. 路径不要混淆

| 路径 | 作用 | 是否直接运行 |
|---|---|---|
| `/archive/datasearch2/datasearch` | 唯一活跃的远端 Git 工作目录 | 是，以读写方式挂载为容器内 `/app` |
| `/app` | `datasearch-dev` 容器内工作目录 | 是，当前 `src/server.ts` 从这里加载 |
| `/archive/datasearch2/data` | 宿主机共享数据目录 | 是，挂载为容器内 `/shared-data` |
| `/shared-data/budget20.db` | 当前线上看板、搜索、问答使用的 SQLite | 是 |
| `/data/huanghao/datasearch` | 旧工作区父目录；当前只有 `data` 兼容链接和 `.data-search.retired-20260724` | 否，不要在这里寻找活跃仓库 |
| `/data/huanghao/zdl/data-search` | 另一份 `zdl` 分支仓库 | 否，不是当前容器代码源 |
| `C:\code\data-search` | 本地需求、设计文档、传输和临时整理目录 | 否，不应把本地运行结果当成远端验证结果 |
| `data/` | 源码中的默认相对数据目录，已被 Git 忽略 | 当前服务没有使用；命令不传 `--db` 时才会用 |

当前容器挂载关系：

```text
/archive/datasearch2/datasearch
  -> /app                             (读写源码)

/archive/datasearch2/data
  -> /shared-data                     (共享运行数据)

Docker volume
  -> /app/node_modules                (Node 依赖)
```

修改远端工作目录会立即改变容器可见的磁盘源码，但不会热替换 Node 已加载的模块。经过备份、验证和受控重启后，进程才会使用新代码。

## 3. 此刻真正运行的组件

### 3.1 看板、搜索和问答服务

| 项目 | 当前值 |
|---|---|
| 进程 | `node --import tsx src/server.ts` |
| 启动时间 | 2026-07-30 15:35 CST |
| 容器 | `datasearch-dev`，Node 22 |
| 源码目录 | `/app`（宿主机 `/archive/datasearch2/datasearch` 直接挂载） |
| 数据库 | `/shared-data/budget20.db` |
| 监听 | `0.0.0.0:8888` |
| 健康检查 | Docker 状态 `healthy`；`/` 与 `/api/snapshot?recent=1` 返回 HTTP 200 |

当前磁盘源码的调用链是：

```text
src/server.ts                          薄启动入口
  -> src/interfaces/http/server.ts     HTTP 路由和服务装配
     -> src/dashboard/*                看板统计、分页和 HTML
     -> src/search/*                   FTS、向量、混合检索、问答
     -> src/github/enrich.ts           软件/GitHub 富集
     -> src/protocol/summary.ts        协议摘要
     -> src/aggregator/summary.ts      聚合站摘要
     -> src/domain-summaries.ts        实体×领域摘要
     -> src/storage/*                  SQLite 生命周期、索引状态和查询
     -> src/llm/*、src/llm.ts          LLM 调用、并发、usage 和预算记录
```

主要 HTTP 能力：

- `/`：内嵌看板页面。
- `/api/snapshot`、`/api/*/page`、`/api/timeseries`：读取 SQLite 统计和分页数据。
- `/api/search`、`/api/search/stream`、`/api/search/export`：关键词、向量、混合和 agentic 检索。
- `/v1/models`、`/v1/chat/completions`：供 Open WebUI 等客户端调用的 OpenAI 兼容问答接口。
- `/api/search/reindex`：重建 FTS/向量索引。
- `/api/github/enrich`、`/api/protocol/summarize`、`/api/aggregator/enrich`：触发写库富集任务。

这里不是纯只读服务。普通看板和搜索以读取为主，但启动、索引重建和富集端点会写 SQLite。

### 3.2 本地 Qwen 分类服务

| 项目 | 当前值 |
|---|---|
| 容器 | `triton-qwen4b-triton-1` |
| 状态 | running |
| 模型数据 | 宿主机 `/data/datasearch-models` 挂载到容器同路径 |
| HTTP | 宿主机 `127.0.0.1:8003` |
| gRPC | 宿主机 `127.0.0.1:8004` |
| 健康检查 | Triton 和 `qwen4b_classifier` model 均返回 HTTP 200 |

它由 `src/classification/qwen-classifier.ts` 在选择 `--model qwen4b` 或 pipeline 默认 provider 为 `qwen4b` 时调用。当前没有 Node 分类任务运行，所以它是健康待用状态。

源码中 `QWEN_CLASSIFIER_URL` 的默认值仍是简易 Python 服务的 `http://127.0.0.1:8000/classify`。实际使用 Triton 时必须由运行环境把 URL 指向正确的 KServe v2 地址；本文不读取 `.env`，因此不记录实际环境值。

### 3.3 当前没有运行的组件

以下代码有用，但目前没有对应进程：

- 四阶段 pipeline；
- `focus-crawl` 聚焦爬虫；
- `extract` 实体/资产抽取；
- `search-expand` 外部检索扩展；
- `score-candidates` 候选评分；
- GLM/DeepSeek/Qwen 批量分类；
- 数据集构建；
- Python 训练、评估和预测；
- 两个水声 watchdog 脚本。

## 4. 三条主要业务路径

### 4.1 路径一：聚焦采集闭环（主生产数据路径）

入口：`npm run pipeline`，代码入口为 `src/pipeline.ts`。

```text
种子 URL 文件
  -> focus-crawl
     -> frontier 出队
     -> HTTP/Playwright 抓取
     -> 页面分类
     -> 出链打分并回灌 frontier
  -> extract
     -> LLM 抽取实体、软件、协议、硬件、资产实例、聚合站
     -> 生成新检索关键词和直接候选 URL
  -> search-expand
     -> Serper 或 Tavily 搜索
     -> 结果进入 url_candidates
  -> score-candidates
     -> 候选评分
     -> 达阈值后进入 crawl_frontier
  -> 回到 focus-crawl，直到队列排空或预算耗尽
```

核心代码：

| 目录/文件 | 职责 |
|---|---|
| `src/pipeline.ts` | 参数解析、串行/并行模式、运行结束条件 |
| `src/pipeline/runtime.ts` | 一次 pipeline 的 DB、只读 stats DB、`BudgetLedger` 和关闭顺序 |
| `src/pipeline/stages.ts` | 把四条业务线注册成 stage |
| `src/pipeline/stage.ts` | stage contract 和有序 registry |
| `src/pipeline/dispatch.ts` | 串行轮转和并行启动，不包含具体业务分支 |
| `src/pipeline/queue-stats.ts` | 只读检查 frontier、抽取、关键词和候选队列 |
| `src/crawl-focused.ts` | 聚焦抓取主循环 |
| `src/extract.ts` | 页面抽取和反馈 |
| `src/search-expand.ts` | 关键词检索和候选入库 |
| `src/score-candidates.ts` | 候选评分及 frontier 入队 |

主要数据：

```text
输入文件：种子 URL，例如 data/urls.txt、data/seed-*.txt
SQLite：pages、links、crawl_frontier、page_labels、page_extractions、
        entities、asset_instances、aggregators、search_keywords、
        url_candidates、pipeline_runs、llm_spend 等
文件产物：<out>/raw/*.html、<out>/text/*.txt、<out>/shots/*.jpg
```

### 4.2 路径二：直接检索/URL 抓取（较简单的独立采集路径）

入口：`npm run dev -- ...` 或 `npm run crawl`。

当前源码调用链：

```text
src/cli.ts                         薄入口
  -> src/commands/cli.ts           Commander 命令和现有业务实现
     -> search-agent.ts            关键词检索、结果排序
     -> fetcher/*                  静态抓取、PDF、代理、渲染
     -> storage/sqlite-store.ts    pages/links 写入
     -> storage/files.ts           raw/text/screenshot 落盘
     -> audit.ts                   manifest/timeline/JSONL 审计
```

三个命令：

| 命令 | 用途 | 输入 | 输出/数据 |
|---|---|---|---|
| `search <input>` | 关键词文件 → 搜索 → 抓取 → 渲染 | 每行一个关键词 | `pages`、`links`、run 目录及审计日志 |
| `crawl-urls [input]` | 直接抓 URL，跳过搜索 provider | 默认 `data/urls.txt` | 同上 |
| `expand <input>` | 需求提示词 → agentic 关键词扩展 | 文本提示词 | `*.expanded.txt`、`llm_spend` |

这条路径仍然有用，适合手工输入、快速小批抓取和调试；它不是四阶段闭环 pipeline 的重复入口，但二者共享抓取、SQLite 和部分 LLM 基础设施。

### 4.3 路径三：分类、数据集和训练

```text
pages
  -> npm run classify
     -> GLM / DeepSeek / 本地 qwen4b
     -> page_labels、domain_labels
  -> npm run compare-labels
     -> 双模型一致率和分歧报告
  -> npm run dataset
     -> data/dataset/{all,train,val,...}.jsonl
     -> label2id.json、stats.json
  -> training/train.py
     -> encoder + 5 个分类头的训练产物
  -> training/serve.py 或 Triton
     -> 回到 classify/pipeline 的 qwen4b provider
```

当前五个标签字段是：

```text
is_asset
asset_type
is_discovery
discovery_type
role
```

关键位置：

| 位置 | 职责 |
|---|---|
| `contracts/label-contract.json` | 五字段标签的版本化契约，必须保留 |
| `src/label-contract.ts` | TypeScript 侧加载/暴露契约 |
| `src/classify.ts` | 批量分类入口 |
| `src/classification/*` | prompt、repository、domain rollup、本地 Qwen 客户端 |
| `src/compare-labels.ts` | 双模型比较报告 |
| `src/build-dataset.ts` | 从 `pages + page_labels` 生成训练 JSONL |
| `src/dataset/*` | 查询、分块和按 domain 切分 |
| `training/*.py` | 数据读取、模型、训练、评估、预测和服务 |
| `training/triton/*` | Triton 镜像和部署配置 |

`training/README.md` 仍描述旧的 `keep/qwl_layers/seed_value/signal_domains` 契约，已经落后于当前 Python 代码和 `build-dataset.ts`。Python 实现本身已经使用新五字段；使用训练模块时应以代码、测试和生成的 `label2id.json` 为准，README 需要后续更新。

## 5. `src/` 各目录有什么用

| 位置 | 当前作用 | 使用级别 |
|---|---|---|
| `src/application/` | 统一 command runner、`ApplicationContext`、连接所有权和取消信号 | 核心基础设施 |
| `src/commands/` | CLI 实现；目前只有 `commands/cli.ts` | 有用，当前未提交的目录整理 |
| `src/interfaces/http/` | HTTP server 和响应辅助函数 | 有用，当前未提交的目录整理；重启后使用 |
| `src/pipeline/` | runtime、stage registry、dispatch、queue stats | 主 pipeline 核心 |
| `src/storage/` | SQLite schema、migration、derived rebuild、store、edge/index/reference data | 全项目核心，不能随意删除 |
| `src/fetcher/` | HTTP、PDF、HTML 提取、Playwright 和代理 | 两条抓取路径共用 |
| `src/crawl/` | 分类包装、robots、运行指标 | 聚焦爬虫使用 |
| `src/frontier/` | frontier 持久化、候选评分、BGE 语义相关度 | 聚焦 pipeline 使用 |
| `src/extraction/` | LLM 抽取 schema、prompt、registry、已知实体 seed | 抽取主路径使用 |
| `src/discovery/` | 关键词和候选 URL store、关键词生成 | extract/search-expand 使用 |
| `src/retriever/` | Serper/Tavily provider 抽象和实现 | search-expand 及普通搜索使用 |
| `src/classification/` | 页面标签、领域汇总、本地 Qwen 分类 | classify/focus-crawl 使用 |
| `src/llm/` | budget、并发、JSON、provider、transport、usage | LLM 调用共用基础设施 |
| `src/llm.ts` | 现有业务使用的模型调用 facade | 仍在使用；与 `src/llm/` 同名造成结构歧义但不是废代码 |
| `src/search/` | 搜索索引、agentic 检索、问答、OpenAI 兼容 chat | 当前线上服务使用 |
| `src/dashboard/` | 看板 SQL/read model 和内嵌前端页面 | 当前线上服务使用 |
| `src/github/` | 软件实体的 GitHub 元数据/摘要富集 | HTTP 管理任务和 finalize 使用 |
| `src/protocol/` | 协议摘要 | HTTP 管理任务和 finalize 使用 |
| `src/aggregator/` | 聚合站摘要 | HTTP 管理任务和 finalize 使用 |
| `src/dataset/` | 训练数据查询、分块、切分 | dataset 使用 |
| `src/tools/` | 手工跑批脚本 | 低频维护工具，运行前要核对硬编码路径 |

### 根目录下的 TypeScript 文件为什么很多

当前 `src/*.ts` 同时混合了四类内容：

1. `server.ts`、`cli.ts`、`pipeline.ts` 等可执行入口；
2. `crawl-focused.ts`、`extract.ts` 等可独立运行、也可被 pipeline 调用的 workflow；
3. `llm.ts`、`domains.ts`、`taxonomy.ts` 等共享业务模块；
4. `backfill-domains.ts`、`mig-check.ts` 等一次性或低频维护脚本。

这就是目录看起来杂乱的主要原因，并不代表这些文件都没用。判断是否有用要看：是否被入口导入、是否有 package script、是否被 watchdog/维护流程调用、是否有对应测试。

## 6. 可执行入口地图

### 6.1 `package.json` 公开入口

| npm 命令 | 入口 | 用途 | 当前运行 |
|---|---|---|---|
| `npm run dashboard` | `src/server.ts` | 看板、搜索、问答和富集 API | **是**，但实际手工以 port 8888 启动 |
| `npm run pipeline` | `src/pipeline.ts` | 四阶段闭环采集 | 否 |
| `npm run focus-crawl` | `src/crawl-focused.ts` | 单独运行聚焦爬虫 | 否 |
| `npm run extract` | `src/extract.ts` | 单独抽取待处理页面 | 否 |
| `npm run search-expand` | `src/search-expand.ts` | 单独消费检索关键词 | 否 |
| `npm run score-candidates` | `src/score-candidates.ts` | 单独评分候选并入 frontier | 否 |
| `npm run dev` | `src/cli.ts` | `search/crawl-urls/expand` CLI | 否 |
| `npm run crawl` | `src/cli.ts crawl-urls` | 直接 URL 抓取 | 否 |
| `npm run classify` | `src/classify.ts` | 批量页面分类 | 否 |
| `npm run compare-labels` | `src/compare-labels.ts` | 双模型标签比较 | 否 |
| `npm run dataset` | `src/build-dataset.ts` | 生成训练数据 | 否 |
| `npm run report` | `src/report.ts` | 爬取指标报告 | 否 |
| `npm run probe` | `src/probe.ts` | provider/模型连通性检查 | 否 |
| `npm run db:rebuild-derived` | `src/db-rebuild-derived.ts` | 显式重建派生列和关系边 | 否 |
| `npm run build` | TypeScript compiler | 生成 `dist/` 并复制 schema | 按需 |
| `npm start` | `dist/cli.js` | 运行编译后的 CLI | 当前不应直接依赖陈旧 dist |
| `npm test` | Vitest | Node 测试 | 验证时运行 |

### 6.2 没有 npm script、但仍有用途的入口

| 文件 | 用途 | 判断 |
|---|---|---|
| `src/finalize-tmp.ts` | pipeline 排空后做 GitHub/协议/聚合站富集并重建索引 | watchdog 正在引用，功能有用；文件名和硬编码方式需要整理 |
| `src/run-domain-summaries.ts` | 全库生成实体×领域摘要 | 有用的低频跑批 |
| `src/backfill-domains.ts` | 旧数据领域归属回填 | 数据迁移/维护用 |
| `src/canon-categories.ts` | 规范化存量 category | 数据维护用 |
| `src/gen-seeds.ts` | 从库中生成/扩展种子 | 低频辅助工具 |
| `src/mig-check.ts` | 在副本上检查迁移结果 | 迁移验证用，不应直接对唯一线上库试跑 |
| `src/tools/run_summaries.ts` | GitHub + 协议批量摘要 | 功能可用，但硬编码 `data/budget20.db`，执行前必须核对路径 |
| `watchdog-underwater.sh` | 第一批水声 pipeline 崩溃续跑和 finalize | 运维脚本，当前未运行 |
| `watchdog-underwater2.sh` | 第二批水声 pipeline 崩溃续跑和 finalize | 运维脚本，当前未运行 |

## 7. 当前实际使用的数据

### 7.1 活动 SQLite

```text
容器路径：/shared-data/budget20.db
宿主路径：/archive/datasearch2/data/budget20.db
主文件：约 6.4G
WAL：约 15.7M
SHM：约 32K
```

源码默认值是 `settings.DB_PATH = data/search.db`，但当前服务通过 `--db` 明确覆盖为 `/shared-data/budget20.db`。因此看板上看到的数据不是仓库内 `data/search.db`，也不是 watchdog 脚本中的相对 `data/budget20.db`。

### 7.2 活动库规模快照

以下只读取表名和 `COUNT(*)`，没有读取具体记录内容：

| 数据阶段 | 表 | 行数 | 用途 |
|---|---:|---:|---|
| 页面采集 | `pages` | 188,615 | URL、正文、标题、抓取状态和产物路径 |
| 页面采集 | `links` | 19,471,763 | 页面出链图 |
| 分类 | `page_labels` | 38,107 | 按 provider 保存页面五字段标签 |
| 分类 | `domain_labels` | 3,997 | 按 domain 汇总标签 |
| 调度 | `crawl_frontier` | 201,505 | 聚焦爬虫持久化队列和状态 |
| 抽取 | `page_extractions` | 19,212 | 每页结构化抽取结果及反馈状态 |
| 实体 | `entities` | 6,106 | 软件、协议、硬件等规范实体 |
| 实体 | `entity_aliases` | 8,976 | surface name 到实体的别名映射 |
| 实体 | `page_entities` | 23,190 | 页面与实体多对多关系 |
| 资产 | `asset_instances` | 1,306 | 具体在线实例、位置、版本等 |
| 聚合站 | `aggregators` | 427 | 目录/聚合站信息 |
| 领域 | `domains` | 10 | 领域参考数据 |
| 领域 | `entity_domains` | 6,628 | 实体与领域关系 |
| 分类词表 | `categories` | 43,164 | 按实体类型和领域维护 category |
| 关系图 | `edges` | 9,819 | 统一实体关系边 |
| 批次 | `crawl_batches` | 2 | 数据批次溯源 |
| 发现 | `search_keywords` | 35,233 | 待搜索/已搜索关键词队列 |
| 发现 | `url_candidates` | 100,930 | 搜索或抽取发现的 URL 候选 |
| 运行记录 | `crawl_runs` | 37 | 爬虫运行和指标 |
| 运行记录 | `pipeline_runs` | 13 | pipeline 运行记录 |
| 成本 | `llm_spend` | 36,435 | LLM、搜索和 agent usage/成本账本 |
| 富集 | `github_repos` | 2,248 | 软件实体的 GitHub 信息和摘要 |
| 富集 | `protocol_summaries` | 989 | 协议摘要 |
| 富集 | `aggregator_summaries` | 289 | 聚合站摘要 |
| 富集 | `entity_domain_summaries` | 4,278 | 实体在各领域的摘要 |
| 索引状态 | `index_state` | 2 | 搜索索引 dirty/version 状态 |
| 搜索 | `search_fts` | 10,505 | SQLite FTS 索引文档 |
| 搜索 | `search_vec` | 10,286 | BGE 向量索引文档 |

### 7.3 历史残留数据

活动库中还有 `crawl_jobs` 3 行，但当前 `src/`、测试和 schema 都没有引用 `crawl_jobs`。它是旧实现留下的表：

- 当前程序不依赖它；
- 不应继续向它写新数据；
- 暂时不要直接删除，先备份并确认没有外部脚本依赖；
- 后续可以在明确的数据清理 migration 中处理。

活动库当前已有 `schema_migrations` 表。任何后续 migration 仍应先做 SQLite online backup，并在副本上完成 migration、build、test 和 smoke 验证。

### 7.4 文件数据和外部数据

| 数据 | 来源/位置 | 谁使用 |
|---|---|---|
| URL/seed 文本 | `data/urls.txt`、`data/seed-*.txt` 或命令行指定文件 | CLI、focus-crawl、pipeline |
| raw HTML | `<run>/raw/<url_hash>.html` | 人工复核、`pages.raw_html_path` |
| 正文 | `<run>/text/<url_hash>.txt`，同时主要正文存在 `pages.text` | 分类、抽取、审计 |
| 截图 | `<run>/shots/<url_hash>.jpg` | 人工复核 |
| 审计 | `data/logs/<run>/manifest.json`、`timeline.log`、`search.jsonl`、`fetch.jsonl` | 运行追踪 |
| 训练 JSONL | `data/dataset/*.jsonl`、`label2id.json`、`stats.json` | Python training |
| 训练权重 | 通常在 `/data/datasearch-models` 或 `training/runs/` | Python serve/Triton |
| BGE 模型缓存 | `HF_CACHE_DIR` 或 transformers 默认缓存 | frontier semantic、vector index、dataset chunker |
| 搜索响应 | Serper 或 Tavily API | 普通 search、search-expand |
| LLM 响应 | DeepSeek、智谱 GLM | 分类、抽取、摘要、agentic 搜索和问答 |
| GitHub 公开数据 | GitHub 页面/API/搜索 | `github/enrich.ts` |

所有 `data/`、数据库、CSV、模型和训练产物都被 Git 忽略，不应因为 Git 仓库里看不到就认为不存在。

## 8. 哪些东西应该保留

### 8.1 必须保留：现行核心

- `src/storage/`：所有路径最终都依赖 SQLite schema、migration 和 store。
- `src/pipeline/` 与四个 stage workflow：主闭环采集能力。
- `src/fetcher/`、`src/frontier/`、`src/extraction/`、`src/discovery/`：主数据生产链。
- `src/search/`、`src/dashboard/`、`src/interfaces/http/`：当前线上查询和展示链。
- `src/classification/`、`src/dataset/`、`training/`：分类模型闭环。
- `src/llm/`、`src/llm.ts`、`src/retriever/`：外部 provider 调用基础设施。
- `contracts/label-contract.json`：TypeScript、数据集和训练的标签契约依据。
- `test/`：当前 54 个 Node 测试文件，是重构不改变行为的主要保护网。

### 8.2 应保留，但只在特定场景使用

- `src/report.ts`、`src/probe.ts`：诊断和报告。
- backfill、canon、migration check、derived rebuild：数据库维护。
- summary/finalize 跑批：数据富集和索引收尾。
- watchdog 脚本：特定水声批次的运维恢复，不是通用调度器。
- `docs/superpowers/specs/` 和 `plans/`：记录最近重构的背景与决策，不参与运行。
- `others/设备.docx`：输入/参考资料，不参与编译或运行。

### 8.3 不是源码，不要据此判断当前行为

- `dist/`：生成物、被 Git 忽略、可能陈旧。
- `data/`、`*.db`、`*.csv`、训练权重：运行数据和产物，不在 Git 中。
- `.claude/`、`CLAUDE.md`、`AGENTS.md`：开发代理规则或说明，不进入 Node runtime。
- `docs/*.pdf`、架构图片：说明材料，不参与执行。

### 8.4 当前可确认的历史/漂移项

- SQLite `crawl_jobs`：源码零引用的历史表。
- `training/README.md`：标签字段说明落后于当前训练代码。
- 根目录架构规则中仍可能提到 `next/` 和 A/B 隔离，但当前已接受的
  `docs/superpowers/specs/2026-07-28-a-only-refactor-reset-design.md` 明确说明 `next/` 已删除，`src/` 是唯一运行时。规则文件需要后续同步，否则会误导开发者和代理。
- `src/tools/run_summaries.ts`、`src/finalize-tmp.ts` 和 watchdog 中存在特定数据库路径或批次假设，不能当成通用命令盲目执行。

## 9. 版本与工作树状态

### 9.1 2026-07-28 已提交基线

#### `a881b7f`：显式数据库生命周期

- 新增 `storage/database.ts`、migration runner、migration 列表、reference data 和 derived rebuild。
- 区分可写连接与 query-only 只读连接。
- 保留旧 SQLite 业务数据，通过前向 migration 补齐结构。
- 新增 `npm run db:rebuild-derived`。
- 增加数据库生命周期、migration 和 derived rebuild 测试。

#### `e4e8ca3`：A-only 应用上下文和 pipeline stages

- 明确删除 A/B 双运行时思路，`src/` 是唯一实现。
- 新增统一 `command-runner` 和轻量 `ApplicationContext`。
- 将 pipeline 的四条业务线抽成最小 stage contract。
- 保留现有 CLI 参数、HTTP 路由和 SQLite 数据行为。

#### `91540ca`：PipelineRuntime 和 stage registry

- 一次 pipeline run 只拥有一组 DB/runtime/ledger 资源。
- stage registry 使用 `id + order + enabled + shouldRun + countsForDrain` 接入阶段。
- dispatch 不再按 crawl/extract/search/score 写固定业务分支。
- 修复并行阶段各自安装全局 usage sink 可能互相覆盖的问题。
- 增加 runtime、registry、dispatch 和 budget ownership 测试。

以上提交完成后，远端 Node 22 基线验证曾通过：54 个测试文件、331 个测试，以及 TypeScript build。

### 9.2 2026-08-03 活跃工作树

- 分支：`restore/original-20260722`。
- `HEAD`：`c4406b8`（`feat(dashboard): show crawl task name instead of mode; drop meaningless bucket label`）。
- 工作树有 67 项修改或未跟踪文件，涉及 pipeline、抓取、Dashboard、抽取、发现、测试和 watchdog；修改前必须逐项避让，不能把该目录当成干净基线。
- `datasearch-dev` 在部分磁盘源码修改之前已启动；判断线上行为时必须同时核对容器启动时间与文件修改时间。
- 本文只记录当前状态，不宣称这些未提交改动已经通过完整测试。

### 9.3 最新独立运行 `run-underwater3`

- 数据库：`/archive/datasearch2/data/run-underwater3/pipeline.db`。
- 开始时间：2026-07-31 11:24 CST；最后页面写入约 13:02 CST。
- 台账仍为 `running`，但进程不存在，且没有 `crawl_runs` 和最终报告，说明运行被硬中断。
- frontier 仍有 1,761 条 `queued`、94 条 `fetching`；重跑时 `resetStaleFetching()` 会把 `fetching` 归还队列。
- 另有 15,238 个已成功抓取页面在单页处理异常后被标成 `skipped`。当前外层 30 秒超时同时覆盖抓取、Qwen 分类和出链扩展，且 `withTimeout()` 只做 `Promise.race`、不会取消底层任务，这是未完整分类/扩展的主要原因。
- keep 页 2,213 个，已抽取 2,010 个；其中 137 个正文不足 80 字，真正可由当前抽取器继续处理的积压为 66 个。
- Dashboard 服务仍读取 `budget20.db`，不会展示这份独立运行库；查看“最新运行”前必须先确认 `--db`。

## 10. 当前最容易造成误判的问题

### 10.1 “磁盘代码已经改了”不等于“线上已经运行新代码”

Node/tsx 启动后会把模块加载到进程内存。修改挂载源码不会自动热替换。判断线上版本必须同时看：

1. 进程启动时间；
2. 当时的 Git/工作树状态；
3. 容器实际挂载目录；
4. 是否在变更后重启。

### 10.2 “数据库里有表”不等于“当前代码在使用它”

`crawl_jobs` 就是反例。判断表是否现行，应检查 schema、migration、源码 SQL 引用、入口调用链和测试，而不是只看 `.tables`。

### 10.3 “根目录文件多”不等于“都是废代码”

很多根文件既可独立运行又被 pipeline 导入。后续整理应先做薄入口和 workflow 边界，再移动文件；直接删除会破坏 package scripts、watchdog 或测试导入。

### 10.4 当前文档和规则存在漂移

- `training/README.md` 仍是旧标签说明；
- 架构规则中仍可能写 `next/`，但当前实现已经 A-only；
- README 中部分部署端口和当前实际容器映射不同。

这些文档可以参考历史意图，但运行事实应以当前源码、进程参数和挂载为准。

## 11. 新增功能时从哪里开始找

| 需求 | 首先查看 |
|---|---|
| 改看板统计/列表 | `src/dashboard/data.ts`、`src/dashboard/page.ts` |
| 改 HTTP 路由 | `src/interfaces/http/server.ts` |
| 改问答/检索 | `src/search/agent.ts`、`src/search/chat.ts`、`src/search/store.ts` |
| 改抓取行为 | `src/fetcher/`、`src/crawl-focused.ts` |
| 改队列/调度 | `src/frontier/`、`src/pipeline/` |
| 新增 pipeline 阶段 | 新 stage 实现 + `src/pipeline/stages.ts` registry 定义 + 测试 |
| 改抽取字段 | `src/extraction/schema.ts`、prompt、registry、`storage/schema.sql`/migration |
| 改分类标签 | `contracts/label-contract.json`，然后同步 TypeScript、dataset、training 和测试 |
| 改 SQLite 结构 | `src/storage/migrations.ts`、`schema.sql`、数据库生命周期测试 |
| 改搜索 provider | `src/retriever/`、`src/config.ts` |
| 改 LLM 连接/usage | `src/llm/`、`src/llm.ts` |
| 改训练 | `training/`，并以生成的 `label2id.json` 为契约 |

## 12. 当前建议的使用原则

1. 查看线上问题时，先从 `src/server.ts -> interfaces/http/server.ts -> dashboard/search/storage` 追踪。
2. 查看数据生产问题时，从 `src/pipeline.ts -> pipeline/stages.ts -> 四个 stage workflow` 追踪。
3. 所有线上数据判断先确认 `--db`，不要依赖 `settings.DB_PATH` 的默认值。
4. 不直接运行 `src/tools/`、`finalize-tmp.ts` 或 watchdog，先核对其中的数据库路径、预算和批次假设。
5. 不把 `dist/` 当成源码；发布前重新 build。
6. 不直接在唯一的 `budget20.db` 上试 migration；先做 online backup，在副本上跑 migration/build/test/smoke。
7. 入口或运行时代码修改后必须在 `/archive/datasearch2/datasearch` 验证并受控重启，才能确认线上实际加载了新模块。
