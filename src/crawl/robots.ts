import robotsParserImport from 'robots-parser';
import { fetch as undiciFetch } from 'undici';
import { initProxy } from '../llm/transport.js';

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
  initProxy();
  try {
    const res = await undiciFetch(robotsUrl, { signal: AbortSignal.timeout(8000) });
    if (res.status >= 400) return { status: res.status, body: null };
    return { status: res.status, body: await res.text() };
  } catch {
    return { status: 0, body: null };
  }
}

/** 按域缓存的 robots 门禁。取不到 robots.txt 时 fail-open（允许），符合常规礼貌爬虫行为。 */
export class RobotsGate {
  private cache = new Map<string, RobotChecker | null>();

  constructor(
    private readonly fetcher: Fetcher = defaultFetcher,
    private readonly ua: string = CRAWLER_UA,
  ) {}

  private async load(origin: string): Promise<RobotChecker | null> {
    if (this.cache.has(origin)) return this.cache.get(origin) ?? null;
    const robotsUrl = `${origin}/robots.txt`;
    const { body } = await this.fetcher(robotsUrl);
    const parsed = body ? robotsParser(robotsUrl, body) : null;
    this.cache.set(origin, parsed);
    return parsed;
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
