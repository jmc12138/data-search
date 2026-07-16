export interface TokenStats {
  flashIn: number;
  flashOut: number;
  proIn: number;
  proOut: number;
  /** GLM（智谱订阅）token，单独分桶：走订阅不按量计费，不计入成本。 */
  glmIn: number;
  glmOut: number;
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
  cacheHits: 0,
  calls: 0,
});

export class UsageTracker {
  private stats = emptyStats();

  add(
    model: 'flash' | 'pro' | 'glm',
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
    if (model === 'flash') {
      this.stats.flashIn += input;
      this.stats.flashOut += output;
    } else if (model === 'glm') {
      this.stats.glmIn += input;
      this.stats.glmOut += output;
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
    const flash = (this.stats.flashIn / 1e6) * 0.14
      + (this.stats.flashOut / 1e6) * 0.28;
    const pro = (this.stats.proIn / 1e6) * 0.43
      + (this.stats.proOut / 1e6) * 0.87;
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
