# data-search 项目说明：无线电/声波 传感资产发现系统

> 一句话：把「搜关键词 → 爬网页 → 大模型分类 → 顺链找更多」拼成一个**自我滚雪球**的闭环，持续发现「器 / 网 / 链 / 云」四层传感资产。

---

## 1. 研究背景与动机

### 1.1 我们要解决什么
目标领域是**带网口、可远程访问/控制的开源 SDR（软件定义无线电）与声波传感设备**，监听 HF/VHF 等信号，覆盖服务端软件与硬件设备，最好是能在线访问的实例。我们要在全网范围内把这类资产**系统性地找全、分好类、并持续增量发现**。

抽象成四层「传感 X」（器/网/链/云）：
- **器 = 传感器**：单个传感器本体 + 操作它的软件（RTL-SDR/HackRF/USRP/RX-888/Airspy/SDRplay、安防摄像头，以及 OpenWebRX/SpyServer/SDR#/piaware 等服务端/客户端软件）。
- **网 = 传感网**：聚合多个传感器、提供在线访问/可视化/目录的平台或实例（websdr.org、kiwisdr.com、marinetraffic、adsbexchange、flightradar24、satnogs、liveatc）。
- **链 = 传感链**：把节点互联/中继的系统与协议（EchoLink、AllStarLink、BrandMeister、D-STAR、AREDN、hamnet）。注意：链≠供应链。
- **云 = 传感云**：汇聚/分发传感数据的云/IoT 平台（FlightAware、OpenSky、ThingsBoard、EMQX、Kaa IoT）。

### 1.2 现有做法的痛点
- **纯搜索引擎**：靠人手敲关键词、翻页，覆盖窄、重复劳动多、召回上不去。
- **纯人工标注**：网页要不要留、属于哪层、能不能顺它挖更多——人工判断慢且贵，无法规模化。
- **无脑全站爬**：外链一把梭会爆量、跑偏、把预算烧在垃圾页上，缺少"往哪爬更值"的判断。

### 1.3 研究现状（我们借鉴的方向）
- **LLM 做网页/文本分类与弱监督标注**：用大模型先打高质量标签，再蒸馏成轻量模型批量推理（distillation / distilling step-by-step），已被证明在小数据下也能拉高下游 F1，是"低成本规模化标注"的主流路线。
- **聚焦式爬虫（focused crawling）与爬取前沿优先级（frontier prioritization）**：不是广度优先地爬所有链接，而是**预测每条待爬链接的价值并排序**，把预算集中在高收益页面上。我们采用的是 **2025 年 SIGIR 提出的「神经 frontier 优先级」（neural frontier prioritization）** 思路——用页面/链接的语义特征给爬取前沿打分排序。
- **互联网测绘（Internet-wide scanning）**：用 FOFA / Shodan 等测绘引擎按 **favicon 指纹（MurmurHash3）** + 标题指纹，直接找出全网"活着"的设备实例，能发现大量没被任何网页链接过的资产。

**我们的动机**：把上面三条线揉进一个闭环——LLM 打标提供"质量"，蒸馏小模型提供"成本/速度"，frontier 优先级 + 测绘提供"召回/增量"，让系统自己越滚越大。

---

## 2. 现在是怎么做的（已跑通的链路）

系统是 TypeScript / Node ESM，核心两个命令 + 一个分类步骤，数据统一落 SQLite（`data/search.db`）。

### 2.1 关键词扩展 `expand`
需求提示词（一整段自然语言）→ **Claude Code agent + DeepSeek-v4-pro** 自主多步推理 + WebSearch 验证 → 结构化输出一批关键词（`prompt.expanded.txt`）。有轮数上限和成本上限（默认 20 轮 / $20）做安全阀。

### 2.2 搜索爬取 `search`
关键词 → **Serper** 检索 → 两步抓取：
1. **静态抓取**（并发 60）：拿 raw HTML + 静态正文 + 外链，快；
2. **JS 渲染**（Playwright，并发 10）：对成功页重新访问、渲染后覆盖正文并截图，补齐 JS 动态内容。

产物落盘（`raw/` 原始 HTML、`text/` 正文、`shots/` 截图）并写入 SQLite。带 URL 规范化、黑名单过滤、域名去重、`PAGE_TTL_HOURS`（168h）内去重跳过、断点续跑（`--resume`）。

### 2.3 分类打标 `classify`（DeepSeek-v4-pro 逐页 5-facet）
对每个成功页，让 **DeepSeek-v4-pro** 输出一个结构化 JSON，**同时打 5 个维度**：

| 维度 | 类型 | 取值 | 作用 |
|---|---|---|---|
| **keep** | 单选 | keep / drop_lowinfo / drop_offtopic / borderline | 要不要留（抓取失败页判 borderline 待重爬，不误杀好域名） |
| **qwl_layers** | 多选 | 器 / 网 / 链 / 云 | 属于哪层传感 X，可多占 |
| **role** | 单选 | vendor / distributor / network_platform / software_project / community_forum / academic / blog_tutorial / org_gov_standard / directory_list | 站点角色 |
| **seed_value** | 单选 | hub / entity / mention / dead_end | 能否顺它挖到更多资产（滚雪球优先级的关键） |
| **signal_domains** | 多选 | SDR-HF/VHF无线电、航海AIS、航空ADS-B、卫星地面站、安防监控视频、声波/声学、APRS/其他业余数据、雷电/气象、其他 | 涉及哪类信号 |

页级标签打完后按域名 **rollup 聚合**成 `domain_labels`：keep/seed_value 取域内最高档，qwl_layers/signal_domains 取并集，role 取多数，实体名去重。

### 2.4 数据模型（SQLite 关键表）
`pages`（网页）、`links`（外链，已存 `from→to+anchor+rel`）、`entities`（实体）、`page_labels` / `domain_labels`（分类标签）、`crawl_frontier`（待爬队列：url + priority + source + status）、`domain_stats`（域名产出统计），外加 `runs / search_log / llm_calls / fetch_log` 审计表。

---

## 3. 已经做了什么（当前成果）

- 打通 `expand → search → classify → rollup` 全链路，数据统一落库、可断点续跑、可审计。
- **实采 5 轮**：抓取网页 **2737** 个（成功 **1657** / 跳过 1080），覆盖 **1102** 个不同域名，抽取外链 **≈108,225** 条。
- **大模型打标 1650 页**：保留 **1370**、剔除 186、待定 94；聚合出 **762** 个域名级标签（其中 **620** 个判为高价值保留）。
- **成本仅 $2.12**，验证了低成本规模化标注可行。

---

## 4. 接下来做什么

### 阶段一 · 分类降本（蒸馏小模型）
现在每页都调 DeepSeek-v4-pro，滚雪球后页数会涨到几万，成本/速度扛不住。用现有 1650 条大模型标签**蒸一个轻量小模型**，95% 的新页免费秒判，只有低置信/borderline 回调大模型兜底（主动学习）。
- **编码器**：中英混合内容用多语 embedding（**BGE-M3** 或 **multilingual-e5-large**，约 560M / FP16≈1.1GB）；要极致快可用 **Model2Vec** 蒸成静态向量、CPU 毫秒级。
- **分类头**：单标签维（keep/role/seed_value）用 **SetFit** 或 embedding+逻辑回归；多标签维（qwl_layers/signal_domains）用 One-vs-Rest 逻辑回归。
- 把大模型给的 `evidence`（理由）作为辅助监督（distilling step-by-step）拉高小数据 F1。
- 验收：1650 条按 80/20 切分报告各 facet 的 F1；关键维（keep、seed_value）不达标就单独换 **ModernBERT** 微调。
- 产物：`src/distill.py`（训练）+ `src/classify_small.ts`（推理）。

### 阶段二 · 外链探测（三条来源，都回灌 frontier）
所有来源写进 `crawl_frontier(url, priority, source, status)`，抓取器按 priority 出队，"找更多"和"抓取"解耦。
- **来源①（现成能做）外链扩散**：复用 `links` 表，取父页 keep 且 seed_value∈{hub,entity} 的外链，**按父页分类分数打优先级**（正是 SIGIR 2025 神经 frontier 优先级思想），去重后入队。→ `src/probe-links.ts`
- **来源②（现成能做）目录页解析**：网上有一批**接收机目录站**（receiverbook.de、rx.linkfanel.net、websdr.org、Web-888/PhantomSDR+ 列表等），一页就列了成百上千台在线接收机（分类里判为 `seed_value=hub`）。做法是**让大模型在开发阶段帮我们为每个目录站写好专用解析器代码**（一次性、离线生成），运行时直接跑这些解析器批量抠出「接收机 URL + 属性」，写进 `entities` + `crawl_frontier(source='directory')`。这样**运行时零 LLM 成本、最准、产量大**——大模型只在"造工具"时出力，不逐页调用。⚠️ `sdr.hu` 已关停，不再当源。→ `src/parsers/`（每个目录站一个解析器）
- **来源③（需 API key）互联网测绘**：对已知软件算 **favicon MurmurHash3** + 标题指纹，查 **FOFA / Shodan** 找全网活体设备，回灌 frontier。→ `src/survey.ts`（需 Shodan/FOFA key）

### 阶段三 · 闭环调度与去重
`crawl_frontier` 按 priority 出队 → 抓取 → 小模型分类 → 若新页 hub/entity 触发外链探测 → 新 URL 再入队（设 depth 上限防跑飞）。域名级 `domain_stats.weight` 加权/拉黑，产出递减降权避免在单站打转，每轮报告 outlink/directory/survey 各来源贡献占比。

**落地顺序（性价比）**：先做 阶段一（蒸模型）+ 来源①（外链回灌），零外部依赖、立刻让雪球转起来；来源③ 测绘等定平台给 key 再上。

---

## 5. 架构图

见下图 `data-search-arch.png`：

![data-search 架构图](./data-search-arch.png)

**文字版：**

```
需求提示词
   │  expand: Claude Code agent + DeepSeek-v4-pro (+WebSearch)
   ▼
关键词 ──► Serper 检索 ──► 抓取(静态HTML + Playwright渲染: 标题/正文/外链/截图)
                                        │
                                        ▼
                          SQLite: pages / links / entities / domain_stats
                                        │
                        classify: DeepSeek-v4-pro 5-facet(今)→蒸馏小模型(次)
                        (keep / 器网链云 / role / seed_value / signal_domains)
                                        │  rollup
                                        ▼
                          domain_labels (keep / hub / entity)
                                        │
     ┌──────────────────── 滚雪球扩量（Neural Frontier Prioritization, SIGIR 2025）
     │   ① 外链扩散(links 表)   ② 目录解析(hub 页)   ③ 互联网测绘(FOFA/Shodan favicon 指纹)
     │                       └──────────┬──────────┘
     │                                  ▼
     │                     crawl_frontier(url, priority, source)
     └──────────────────── re-crawl 回灌 ─────────────────► 抓取（回到上面，滚雪球）
```

---

## 6. 参考资料与链接

### 6.1 本项目代码
- 代码仓库：<https://github.com/jmc12138/data-search>
- 关键文件：`src/classify.ts`（5-facet 打标）、`src/search-agent.ts` / `src/fetcher/`（检索抓取）、`src/storage/schema.sql`（数据模型）；规划中 `src/distill.py`、`src/probe-links.ts`、`src/parsers/`、`src/survey.ts`。

### 6.2 参考论文（聚焦式爬虫 / frontier 优先级）
- *Enhancing Web Page Classification Through a Semantic-Aware and Efficient Focused Crawling Methodology*, ICWR 2025. DOI: [10.1109/ICWR65219.2025.11006235](https://doi.org/10.1109/ICWR65219.2025.11006235)
- *Distilling Step-by-Step! Outperforming Larger Language Models with Less Training Data and Smaller Model Sizes*, Hsieh et al., ACL 2023. arXiv: [2305.02301](https://arxiv.org/abs/2305.02301) —（小模型蒸馏、用 evidence 辅助监督的依据）

### 6.3 模型与方法
- BGE-M3 embedding：<https://huggingface.co/BAAI/bge-m3>
- multilingual-e5-large：<https://huggingface.co/intfloat/multilingual-e5-large>
- SetFit（少样本文本分类）：<https://github.com/huggingface/setfit>
- Model2Vec（静态向量蒸馏）：<https://github.com/MinishLab/model2vec>
- ModernBERT：<https://huggingface.co/answerdotai/ModernBERT-base>
- DeepSeek API：<https://api-docs.deepseek.com>

### 6.4 检索 / 抓取 / 测绘工具
- Serper（搜索 API）：<https://serper.dev>
- Playwright（JS 渲染）：<https://playwright.dev>
- FOFA（测绘）：<https://fofa.info> ｜ Shodan：<https://www.shodan.io>

### 6.5 接收机目录站（来源② 解析对象）
- ReceiverBook：<https://www.receiverbook.de>
- KiwiSDR 地图（linkfanel）：<http://rx.linkfanel.net>
- WebSDR 列表：<https://www.websdr.org>
- ⚠️ `sdr.hu` 已关停，不再作为来源。
