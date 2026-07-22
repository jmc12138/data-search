import type { JsonValue } from '../../domain/errors.js';
import type { EventId, Instant, WorkId } from '../../domain/ids.js';
import type { EnqueueWorkInput, WorkRecord } from './work-repository.js';

export const COMPLETION_FAILURE_POINTS = [
  'after-result-written',
  'after-work-completed',
  'after-downstream-created',
] as const;

export type CompletionFailurePoint = (typeof COMPLETION_FAILURE_POINTS)[number];

export interface TaskResultInput {
  readonly resultRef: string;
  readonly resultKind: string;
  readonly value: JsonValue;
}

export interface CompleteTaskInput {
  readonly workId: WorkId;
  readonly owner: string;
  readonly eventId: EventId;
  readonly now: Instant;
  readonly result: TaskResultInput;
  readonly downstream: readonly EnqueueWorkInput[];
}

export interface EnqueueResult {
  readonly created: boolean;
  readonly work: WorkRecord;
}

export interface CompleteTaskResult {
  readonly work: WorkRecord;
  readonly downstream: readonly EnqueueResult[];
}

export interface UnitOfWork {
  completeTask(input: CompleteTaskInput): CompleteTaskResult;
}
