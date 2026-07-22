import type {
  CompleteTaskInput,
  CompleteTaskResult,
  CompletionFailurePoint,
  UnitOfWork,
} from '../../application/ports/unit-of-work.js';
import { AppError, isAppError } from '../../domain/errors.js';
import type { SqliteConnection } from './connection.js';
import { SqliteWorkRepository } from './repositories/work-repository.js';

export interface SqliteUnitOfWorkOptions {
  readonly failureInjector?: (point: CompletionFailurePoint) => void;
}

export class SqliteUnitOfWork implements UnitOfWork {
  readonly #workRepository: SqliteWorkRepository;

  constructor(
    private readonly database: SqliteConnection,
    private readonly options: SqliteUnitOfWorkOptions = {},
  ) {
    this.#workRepository = new SqliteWorkRepository(database);
  }

  completeTask(input: CompleteTaskInput): CompleteTaskResult {
    if (!input.result.resultRef.trim() || !input.result.resultKind.trim()) {
      throw new AppError({
        code: 'UNIT_OF_WORK_INPUT_INVALID',
        message: 'resultRef 和 resultKind 不能为空',
        retryable: false,
      });
    }

    try {
      return this.database
        .transaction(() => {
          const parent = this.#workRepository.getWork(input.workId);
          if (!parent) {
            throw new AppError({
              code: 'WORK_NOT_FOUND',
              message: `work 不存在: ${input.workId}`,
              retryable: false,
            });
          }
          if (input.downstream.some((item) => item.runId !== parent.runId)) {
            throw new AppError({
              code: 'UNIT_OF_WORK_RUN_MISMATCH',
              message: '下游 work 必须与父 work 属于同一 run',
              retryable: false,
            });
          }

          this.database
            .prepare<[string, string, string, string, string]>(
              `INSERT INTO task_results (
                 result_ref, work_id, result_kind, result_json, created_at
               ) VALUES (?, ?, ?, ?, ?)`,
            )
            .run(
              input.result.resultRef,
              input.workId,
              input.result.resultKind,
              JSON.stringify(input.result.value),
              input.now,
            );
          this.options.failureInjector?.('after-result-written');

          const work = this.#workRepository.succeedWork({
            workId: input.workId,
            owner: input.owner,
            eventId: input.eventId,
            now: input.now,
            resultRef: input.result.resultRef,
          });
          this.options.failureInjector?.('after-work-completed');

          const downstream = input.downstream.map((item) =>
            this.#workRepository.enqueueWork(item),
          );
          this.options.failureInjector?.('after-downstream-created');

          return Object.freeze({
            work,
            downstream: Object.freeze(downstream),
          });
        })
        .immediate();
    } catch (cause) {
      if (isAppError(cause)) throw cause;
      const sqliteCode =
        typeof cause === 'object' && cause !== null && 'code' in cause
          ? String((cause as { code: unknown }).code)
          : '';
      throw new AppError({
        code: 'UNIT_OF_WORK_FAILED',
        message: '任务原子完成事务失败',
        retryable: sqliteCode === 'SQLITE_BUSY',
        cause,
      });
    }
  }
}
