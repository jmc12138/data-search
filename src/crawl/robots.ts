import robotsParserImport from 'robots-parser';
import { fetch as undiciFetch } from 'undici';
import { crawlDispatcher } from '../fetcher/proxy.js';

/** robots-parser 是 CJS，其 .d.ts 的 export default 在 NodeNext 下不被 tsc 视为可调用，显式收窄类型。 */
interface RobotChecker {
  isAllowed(url: string, ua?: string): boolean | undefined;
}
const robotsParser = robotsParserImport as unknown as (url: string, robotsTxt: string) => RobotChecker;

export const CRAWLER_UA = 'data-search-focused-crawler';

/** robots.txt 抓取结果：body 为 null 表示取不到（网络失败/无 robots）。 */
export interface RobotsFetch {
  status: number;
  body: string | null;
}

type Fetcher = (robotsUrl: string) => Promise<RobotsFetch>;

async function defaultFetcher(robotsUrl: string): Promise<RobotsFetch> {
  try {
    const res = await undiciFetch(robotsUrl, { dispatcher: crawlDispatcher(), signal: AbortSignal.timeout(8000) });
    if (res.status >= 400) return { status: res.status, body: null };
    return { status: res.status, body: await res.text() };
  } catch {
    return { status: 0, body: null };
  }
}

/** 成功（拿到 robots.txt 或确认不存在）的缓存 TTL。 */
export const ROBOTS_OK_TTL_MS = 24 * 3600_000;
/** 网络失败（status 0）的缓存 TTL：短一些，抖动恢复后能重新取到真实 robots。 */
export const ROBOTS_FAIL_TTL_MS = 10 * 60_000;
/** 缓存条目上限（长跑 watch 模式防止无界增长），超限按插入序淘汰最旧。 */
export const ROBOTS_CACHE_MAX = 10_000;

interface RobotsCacheEntry {
  checker: RobotChecker | null;
  expiresAt: number;
}

/** 按域缓存的 robots 门禁。取不到 robots.txt 时 fail-open（允许），符合常规礼貌爬虫行为。 */
export class RobotsGate {
  private cache = new Map<string, RobotsCacheEntry>();
  /** 同域并发去重：进行中的 robots.txt 抓取共享同一个 Promise。 */
  private inflight = new Map<string, Promise<RobotChecker | null>>();

  constructor(
    private readonly fetcher: Fetcher = defaultFetcher,
    private readonly ua: string = CRAWLER_UA,
  ) {}

  private load(origin: string): Promise<RobotChecker | null> {
    const cached = this.cache.get(origin);
    if (cached) {
      if (cached.expiresAt > Date.now()) return Promise.resolve(cached.checker);
      this.cache.delete(origin);
    }
    const pending = this.inflight.get(origin);
    if (pending) return pending;
    const robotsUrl = `${origin}/robots.txt`;
    const p = this.fetcher(robotsUrl)
      .then(({ status, body }) => {
        const parsed = body ? robotsParser(robotsUrl, body) : null;
        const ttl = status === 0 ? ROBOTS_FAIL_TTL_MS : ROBOTS_OK_TTL_MS;
        this.cache.set(origin, { checker: parsed, expiresAt: Date.now() + ttl });
        while (this.cache.size > ROBOTS_CACHE_MAX) {
          this.cache.delete(this.cache.keys().next().value as string);
        }
        return parsed;
      })
      .finally(() => {
        this.inflight.delete(origin);
      });
    this.inflight.set(origin, p);
    return p;
  }

  /** 该 URL 是否允许抓取。URL 非法 → 拒绝；无 robots → 允许。 */
  async allowed(url: string): Promise<boolean> {
    let origin: string;
    try {
      origin = new URL(url).origin;
    } catch {
      return false;
    }
    const parsed = await this.load(origin);
    if (!parsed) return true;
    return parsed.isAllowed(url, this.ua) ?? true;
  }
}
