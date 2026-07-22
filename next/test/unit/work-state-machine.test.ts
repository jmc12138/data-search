import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { AppError } from '../../src/domain/errors.js';
import { attemptId, instant } from '../../src/domain/ids.js';
import {
  createPendingWorkState,
  taskPayloadEnvelopeSchema,
  transitionWork,
  type WorkEvent,
  type WorkState,
} from '../../src/domain/work.js';

const ATTEMPT_1 = attemptId('attempt_01J00000000000000000000000');
const ATTEMPT_2 = attemptId('attempt_01J00000000000000000000001');
const T0 = instant('2026-07-23T00:00:00.000Z');
const T1 = instant('2026-07-23T00:00:01.000Z');
const T2 = instant('2026-07-23T00:00:02.000Z');
const T5 = instant('2026-07-23T00:00:05.000Z');
const T6 = instant('2026-07-23T00:00:06.000Z');
const T10 = instant('2026-07-23T00:00:10.000Z');

function claim(state: WorkState, owner = 'worker-a'): WorkState {
  return transitionWork(state, {
    type: 'claim',
    owner,
    attemptId: ATTEMPT_1,
    now: T0,
    leaseUntil: T5,
  });
}

function expectAppError(action: () => unknown, code: string): AppError {
  try {
    action();
  } catch (error) {
    expect(error).toBeInstanceOf(AppError);
    expect(error).toMatchObject({ code, retryable: false });
    return error as AppError;
  }
  throw new Error(`预期抛出 ${code}`);
}

describe('任务状态机', () => {
  it('只允许 pending -> processing -> retry_wait -> pending -> processing -> succeeded', () => {
    const pending = createPendingWorkState({ readyAt: T0 });
    const processing = claim(pending);
    const retryWait = transitionWork(processing, {
      type: 'retry',
      owner: 'worker-a',
      now: T1,
      nextAttemptAt: T5,
      errorCode: 'PROVIDER_TIMEOUT',
    });

    expect(processing).toMatchObject({
      status: 'processing',
      attemptCount: 1,
      leaseOwner: 'worker-a',
      attemptId: ATTEMPT_1,
    });
    expect(retryWait).toMatchObject({ status: 'retry_wait', attemptCount: 1 });
    expectAppError(
      () => transitionWork(retryWait, { type: 'release-retry', now: T2 }),
      'WORK_NOT_READY',
    );

    const ready = transitionWork(retryWait, { type: 'release-retry', now: T5 });
    const secondAttempt = transitionWork(ready, {
      type: 'claim',
      owner: 'worker-b',
      attemptId: ATTEMPT_2,
      now: T5,
      leaseUntil: T10,
    });
    const succeeded = transitionWork(secondAttempt, {
      type: 'succeed',
      owner: 'worker-b',
      now: T6,
      resultRef: 'result:artifact-1',
    });

    expect(ready).toMatchObject({ status: 'pending', attemptCount: 1, readyAt: T5 });
    expect(succeeded).toMatchObject({
      status: 'succeeded',
      attemptCount: 2,
      finishedAt: T6,
      resultRef: 'result:artifact-1',
    });
  });

  it('只有当前 lease owner 可以完成、重试或取消', () => {
    const processing = claim(createPendingWorkState({ readyAt: T0 }));
    const events: WorkEvent[] = [
      { type: 'succeed', owner: 'worker-b', now: T1, resultRef: null },
      {
        type: 'retry',
        owner: 'worker-b',
        now: T1,
        nextAttemptAt: T5,
        errorCode: 'TIMEOUT',
      },
      { type: 'cancel', owner: 'worker-b', now: T1, reason: 'shutdown' },
    ];

    for (const event of events) {
      expectAppError(() => transitionWork(processing, event), 'WORK_LEASE_OWNER_MISMATCH');
    }
  });

  it('过期 lease 拒绝 owner 写入且只能由 recovery 转为 retry_wait', () => {
    const processing = claim(createPendingWorkState({ readyAt: T0 }));

    expectAppError(
      () =>
        transitionWork(processing, {
          type: 'succeed',
          owner: 'worker-a',
          now: T5,
          resultRef: null,
        }),
      'WORK_LEASE_EXPIRED',
    );
    expectAppError(
      () =>
        transitionWork(processing, {
          type: 'recover-expired',
          now: T2,
          nextAttemptAt: T5,
        }),
      'WORK_LEASE_ACTIVE',
    );

    const recovered = transitionWork(processing, {
      type: 'recover-expired',
      now: T5,
      nextAttemptAt: T10,
    });
    expect(recovered).toMatchObject({
      status: 'retry_wait',
      attemptCount: 1,
      nextAttemptAt: T10,
      errorCode: 'LEASE_EXPIRED',
    });
  });

  it('只有当前 owner 可以在 lease 有效期内向后续租', () => {
    const processing = claim(createPendingWorkState({ readyAt: T0 }));

    expectAppError(
      () =>
        transitionWork(processing, {
          type: 'renew-lease',
          owner: 'worker-b',
          now: T1,
          leaseUntil: T10,
        }),
      'WORK_LEASE_OWNER_MISMATCH',
    );
    expectAppError(
      () =>
        transitionWork(processing, {
          type: 'renew-lease',
          owner: 'worker-a',
          now: T1,
          leaseUntil: T2,
        }),
      'WORK_LEASE_NOT_EXTENDED',
    );

    const renewed = transitionWork(processing, {
      type: 'renew-lease',
      owner: 'worker-a',
      now: T1,
      leaseUntil: T10,
    });
    expect(renewed).toMatchObject({
      status: 'processing',
      attemptId: ATTEMPT_1,
      leaseOwner: 'worker-a',
      leaseUntil: T10,
      startedAt: T0,
      attemptCount: 1,
    });
  });

  it('terminal state 拒绝重复完成和 cancelled 后重试', () => {
    const processing = claim(createPendingWorkState({ readyAt: T0 }));
    const succeeded = transitionWork(processing, {
      type: 'succeed',
      owner: 'worker-a',
      now: T1,
      resultRef: null,
    });
    const cancelled = transitionWork(processing, {
      type: 'cancel',
      owner: 'worker-a',
      now: T1,
      reason: 'run stopped',
    });

    expectAppError(
      () =>
        transitionWork(succeeded, {
          type: 'succeed',
          owner: 'worker-a',
          now: T2,
          resultRef: null,
        }),
      'WORK_INVALID_TRANSITION',
    );
    expectAppError(
      () =>
        transitionWork(cancelled, {
          type: 'retry',
          owner: 'worker-a',
          now: T2,
          nextAttemptAt: T5,
          errorCode: 'SHOULD_NOT_RETRY',
        }),
      'WORK_INVALID_TRANSITION',
    );
  });

  it('payload envelope 强制 schemaVersion 和 payloadVersion', () => {
    const envelope = taskPayloadEnvelopeSchema.parse({
      schemaVersion: 1,
      taskKind: 'web.fetch',
      payloadVersion: 2,
      subjectKey: 'url:https://example.com/',
      payload: { resourceId: 'resource_01J00000000000000000000000' },
    });
    const contract = JSON.parse(
      readFileSync('contracts/next/task-payloads/envelope-v1.schema.json', 'utf8'),
    ) as {
      properties: { schemaVersion: { const: number }; payloadVersion: { minimum: number } };
      required: string[];
      additionalProperties: boolean;
    };

    expect(envelope.schemaVersion).toBe(1);
    expect(envelope.payloadVersion).toBe(2);
    expect(taskPayloadEnvelopeSchema.safeParse({ ...envelope, schemaVersion: 2 }).success).toBe(false);
    expect(contract.properties.schemaVersion.const).toBe(1);
    expect(contract.properties.payloadVersion.minimum).toBe(1);
    expect(contract.required).toEqual([
      'schemaVersion',
      'taskKind',
      'payloadVersion',
      'subjectKey',
      'payload',
    ]);
    expect(contract.additionalProperties).toBe(false);
  });
});
