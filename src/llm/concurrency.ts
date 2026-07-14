import pLimit from 'p-limit';
import { settings } from '../config.js';

const defaultConcurrency = settings.LLM_CONCURRENCY > 0
  ? settings.LLM_CONCURRENCY
  : 100;
const defaultLimiter = pLimit(defaultConcurrency);

export function runConcurrent<T>(
  tasks: ReadonlyArray<() => Promise<T>>,
  concurrency?: number,
): Promise<T[]> {
  const limiter = concurrency && concurrency > 0
    ? pLimit(concurrency)
    : defaultLimiter;
  return Promise.all(tasks.map((task) => limiter(task)));
}
