/* ============================================================
 * 四线 worker 的常驻循环骨架：extract / search-expand / score-candidates
 * 共用「跑一批 → 有活立刻再跑、没活睡一会」的模式，抽到这里避免三处复制。
 * ============================================================ */

export function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

export interface WatchLoopOptions<T> {
  /** true=常驻轮询；false=只跑一批就返回。 */
  watch: boolean;
  /** 空转时的等待毫秒数（仅 watch 模式用）。 */
  intervalMs: number;
  /** 跑一批，返回本批结果（同步或异步皆可）。 */
  runOnce: () => T | Promise<T>;
  /** 判断本批是否处理了活；watch 模式下无活则睡 intervalMs 再轮询。 */
  hasWork: (result: T) => boolean;
  /** 每批前检查；返回 true 则不再跑新批直接收尾（如预算花完）。 */
  shouldStop?: () => boolean;
}

/**
 * 单批 / 常驻两种模式的统一调度：
 * - 非 watch：跑一次 runOnce 即返回；
 * - watch：无限循环，有活立刻续跑，无活 sleep(intervalMs) 后再试。
 */
export async function runWatchLoop<T>(opts: WatchLoopOptions<T>): Promise<void> {
  if (!opts.watch) {
    if (opts.shouldStop?.()) return;
    await opts.runOnce();
    return;
  }
  for (;;) {
    if (opts.shouldStop?.()) return;
    const r = await opts.runOnce();
    if (!opts.hasWork(r)) await sleep(opts.intervalMs);
  }
}
