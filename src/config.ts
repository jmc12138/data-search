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
  SERPER_API_KEY: z.string().default(''),
  HTTPS_PROXY: z.string().default(''),
  HTTP_PROXY: z.string().default(''),
  NO_PROXY: z.string().default('localhost,127.0.0.1,api.deepseek.com,open.bigmodel.cn'),
  EMBEDDING_MODEL_PATH: z.string().default('/models/bge-m3'),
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
  // 打标签默认让两个 provider 各跑一次。CLI `classify --model <provider|both>` 可覆盖。
  LABEL_PROVIDERS: ['glm-5.2', 'deepseek-pro'],
  LABEL_CONCURRENCY: {
    'glm-5.2': 5,
    'deepseek-pro': 500,
  },

  // ---- Serper 检索 ----
  SERPER_CONCURRENCY: 5, // Serper 搜索并发（账户有 RPM 限，太高会 429）
  SERPER_PAGES: 1, // 每个关键词取几页（1 页 ~10 条，每页 1 credit）

  // ---- 抓取 ----
  CONCURRENCY: 60, // 静态抓取并发（fetchPage，HTTP 轻，可高）
  RENDER_CONCURRENCY: 10, // JS 渲染并发（Playwright，每页~50-100MB，太高会 OOM）
  REQUEST_TIMEOUT: 8, // fetch 整体超时（秒）；连不上的页快速失败
  HTTP_RETRIES: 1, // fetch 失败重试次数（连接超时/5xx/429）；0=不重试
  MAX_RESPONSE_BYTES: 8 * 1024 * 1024, // 响应体上限(8MB)：超过即截断，防大文件吃满内存
  RENDER_WAIT_MS: 3000, // Playwright 渲染后额外等待（ms），给 JS 动态列表加载
  RENDER_TIMEOUT_MS: 15000, // Playwright goto 导航超时（ms）；JS 重的站/无代理需要更久
  RENDER_NETWORKIDLE_MS: 8000, // 等网络静默上限（ms），独立于 goto 超时
  PAGE_TTL_HOURS: 168, // 去重 TTL：已抓页(ok)在此时间内跳过（断点续跑/去重用）

  // ---- proxychains 抓取代理 ----
  CRAWL_USE_PROXYCHAINS: true, // 抓网页时是否通过 proxychains 重启 CLI；LLM/Serper 不受此项强制影响
  PROXYCHAINS_BIN: '/usr/bin/proxychains4',
  PROXYCHAINS_CONFIG_FILE: 'data/proxychains.conf',
  PROXYCHAINS_PROXY_TYPE: 'socks5',
  PROXYCHAINS_PROXY_HOST: 'host.docker.internal',
  PROXYCHAINS_PROXY_PORT: 29999,

  // ---- LLM ----
  LLM_CONCURRENCY: 100, // DeepSeek LLM 并发（429 自动退避）

  // ---- agentic expand（Claude Code agent + DeepSeek v4-pro）----
  AGENT_MAX_TURNS: 20, // expand agent 最大轮数（安全阀，agent 通常 3-10 轮完成）
  AGENT_MAX_BUDGET_USD: 20, // expand agent 成本上限（美元），超过自动停

  // ---- 存储/审计 ----
  DB_PATH: 'data/search.db', // SQLite 路径
  LOG_DIR: 'data/logs', // 审计日志目录（每 run 一子目录）

  // ---- 抓取黑名单域名（社交/视频/电商等，retrieveAndRank 过滤，不爬不存）----
  BLACKLIST_DOMAINS: [
    'youtube.com', 'youtu.be', 'facebook.com', 'fb.com', 'twitter.com', 'x.com', 't.co',
    'reddit.com', 'instagram.com', 'linkedin.com', 'tiktok.com', 'pinterest.com', 'quora.com',
    'amazon.com', 'ebay.com', 'aliexpress.com',
  ],
} as const;

/** 合并：env 凭证 + config 常量。代码用 settings.XXX 访问。 */
export const settings = { ...env, ...config };

export type Settings = typeof settings;
