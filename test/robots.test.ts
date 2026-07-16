import { describe, it, expect, vi } from 'vitest';
import { RobotsGate, ROBOTS_FAIL_TTL_MS, type RobotsFetch } from '../src/crawl/robots.js';

const robotsTxt = `User-agent: *
Disallow: /private
Allow: /`;

function gateWith(map: Record<string, RobotsFetch>): { gate: RobotsGate; calls: string[] } {
  const calls: string[] = [];
  const gate = new RobotsGate(async (url) => {
    calls.push(url);
    return map[url] ?? { status: 404, body: null };
  });
  return { gate, calls };
}

describe('RobotsGate', () => {
  it('遵守 Disallow / Allow', async () => {
    const { gate } = gateWith({ 'https://x.com/robots.txt': { status: 200, body: robotsTxt } });
    expect(await gate.allowed('https://x.com/public/page')).toBe(true);
    expect(await gate.allowed('https://x.com/private/secret')).toBe(false);
  });

  it('取不到 robots.txt → fail-open（允许）', async () => {
    const { gate } = gateWith({});
    expect(await gate.allowed('https://y.com/anything')).toBe(true);
  });

  it('按 origin 缓存，不重复抓 robots.txt', async () => {
    const { gate, calls } = gateWith({ 'https://z.com/robots.txt': { status: 200, body: robotsTxt } });
    await gate.allowed('https://z.com/a');
    await gate.allowed('https://z.com/b');
    expect(calls).toHaveLength(1);
  });

  it('非法 URL → 拒绝', async () => {
    const { gate } = gateWith({});
    expect(await gate.allowed('not a url')).toBe(false);
  });

  it('网络失败（status 0）短 TTL：过期后重取，恢复后遵守 robots', async () => {
    vi.useFakeTimers();
    try {
      let up = false;
      const calls: string[] = [];
      const gate = new RobotsGate(async (url) => {
        calls.push(url);
        return up ? { status: 200, body: robotsTxt } : { status: 0, body: null };
      });
      expect(await gate.allowed('https://w.com/private/a')).toBe(true); // 失败 fail-open
      expect(await gate.allowed('https://w.com/private/b')).toBe(true); // TTL 内命中缓存
      expect(calls).toHaveLength(1);
      up = true;
      vi.advanceTimersByTime(ROBOTS_FAIL_TTL_MS + 1);
      expect(await gate.allowed('https://w.com/private/c')).toBe(false); // 过期重取 → 拒绝
      expect(calls).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });
});
