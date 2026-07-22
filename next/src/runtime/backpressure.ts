import { AppError } from '../domain/errors.js';

export interface BackpressureRule {
  readonly name: string;
  readonly upstreamTaskKinds: readonly string[];
  readonly downstreamTaskKinds: readonly string[];
  readonly highWatermark: number;
  readonly lowWatermark: number;
}

export interface BackpressureRuleState {
  readonly name: string;
  readonly downstreamDepth: number;
  readonly paused: boolean;
}

export interface BackpressureSnapshot {
  readonly blockedTaskKinds: readonly string[];
  readonly rules: readonly BackpressureRuleState[];
}

interface RuleRuntime {
  readonly rule: BackpressureRule;
  downstreamDepth: number;
  paused: boolean;
}

function backpressureError(code: string, message: string): never {
  throw new AppError({ code, message, retryable: false });
}

function taskKinds(values: readonly string[], field: string, ruleName: string): readonly string[] {
  if (values.length === 0 || values.some((value) => !value.trim())) {
    backpressureError('BACKPRESSURE_RULE_INVALID', `${ruleName} 的 ${field} 不能为空`);
  }
  return Object.freeze([...new Set(values)]);
}

function normalizeRule(rule: BackpressureRule): BackpressureRule {
  if (!rule.name.trim()) {
    backpressureError('BACKPRESSURE_RULE_INVALID', 'backpressure rule name 不能为空');
  }
  if (!Number.isSafeInteger(rule.highWatermark) || rule.highWatermark < 1) {
    backpressureError('BACKPRESSURE_RULE_INVALID', `${rule.name} highWatermark 无效`);
  }
  if (
    !Number.isSafeInteger(rule.lowWatermark) ||
    rule.lowWatermark < 0 ||
    rule.lowWatermark >= rule.highWatermark
  ) {
    backpressureError('BACKPRESSURE_RULE_INVALID', `${rule.name} lowWatermark 无效`);
  }
  return Object.freeze({
    name: rule.name,
    upstreamTaskKinds: taskKinds(rule.upstreamTaskKinds, 'upstreamTaskKinds', rule.name),
    downstreamTaskKinds: taskKinds(rule.downstreamTaskKinds, 'downstreamTaskKinds', rule.name),
    highWatermark: rule.highWatermark,
    lowWatermark: rule.lowWatermark,
  });
}

export class BackpressureController {
  readonly #rules: readonly RuleRuntime[];

  constructor(rules: readonly BackpressureRule[]) {
    const names = new Set<string>();
    this.#rules = Object.freeze(
      rules.map((input) => {
        const rule = normalizeRule(input);
        if (names.has(rule.name)) {
          backpressureError('BACKPRESSURE_RULE_INVALID', `backpressure rule 重名: ${rule.name}`);
        }
        names.add(rule.name);
        return { rule, downstreamDepth: 0, paused: false };
      }),
    );
  }

  update(depths: Readonly<Record<string, number>>): BackpressureSnapshot {
    for (const [taskKind, depth] of Object.entries(depths)) {
      if (!taskKind.trim() || !Number.isSafeInteger(depth) || depth < 0) {
        backpressureError(
          'BACKPRESSURE_DEPTH_INVALID',
          `队列深度无效: ${taskKind || '<empty>'}`,
        );
      }
    }
    for (const runtime of this.#rules) {
      for (const taskKind of runtime.rule.downstreamTaskKinds) {
        if (!Object.prototype.hasOwnProperty.call(depths, taskKind)) {
          backpressureError(
            'BACKPRESSURE_DEPTH_MISSING',
            `${runtime.rule.name} 缺少队列深度: ${taskKind}`,
          );
        }
      }
      let downstreamDepth = 0;
      for (const taskKind of runtime.rule.downstreamTaskKinds) {
        downstreamDepth += depths[taskKind] ?? 0;
        if (!Number.isSafeInteger(downstreamDepth)) {
          backpressureError('BACKPRESSURE_DEPTH_INVALID', `${runtime.rule.name} 队列深度溢出`);
        }
      }
      runtime.downstreamDepth = downstreamDepth;
      if (runtime.paused) {
        if (downstreamDepth <= runtime.rule.lowWatermark) runtime.paused = false;
      } else if (downstreamDepth >= runtime.rule.highWatermark) {
        runtime.paused = true;
      }
    }
    return this.snapshot();
  }

  canClaim(taskKind: string): boolean {
    return this.blockedReasons(taskKind).length === 0;
  }

  blockedReasons(taskKind: string): readonly string[] {
    if (!taskKind.trim()) {
      backpressureError('BACKPRESSURE_TASK_INVALID', 'taskKind 不能为空');
    }
    return Object.freeze(
      this.#rules
        .filter((runtime) => runtime.paused && runtime.rule.upstreamTaskKinds.includes(taskKind))
        .map((runtime) => runtime.rule.name),
    );
  }

  snapshot(): BackpressureSnapshot {
    const blockedTaskKinds = new Set<string>();
    for (const runtime of this.#rules) {
      if (!runtime.paused) continue;
      for (const taskKind of runtime.rule.upstreamTaskKinds) blockedTaskKinds.add(taskKind);
    }
    return Object.freeze({
      blockedTaskKinds: Object.freeze([...blockedTaskKinds].sort()),
      rules: Object.freeze(
        this.#rules.map((runtime) =>
          Object.freeze({
            name: runtime.rule.name,
            downstreamDepth: runtime.downstreamDepth,
            paused: runtime.paused,
          }),
        ),
      ),
    });
  }
}
