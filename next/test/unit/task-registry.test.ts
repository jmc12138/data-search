import { z } from 'zod';
import { describe, expect, it } from 'vitest';
import { AppError } from '../../src/domain/errors.js';
import { attemptId, runId, workId } from '../../src/domain/ids.js';
import { TaskRegistry } from '../../src/application/registry.js';
import type {
  PipelineModule,
  TaskContext,
  TaskDefinition,
} from '../../src/application/modules.js';

const RETRY_POLICY = {
  maxAttempts: 3,
  baseDelayMs: 100,
  maxDelayMs: 1000,
  jitterRatio: 0.2,
} as const;

const CONTEXT: TaskContext = {
  runId: runId('run_01J00000000000000000000000'),
  workId: workId('work_01J00000000000000000000000'),
  attemptId: attemptId('attempt_01J00000000000000000000000'),
  signal: new AbortController().signal,
};

function defineTask<Payload, Result>(input: {
  kind: string;
  payloadSchema: z.ZodType<Payload, z.ZodTypeDef, any>;
  resultSchema: z.ZodType<Result, z.ZodTypeDef, any>;
  handle(payload: Payload): Promise<Result>;
}): TaskDefinition<Payload, Result> {
  return {
    kind: input.kind,
    payloadVersion: 1,
    payloadSchema: input.payloadSchema,
    resultSchema: input.resultSchema,
    resourceClass: 'network-static',
    retryPolicy: RETRY_POLICY,
    idempotencyKey: (payload) => `${input.kind}:${JSON.stringify(payload)}`,
    handle: (_context, payload) => input.handle(payload),
    next: () => [],
  };
}

function defineModule(input: {
  name: string;
  tasks?: readonly TaskDefinition<unknown, unknown>[];
  migrationVersions?: readonly number[];
  capabilities?: readonly string[];
}): PipelineModule {
  return {
    name: input.name,
    taskDefinitions: () => input.tasks ?? [],
    migrations: () =>
      (input.migrationVersions ?? []).map((version) => ({
        version,
        name: `${input.name}-${version}`,
        sql: 'SELECT 1;',
      })),
    capabilities: () => input.capabilities ?? [],
  };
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

describe('TaskRegistry', () => {
  it('task kind、migration version 和 capability 冲突均在注册期失败', () => {
    const task = defineTask({
      kind: 'test.echo',
      payloadSchema: z.unknown(),
      resultSchema: z.unknown(),
      handle: async (payload) => payload,
    });

    const taskRegistry = new TaskRegistry();
    taskRegistry.registerModule(defineModule({ name: 'one', tasks: [task] }));
    expectAppError(
      () => taskRegistry.registerModule(defineModule({ name: 'two', tasks: [task] })),
      'REGISTRY_TASK_KIND_CONFLICT',
    );

    const migrationRegistry = new TaskRegistry();
    migrationRegistry.registerModule(defineModule({ name: 'one', migrationVersions: [1] }));
    expectAppError(
      () =>
        migrationRegistry.registerModule(defineModule({ name: 'two', migrationVersions: [1] })),
      'REGISTRY_MIGRATION_VERSION_CONFLICT',
    );

    const capabilityRegistry = new TaskRegistry();
    capabilityRegistry.registerModule(
      defineModule({ name: 'one', capabilities: ['fetch:https'] }),
    );
    expectAppError(
      () =>
        capabilityRegistry.registerModule(
          defineModule({ name: 'two', capabilities: ['fetch:https'] }),
        ),
      'REGISTRY_CAPABILITY_CONFLICT',
    );
  });

  it('冲突模块不会留下部分注册，freeze 后禁止继续修改', () => {
    const firstTask = defineTask({
      kind: 'test.first',
      payloadSchema: z.unknown(),
      resultSchema: z.unknown(),
      handle: async (payload) => payload,
    });
    const conflictingTask = defineTask({
      kind: 'test.first',
      payloadSchema: z.unknown(),
      resultSchema: z.unknown(),
      handle: async (payload) => payload,
    });
    const extraTask = defineTask({
      kind: 'test.should-not-register',
      payloadSchema: z.unknown(),
      resultSchema: z.unknown(),
      handle: async (payload) => payload,
    });
    const registry = new TaskRegistry();
    registry.registerModule(defineModule({ name: 'one', tasks: [firstTask] }));

    expectAppError(
      () =>
        registry.registerModule({
          ...defineModule({ name: 'broken' }),
          taskDefinitions: () => [extraTask, conflictingTask],
        }),
      'REGISTRY_TASK_KIND_CONFLICT',
    );
    expect(registry.listTaskKinds()).toEqual(['test.first']);

    registry.freeze();
    expect(Object.isFrozen(registry.listTaskKinds())).toBe(true);
    expectAppError(
      () => registry.registerModule(defineModule({ name: 'late' })),
      'REGISTRY_FROZEN',
    );
  });

  it('handler 只接收 Zod 解析后的 payload，调用结果再次校验', async () => {
    const received: Array<{ value: number }> = [];
    const task = defineTask({
      kind: 'test.double',
      payloadSchema: z
        .string()
        .regex(/^\d+$/)
        .transform((value) => ({ value: Number(value) })),
      resultSchema: z.object({ doubled: z.number().int() }).strict(),
      handle: async (payload) => {
        received.push(payload);
        return { doubled: payload.value * 2 };
      },
    });
    const registry = new TaskRegistry();
    registry.registerModule(defineModule({ name: 'double', tasks: [task] }));
    registry.freeze();

    const execution = await registry.execute('test.double', CONTEXT, '4');

    expect(received).toEqual([{ value: 4 }]);
    expect(execution).toEqual({
      idempotencyKey: 'test.double:{"value":4}',
      result: { doubled: 8 },
      next: [],
    });
    await expect(registry.execute('test.double', CONTEXT, 'not-number')).rejects.toMatchObject(
      { code: 'TASK_PAYLOAD_INVALID', retryable: false },
    );
    expect(received).toHaveLength(1);
  });

  it('handler 返回不符合 resultSchema 时产生稳定错误', async () => {
    const task = defineTask({
      kind: 'test.invalid-result',
      payloadSchema: z.object({ value: z.number() }),
      resultSchema: z.object({ doubled: z.number() }),
      handle: async () => ({ doubled: 'invalid' }) as unknown as { doubled: number },
    });
    const registry = new TaskRegistry();
    registry.registerModule(defineModule({ name: 'invalid-result', tasks: [task] }));
    registry.freeze();

    await expect(
      registry.execute('test.invalid-result', CONTEXT, { value: 1 }),
    ).rejects.toMatchObject({ code: 'TASK_RESULT_INVALID', retryable: false });
  });
});
