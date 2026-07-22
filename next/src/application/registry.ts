import { AppError } from '../domain/errors.js';
import {
  RESOURCE_CLASSES,
  type MigrationDefinition,
  type NewWorkItem,
  type PipelineModule,
  type TaskContext,
  type TaskDefinition,
} from './modules.js';

interface RegisteredTask {
  readonly moduleName: string;
  readonly definition: TaskDefinition<unknown, unknown>;
}

interface RegisteredMigration {
  readonly moduleName: string;
  readonly definition: MigrationDefinition;
}

export interface TaskExecution {
  readonly idempotencyKey: string;
  readonly result: unknown;
  readonly next: readonly NewWorkItem[];
}

function registryError(code: string, message: string): never {
  throw new AppError({ code, message, retryable: false });
}

function isNonBlank(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isSchema(value: unknown): value is TaskDefinition<unknown, unknown>['payloadSchema'] {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { parseAsync?: unknown }).parseAsync === 'function'
  );
}

function validateRetryPolicy(policy: unknown, taskKind: string): asserts policy is {
  maxAttempts: number;
  baseDelayMs: number;
  maxDelayMs: number;
  jitterRatio: number;
} {
  if (typeof policy !== 'object' || policy === null) {
    registryError('REGISTRY_TASK_INVALID', `${taskKind} 缺少 retryPolicy`);
  }
  const candidate = policy as Record<string, unknown>;
  const maxAttempts = candidate.maxAttempts;
  const baseDelayMs = candidate.baseDelayMs;
  const maxDelayMs = candidate.maxDelayMs;
  const jitterRatio = candidate.jitterRatio;
  if (!Number.isSafeInteger(maxAttempts) || (maxAttempts as number) < 1) {
    registryError('REGISTRY_TASK_INVALID', `${taskKind} maxAttempts 无效`);
  }
  if (!Number.isSafeInteger(baseDelayMs) || (baseDelayMs as number) < 0) {
    registryError('REGISTRY_TASK_INVALID', `${taskKind} baseDelayMs 无效`);
  }
  if (
    !Number.isSafeInteger(maxDelayMs) ||
    (maxDelayMs as number) < (baseDelayMs as number)
  ) {
    registryError('REGISTRY_TASK_INVALID', `${taskKind} maxDelayMs 无效`);
  }
  if (
    typeof jitterRatio !== 'number' ||
    !Number.isFinite(jitterRatio) ||
    jitterRatio < 0 ||
    jitterRatio > 1
  ) {
    registryError('REGISTRY_TASK_INVALID', `${taskKind} jitterRatio 无效`);
  }
}

function validateTaskDefinition(task: TaskDefinition<unknown, unknown>): void {
  if (!isNonBlank(task?.kind)) {
    registryError('REGISTRY_TASK_INVALID', 'task kind 不能为空');
  }
  if (!Number.isSafeInteger(task.payloadVersion) || task.payloadVersion < 1) {
    registryError('REGISTRY_TASK_INVALID', `${task.kind} payloadVersion 无效`);
  }
  if (!RESOURCE_CLASSES.includes(task.resourceClass)) {
    registryError('REGISTRY_TASK_INVALID', `${task.kind} resourceClass 无效`);
  }
  if (!isSchema(task.payloadSchema) || !isSchema(task.resultSchema)) {
    registryError('REGISTRY_TASK_INVALID', `${task.kind} schema 不完整`);
  }
  if (
    typeof task.idempotencyKey !== 'function' ||
    typeof task.handle !== 'function' ||
    typeof task.next !== 'function'
  ) {
    registryError('REGISTRY_TASK_INVALID', `${task.kind} handler 定义不完整`);
  }
  validateRetryPolicy(task.retryPolicy, task.kind);
}

function immutableTask(
  task: TaskDefinition<unknown, unknown>,
): TaskDefinition<unknown, unknown> {
  return Object.freeze({
    ...task,
    retryPolicy: Object.freeze({ ...task.retryPolicy }),
  });
}

function immutableMigration(migration: MigrationDefinition): MigrationDefinition {
  return Object.freeze({ ...migration });
}

export class TaskRegistry {
  readonly #tasks = new Map<string, RegisteredTask>();
  readonly #migrations = new Map<number, RegisteredMigration>();
  readonly #capabilities = new Map<string, string>();
  readonly #moduleNames = new Set<string>();
  #frozen = false;

  registerModule(module: PipelineModule): void {
    if (this.#frozen) registryError('REGISTRY_FROZEN', 'registry 已冻结');
    if (!isNonBlank(module?.name)) {
      registryError('REGISTRY_MODULE_INVALID', 'module name 不能为空');
    }
    if (this.#moduleNames.has(module.name)) {
      registryError('REGISTRY_MODULE_CONFLICT', `module name 冲突: ${module.name}`);
    }
    if (
      typeof module.taskDefinitions !== 'function' ||
      typeof module.migrations !== 'function' ||
      typeof module.capabilities !== 'function'
    ) {
      registryError('REGISTRY_MODULE_INVALID', `${module.name} 模块定义不完整`);
    }

    const tasks = [...module.taskDefinitions()];
    const migrations = [...module.migrations()];
    const capabilities = [...module.capabilities()];
    const localTaskKinds = new Set<string>();
    const localMigrationVersions = new Set<number>();
    const localCapabilities = new Set<string>();

    for (const task of tasks) {
      validateTaskDefinition(task);
      if (localTaskKinds.has(task.kind) || this.#tasks.has(task.kind)) {
        registryError('REGISTRY_TASK_KIND_CONFLICT', `task kind 冲突: ${task.kind}`);
      }
      localTaskKinds.add(task.kind);
    }

    for (const migration of migrations) {
      if (
        !Number.isSafeInteger(migration?.version) ||
        migration.version < 1 ||
        !isNonBlank(migration.name) ||
        !isNonBlank(migration.sql)
      ) {
        registryError('REGISTRY_MIGRATION_INVALID', `${module.name} migration 定义无效`);
      }
      if (
        localMigrationVersions.has(migration.version) ||
        this.#migrations.has(migration.version)
      ) {
        registryError(
          'REGISTRY_MIGRATION_VERSION_CONFLICT',
          `migration version 冲突: ${migration.version}`,
        );
      }
      localMigrationVersions.add(migration.version);
    }

    for (const capability of capabilities) {
      if (!isNonBlank(capability)) {
        registryError('REGISTRY_CAPABILITY_INVALID', `${module.name} capability 不能为空`);
      }
      if (localCapabilities.has(capability) || this.#capabilities.has(capability)) {
        registryError('REGISTRY_CAPABILITY_CONFLICT', `capability 冲突: ${capability}`);
      }
      localCapabilities.add(capability);
    }

    for (const task of tasks) {
      this.#tasks.set(task.kind, {
        moduleName: module.name,
        definition: immutableTask(task),
      });
    }
    for (const migration of migrations) {
      this.#migrations.set(migration.version, {
        moduleName: module.name,
        definition: immutableMigration(migration),
      });
    }
    for (const capability of capabilities) this.#capabilities.set(capability, module.name);
    this.#moduleNames.add(module.name);
  }

  freeze(): void {
    this.#frozen = true;
  }

  listTaskKinds(): readonly string[] {
    return Object.freeze([...this.#tasks.keys()].sort());
  }

  getTaskDefinition(kind: string): TaskDefinition<unknown, unknown> {
    if (!this.#frozen) registryError('REGISTRY_NOT_FROZEN', 'registry 尚未冻结');
    const registered = this.#tasks.get(kind);
    if (!registered) registryError('TASK_NOT_REGISTERED', `未注册 task: ${kind}`);
    return registered.definition;
  }

  listTaskDefinitions(): readonly TaskDefinition<unknown, unknown>[] {
    if (!this.#frozen) registryError('REGISTRY_NOT_FROZEN', 'registry 尚未冻结');
    return Object.freeze(
      [...this.#tasks.values()]
        .map((registered) => registered.definition)
        .sort((left, right) => left.kind.localeCompare(right.kind)),
    );
  }

  listMigrationVersions(): readonly number[] {
    return Object.freeze([...this.#migrations.keys()].sort((left, right) => left - right));
  }

  listCapabilities(): readonly string[] {
    return Object.freeze([...this.#capabilities.keys()].sort());
  }

  async execute(kind: string, context: TaskContext, input: unknown): Promise<TaskExecution> {
    if (!this.#frozen) registryError('REGISTRY_NOT_FROZEN', 'registry 尚未冻结');
    const registered = this.#tasks.get(kind);
    if (!registered) registryError('TASK_NOT_REGISTERED', `未注册 task: ${kind}`);
    const definition = registered.definition;

    let payload: unknown;
    try {
      payload = await definition.payloadSchema.parseAsync(input);
    } catch (cause) {
      throw new AppError({
        code: 'TASK_PAYLOAD_INVALID',
        message: `${kind} payload 校验失败`,
        retryable: false,
        cause,
      });
    }

    const idempotencyKey = definition.idempotencyKey(payload);
    if (!isNonBlank(idempotencyKey)) {
      registryError('TASK_IDEMPOTENCY_KEY_INVALID', `${kind} idempotency key 不能为空`);
    }

    const rawResult = await definition.handle(context, payload);
    let result: unknown;
    try {
      result = await definition.resultSchema.parseAsync(rawResult);
    } catch (cause) {
      throw new AppError({
        code: 'TASK_RESULT_INVALID',
        message: `${kind} result 校验失败`,
        retryable: false,
        cause,
      });
    }

    const next = definition.next(result);
    if (!Array.isArray(next)) {
      registryError('TASK_NEXT_INVALID', `${kind} next 必须返回数组`);
    }
    return Object.freeze({
      idempotencyKey,
      result,
      next: Object.freeze([...next]),
    });
  }
}
