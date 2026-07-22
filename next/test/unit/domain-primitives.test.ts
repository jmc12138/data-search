import { describe, expect, it } from 'vitest';
import { AppError } from '../../src/domain/errors.js';
import {
  addMilliseconds,
  artifactId,
  compareInstants,
  instant,
  runId,
  workId,
  type RunId,
} from '../../src/domain/ids.js';
import { Money } from '../../src/domain/money.js';

function acceptsRunId(_value: RunId): void {}

describe('领域原语', () => {
  it('ID 校验前缀且不同 ID 类型不可混用', () => {
    const run = runId('run_01J00000000000000000000000');
    const work = workId('work_01J00000000000000000000000');

    expect(run).toBe('run_01J00000000000000000000000');
    expect(work).toBe('work_01J00000000000000000000000');
    expect(() => artifactId('work_01J00000000000000000000000')).toThrow('artifact_');
    acceptsRunId(run);
    if (false) {
      // @ts-expect-error WorkId 不能传给 RunId
      acceptsRunId(work);
    }
  });

  it('Instant 统一为 UTC ISO 且可做确定性运算', () => {
    const start = instant('2026-07-23T01:02:03+08:00');
    const later = addMilliseconds(start, 2500);

    expect(start).toBe('2026-07-22T17:02:03.000Z');
    expect(later).toBe('2026-07-22T17:02:05.500Z');
    expect(compareInstants(start, later)).toBe(-1);
    expect(() => instant('not-a-time')).toThrow('无效 Instant');
    expect(() => instant('2026-07-23T01:02:03')).toThrow('时区');
  });

  it('Money 使用整数微美元且运算无浮点误差', () => {
    const left = Money.fromUsd('1.000001');
    const right = Money.fromMicros(999_999n);
    const total = left.add(right);

    expect(total.micros).toBe(2_000_000n);
    expect(total.toUsdString()).toBe('2.000000');
    expect(total.subtract(Money.fromUsd('0.000001')).micros).toBe(1_999_999n);
    expect(JSON.stringify(total)).toBe('{"currency":"USD","micros":"2000000"}');
    expect(() => Money.fromUsd('0.0000001')).toThrow('最多 6 位小数');
    expect(() => Money.fromMicros(-1n)).toThrow('不能为负数');
  });

  it('AppError 暴露稳定字段且 JSON 不泄漏 stack/cause', () => {
    const cause = new Error('底层连接字符串');
    const error = new AppError({
      code: 'PROVIDER_TIMEOUT',
      message: 'provider 请求超时',
      retryable: true,
      cause,
      details: { provider: 'synthetic' },
    });
    const serialized = JSON.parse(JSON.stringify(error)) as Record<string, unknown>;

    expect(error.code).toBe('PROVIDER_TIMEOUT');
    expect(error.retryable).toBe(true);
    expect(error.cause).toBe(cause);
    expect(serialized).toEqual({
      name: 'AppError',
      code: 'PROVIDER_TIMEOUT',
      message: 'provider 请求超时',
      retryable: true,
      details: { provider: 'synthetic' },
    });
    expect(serialized).not.toHaveProperty('stack');
    expect(serialized).not.toHaveProperty('cause');
  });
});
