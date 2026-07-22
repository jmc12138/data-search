/** usage 统计分桶：flash/pro 按量计价；glm(订阅)、qwen(本地推理) 不计成本。 */
export type UsageBucket = 'flash' | 'pro' | 'glm' | 'qwen';

/** DeepSeek 按量单价（USD / 1M tokens）；估算与预算账本共用同一张价表。 */
export const DS_PRICE_PER_MTOKEN: Record<'flash' | 'pro', { in: number; out: number }> = {
  flash: { in: 0.14, out: 0.28 },
  pro: { in: 0.43, out: 0.87 },
};

/** 单次计费调用的花费事件；只对 flash/pro（DeepSeek 按量）触发。 */
export interface SpendEvent {
  bucket: 'flash' | 'pro';
  tokensIn: number;
  tokensOut: number;
  costUsd: number;
}

type SpendSink = (e: SpendEvent) => void;
let spendSink: SpendSink | null = null;

/** 注册花费事件回调（如预算账本落库）；null 取消。 */
export function setSpendSink(sink: SpendSink | null): void {
  spendSink = sink;
}

type SerperSink = () => void;
let serperSink: SerperSink | null = null;

/** 注册 Serper 调用计数回调（如账本落库）；null 取消。 */
export function setSerperSink(sink: SerperSink | null): void {
  serperSink = sink;
}

/** 每成功一次 Serper API 请求（消耗 1 credit）记一次。 */
export function noteSerperCall(): void {
  serperSink?.();
}

export interface TokenStats {
  flashIn: number;
  flashOut: number;
  proIn: number;
  proOut: number;
  /** GLM（智谱订阅）token，单独分桶：走订阅不按量计费，不计入成本。 */
  glmIn: number;
  glmOut: number;
  /** 本地 Qwen 推理 token，单独分桶：本机推理无按量成本，不计入成本。 */
  qwenIn: number;
  qwenOut: number;
  cacheHits: number;
  calls: number;
}

const emptyStats = (): TokenStats => ({
  flashIn: 0,
  flashOut: 0,
  proIn: 0,
  proOut: 0,
  glmIn: 0,
  glmOut: 0,
  qwenIn: 0,
  qwenOut: 0,
  cacheHits: 0,
  calls: 0,
});

export class UsageTracker {
  private stats = emptyStats();

  add(
    model: UsageBucket,
    usage: {
      prompt_tokens?: number;
      completion_tokens?: number;
      prompt_cache_hit_tokens?: number;
    } | undefined,
  ): void {
    this.stats.calls += 1;
    if (!usage) return;
    const input = usage.prompt_tokens ?? 0;
    const output = usage.completion_tokens ?? 0;
    if (model === 'flash' || model === 'pro') {
      const price = DS_PRICE_PER_MTOKEN[model];
      const costUsd = (input / 1e6) * price.in + (output / 1e6) * price.out;
      spendSink?.({ bucket: model, tokensIn: input, tokensOut: output, costUsd });
    }
    if (model === 'flash') {
      this.stats.flashIn += input;
      this.stats.flashOut += output;
    } else if (model === 'glm') {
      this.stats.glmIn += input;
      this.stats.glmOut += output;
    } else if (model === 'qwen') {
      this.stats.qwenIn += input;
      this.stats.qwenOut += output;
    } else {
      this.stats.proIn += input;
      this.stats.proOut += output;
    }
    if ((usage.prompt_cache_hit_tokens ?? 0) > 0) {
      this.stats.cacheHits += usage.prompt_cache_hit_tokens ?? 0;
    }
  }

  snapshot(): TokenStats {
    return { ...this.stats };
  }

  /** GLM 走订阅不按量计费，固定为 0，只估 DeepSeek flash/pro。 */
  estimatedCostUsd(): { flash: number; pro: number; glm: number; total: number } {
    const flash = (this.stats.flashIn / 1e6) * DS_PRICE_PER_MTOKEN.flash.in
      + (this.stats.flashOut / 1e6) * DS_PRICE_PER_MTOKEN.flash.out;
    const pro = (this.stats.proIn / 1e6) * DS_PRICE_PER_MTOKEN.pro.in
      + (this.stats.proOut / 1e6) * DS_PRICE_PER_MTOKEN.pro.out;
    return { flash, pro, glm: 0, total: flash + pro };
  }

  reset(): void {
    this.stats = emptyStats();
  }
}

const defaultTracker = new UsageTracker();

export const addUsage = defaultTracker.add.bind(defaultTracker);
export const tokenSnapshot = defaultTracker.snapshot.bind(defaultTracker);
export const estimatedCostUsd = defaultTracker.estimatedCostUsd.bind(defaultTracker);
export const resetUsage = defaultTracker.reset.bind(defaultTracker);
