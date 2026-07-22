import 'dotenv/config';
import { z } from 'zod';

/* ============================================================
 * .env 只放凭证 + 环境（key、代理）。其他所有参数在下面 `config` 常量里调。
 * ============================================================ */

const EnvSchema = z.object({
  DEEPSEEK_API_KEY: z.string().default(''),
  DEEPSEEK_BASE_URL: z.string().url(),
  // 智谱 GLM（Anthropic Messages 端点，国内直连）
  ZHIPU_API_KEY: z.string().default(''),
  ZHIPU_BASE_URL: z.string().url(),
  // 本地训练好的 Qwen4B 分类服务（Qwen4B embedding + 分类器头）。默认本机直连。
  // 默认指向简易 serve.py 的 /classify；部署了 Triton（training/triton/，动态 batching）时
  // 改成 http://127.0.0.1:8000/v2/models/qwen4b_classifier/infer（按 URL 自动识别协议）。
  QWEN_CLASSIFIER_URL: z.string().url().default('http://127.0.0.1:8000/classify'),
  QWEN_API_KEY: z.string().default(''), // 可选：Bearer 鉴权，本地服务通常留空
  // Serper 密钥：支持多密钥（逗号分隔），随机轮询提升并发、某 key 额度用尽自动摘除。
  SERPER_API_KEY: z.string().default(''),
  // Tavily 密钥：同样支持多密钥（逗号分隔），随机轮询、额度用尽自动摘除。
  TAVILY_API_KEY: z.string().default(''),
  // 搜索后端：serper（默认，Google 结果+翻页）或 tavily（单次返回 max_results 条）。
  SEARCH_PROVIDER: z.enum(['serper', 'tavily']).default('serper'),
  HTTPS_PROXY: z.string().default(''),
  HTTP_PROXY: z.string().default(''),
  NO_PROXY: z.string().default('localhost,127.0.0.1,api.deepseek.com,open.bigmodel.cn'),
  // transformers.js 模型缓存目录（bge-m3 等）；空=库默认（node_modules 内）。容器环境指向持久化卷免重下。
  HF_CACHE_DIR: z.string().default(''),
  // 设为 true 则只读本地缓存不联网拉模型（缓存预热后可完全离线）。
  HF_LOCAL_ONLY: z
    .string()
    .default('false')
    .transform((v) => !['', '0', 'false', 'no', 'off'].includes(v.trim().toLowerCase())),
  // 问答回答里「下载命中 JSON」链接的对外基址（浏览器可达的本服务地址）；空=默认 http://localhost:8888。
  PUBLIC_BASE_URL: z.string().default(''),
  // 管理/昂贵端点（重建索引、GitHub/协议/聚合站富集）的 Bearer 鉴权令牌。
  // 留空=不鉴权（localhost/隧道内网默认）；设了值则这些写操作端点要求 Authorization: Bearer <token>。
  ADMIN_TOKEN: z.string().default(''),
  // 抓网页时是否通过 proxychains 重启 CLI（true/false）。已被 CRAWL_PROXY（请求级 socks 代理，
  // 只抓取走代理，LLM/Serper/Triton 直连）取代，默认关；保留作回退开关。
  CRAWL_USE_PROXYCHAINS: z
    .string()
    .default('false')
    .transform((v) => !['0', 'false', 'no', 'off'].includes(v.trim().toLowerCase())),
});
const env = EnvSchema.parse(process.env);

/** 配置常量（改这里调参）。 */
export const config = {
  // ---- DeepSeek 模型 ----
  DEEPSEEK_MODEL_FLASH: 'deepseek-v4-flash', // 批量网页分析（便宜）
  DEEPSEEK_MODEL_PRO: 'deepseek-v4-pro', // 关键词扩展 / agentic（强）
  DEEPSEEK_PRO_MAX_TOKENS: 384000, // v4-pro 推理模型 max_tokens（给足，否则 reasoning 吃光预算）

  // ---- 智谱 GLM（走 Anthropic 兼容端点，coding plan 覆盖 glm-5.2，国内直连）----
  ZHIPU_MODEL: 'glm-5.2', // 智谱 GLM-5.2

  // ---- 本地 Qwen4B 分类模型（训练好的权重：Qwen4B embedding + 分类器头）----
  // 训练产物默认落在 /data/datasearch-models/ 下；此路径记入 page_labels.model 列做溯源，
  // 也是分类服务实际加载的权重目录。换模型版本改这里（并让服务加载对应权重）。
  QWEN_MODEL_PATH: '/data/datasearch-models/qwen4b-lora-v1-merged',
  QWEN_REQUEST_TIMEOUT_MS: 30_000, // 分类服务单请求超时
  FOCUS_ROW_TIMEOUT_MS: 30_000, // focus-crawl 单页全流程（抓取+分类+展开）硬超时，超时标 skipped 释放 worker
  FOCUS_FETCH_TIMEOUT_MS: 20_000, // 抓取阶段独立硬超时（在域闸内计时，不含排队等待）；卡死的 DNS/TLS 快速失败

  LABEL_CONCURRENCY: {
    'glm-5.2': 5,
    'deepseek-pro': 500,
    'qwen4b': 32, // Triton 动态 batching 下并发攒 batch 一次前向；简易 serve.py 串行时建议降到 1~2
  },

  // ---- Serper 检索 ----
  SERPER_CONCURRENCY: 5, // Serper 搜索并发（账户有 RPM 限，太高会 429）
  SERPER_PAGES: 10, // 每个关键词取几页（1 页 ~10 条，每页 1 credit）

  // ---- Tavily 检索 ----
  TAVILY_CONCURRENCY: 5, // Tavily 搜索并发（每 key，乘以活 key 数）
  TAVILY_MAX_RESULTS: 20, // 单次返回结果上限（Tavily 上限 20；无翻页概念）
  TAVILY_SEARCH_DEPTH: 'basic' as 'basic' | 'advanced', // basic=1 credit，advanced=2 credit

  // ---- 抓取 ----
  CONCURRENCY: 100, // 静态抓取并发（fetchPage，HTTP 轻，网络等待为主不吃核；实际上限看代理出口带宽）
  RENDER_CONCURRENCY: 20, // JS 渲染并发（Playwright，每页~50-100MB；服务器内存 500G 余量大，20 约占 1-2G）
  REQUEST_TIMEOUT: 8, // fetch 整体超时（秒）；连不上的页快速失败
  HTTP_RETRIES: 1, // fetch 失败重试次数（连接超时/5xx/429）；0=不重试
  MAX_RESPONSE_BYTES: 8 * 1024 * 1024, // 响应体上限(8MB)：超过即截断，防大文件吃满内存
  RENDER_WAIT_MS: 3000, // Playwright 渲染后额外等待（ms），给 JS 动态列表加载
  RENDER_TIMEOUT_MS: 15000, // Playwright goto 导航超时（ms）；JS 重的站/无代理需要更久
  RENDER_NETWORKIDLE_MS: 8000, // 等网络静默上限（ms），独立于 goto 超时
  PAGE_TTL_HOURS: 168, // 去重 TTL：已抓页(ok)在此时间内跳过（断点续跑/去重用）

  // ---- 抓取代理（请求级 socks5，仅页面抓取/渲染/robots 走代理；LLM/Serper/Triton 直连）----
  CRAWL_PROXY: {
    ENABLED: true,
    HOST: 'host.docker.internal',
    PORT: 29999, // socks5 出口（与原 proxychains 同一个）
  },

  // ---- proxychains 抓取代理（旧方案，默认关；开关在 EnvSchema 的 CRAWL_USE_PROXYCHAINS）----
  PROXYCHAINS_BIN: '/usr/bin/proxychains4',
  PROXYCHAINS_CONFIG_FILE: 'data/proxychains.conf',
  PROXYCHAINS_PROXY_TYPE: 'socks5',
  PROXYCHAINS_PROXY_HOST: 'host.docker.internal',
  PROXYCHAINS_PROXY_PORT: 29999,
  // 直连域名（不走 proxychains 代理）：启动时解析成 IP 写入 localnet 排除；
  // 配合 llm/transport.ts 的 c-ares 真实 IP 直连（绕开 proxy_dns 假 IP）。
  PROXYCHAINS_DIRECT_HOSTS: ['api.deepseek.com'],

  // ---- LLM ----
  LLM_CONCURRENCY: 400, // DeepSeek LLM 并发（账户允许 400；429 自动退避）
  LLM_HTTP_CONNECTIONS: 512, // LLM HTTP 连接池上限（需 ≥ LLM_CONCURRENCY，否则并发在连接池排队）

  // ---- pipeline 编排（npm run pipeline；命令行参数可覆盖）----
  PIPELINE: {
    PARALLEL: true, // true=四线并行（crawl 常驻产出，extract/search/score watch 常驻消费）；false=按轮串行轮转
    CRAWL_PAGES_PER_ROUND: 500, // 每段 crawl 抓取页数（--crawl-pages 覆盖）
    EXTRACT_BATCH: 300, // extract 每批页数（--extract-limit 覆盖）
    SEARCH_BATCH: 40, // search-expand 每批关键词数（--search-limit 覆盖）
    WATCH_INTERVAL_MS: 5000, // 并行模式下 extract/search 空转轮询间隔（ms）
    SCORE_INTERVAL_MS: 3000, // score-candidates 空转轮询间隔（ms）
    DRAIN_CHECK_MS: 10_000, // crawl 收尾后等待下游队列排空的轮询间隔（ms）
  },

  // ---- agentic expand（Claude Code agent + DeepSeek v4-pro）----
  AGENT_MAX_TURNS: 20, // expand agent 最大轮数（安全阀，agent 通常 3-10 轮完成）
  AGENT_MAX_BUDGET_USD: 20, // expand agent 成本上限（美元），超过自动停

  // ---- 存储/审计 ----
  DB_PATH: 'data/search.db', // SQLite 路径
  LOG_DIR: 'data/logs', // 审计日志目录（每 run 一子目录）

  // ---- 服务端搜索索引维护 ----
  // 增量 reindex 轮询间隔（ms）：脏标记为真时后台增量重建 FTS/向量（向量层按 docHash 增量）。0=关闭。
  SEARCH_REINDEX_INTERVAL_MS: 60_000,

  // ---- flash 抽取（导航四项：软件/协议/资产/聚合站）----
  EXTRACT: {
    MIN_RELEVANCE: 0.5, // 页面领域相关度闸门：低于此只落抽取记录、不建实体/实例（止通用技术噪声）
    // 通用技术黑名单：OS/语言/容器/代码托管/通用库等，不作为软件/协议实体入库。
    GENERIC_BLOCKLIST: [
      'docker', 'kubernetes', 'k8s', 'linux', 'ubuntu', 'debian', 'centos', 'fedora', 'freebsd', 'openbsd',
      'windows', 'macos', 'ios', 'android', 'python', 'cpython', 'java', 'openjdk', 'javascript', 'typescript',
      'nodejs', 'node.js', 'golang', 'go', 'rust', 'swift', 'php', 'ruby', 'perl', 'c++', 'c#', '.net',
      'webassembly', 'wasm', 'bhyve', 'openzfs', 'zfs', 'git', 'github', 'gitlab', 'bitbucket', 'sourceforge',
      'nginx', 'apache', 'httpd', 'mysql', 'mariadb', 'postgresql', 'postgres', 'sqlite', 'redis', 'mongodb',
      'openssl', 'tensorflow', 'pytorch', 'numpy', 'html', 'css', 'json', 'xml', 'http', 'https', 'tcp', 'udp',
    ] as string[],
  },

  // ---- 抓取黑名单域名（社交/视频/电商等，retrieveAndRank 过滤，不爬不存）----
  BLACKLIST_DOMAINS: [
    'youtube.com', 'youtu.be', 'facebook.com', 'fb.com', 'twitter.com', 'x.com', 't.co',
    'reddit.com', 'instagram.com', 'linkedin.com', 'tiktok.com', 'pinterest.com', 'quora.com',
    'amazon.com', 'ebay.com', 'aliexpress.com',
    'news.ycombinator.com', 'apps.apple.com', 'play.google.com', // 聚合器/应用商店：锚文本常为主题相关标题但页面本身无资产价值
  ],

  // ---- 聚焦爬虫 frontier 打分（见 docs/聚焦爬虫-外链扩展-方案.md §2）----
  FRONTIER: {
    // 融合权重：priority = α·父页价值 + β·语义相关度 + γ·URL先验 − δ·深度罚 − ε·同域饱和
    ALPHA_PARENT: 0.45, // 父页分类价值权重
    BETA_SEMANTIC: 0.35, // 语义/词面相关度权重（M2 用词面，M3 换 BGE-M3）
    GAMMA_URL: 0.2, // URL/域名先验权重
    DELTA_DEPTH: 0.12, // 每跳深度惩罚步长
    EPSILON_SATURATION: 0.15, // 同域饱和惩罚上限
    INHERIT_DECAY: 0.7, // 父页未分类时，priority 继承衰减（shark-search）
    ENQUEUE_THRESHOLD: 0.25, // 低于此分不入队（防跑题）
    ENQUEUE_THRESHOLD_STEP: 0.07, // 每加一跳深度，入队阈值抬升一档（防深层低相关链涌入）
    MIN_SEMANTIC_RELEVANCE: 0.65, // BGE 相关度门槛（0.5 为余弦 0 的中性基线，0.55 时大量无关文本压线过）；低于此且非枢纽域不入队
    MIN_LEXICAL_RELEVANCE: 0.3, // 词面相关度门槛（至少命中 1 个主题词）；低于此且非枢纽域不入队
    MAX_DEPTH: 5, // 最大爬取深度
    PER_DOMAIN_CAP: 200, // 同域抓取软上限（用于饱和惩罚归一）
    PER_DOMAIN_QUEUE_CAP: 300, // 同域 frontier 总量（queued+done+…）硬上限，入队侧拦截防单域发散；0=不限
    PER_DOMAIN_CONCURRENCY: 2, // 同域同时在飞请求上限（礼貌抓取，防 429/封禁；0=不限）
    DEQUEUE_DOMAIN_SPREAD: true, // 出队域名分散：同批先取不同域（域内仍按优先级），避免并发堆在同域闸门前排队
    MAX_TUNNEL_HOPS: 2, // tunneling：低相关页允许的连续穿隧跳数
    // role → 父页价值基分（0~1）
    ROLE_SCORES: {
      directory: 1.0, forum: 0.9, documentation: 0.6, online_instance: 0.5,
      code_repo: 0.5, vendor_page: 0.4, org_gov: 0.35, article: 0.3,
      paper: 0.3, shop: 0.05, other: 0.15,
    } as Record<string, number>,
    // 已知目录/枢纽域名：URL 先验加分（冷启动锚点）
    HUB_DOMAINS: [
      'websdr.org', 'kiwisdr.com', 'sdr.hu', 'rx-tx.info', 'satnogs.org',
      'network.satnogs.org', 'github.com', 'sourceforge.net', 'gitlab.com',
    ],
    // URL 路径/锚文本正向关键词（目录/列表/实例线索）
    URL_POSITIVE: [
      'sdr', 'websdr', 'kiwisdr', 'openwebrx', 'receiver', 'receivers', 'station',
      'stations', 'directory', 'list', 'index', 'map', 'nodes', 'network',
      'spectrum', 'radio', 'adsb', 'ais', 'satnogs', 'phantomsdr', 'web-888',
    ],
    // URL 路径/锚文本负向关键词（登录/购物/隐私等噪声）
    URL_NEGATIVE: [
      'login', 'signin', 'signup', 'register', 'cart', 'checkout', 'account',
      'privacy', 'terms', 'advertis', 'sponsor', 'donate', 'subscribe',
    ],
    // 词面相关度用主题词（M2 兜底，M3 由 BGE-M3 语义相关度替代）
    TOPIC_KEYWORDS: [
      'sdr', 'websdr', 'kiwisdr', 'openwebrx', 'phantomsdr', 'web-888', 'satnogs',
      'receiver', 'transceiver', 'spectrum', 'waterfall', 'shortwave', 'hf', 'vhf',
      'radio', 'antenna', 'adsb', 'ais', 'ham', 'amateur radio', 'ground station',
    ],
  },
} as const;

/** 合并：env 凭证 + config 常量。代码用 settings.XXX 访问。 */
export const settings = {
  ...env,
  ...config,
  /** SERPER_API_KEY 拆成数组（支持逗号分隔多密钥）。 */
  SERPER_API_KEYS: env.SERPER_API_KEY.split(',').map((k) => k.trim()).filter(Boolean),
  /** TAVILY_API_KEY 拆成数组（支持逗号分隔多密钥）。 */
  TAVILY_API_KEYS: env.TAVILY_API_KEY.split(',').map((k) => k.trim()).filter(Boolean),
};
