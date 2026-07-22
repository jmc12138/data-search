import type { PipelineModule } from '../../application/modules.js';
import { createTestSourceTasks, type TestSourceOptions } from './tasks.js';

export {
  TEST_SOURCE_TASK_KINDS,
  testSourceDiscoverResultSchema,
  testSourceFetchResultSchema,
  testSourceParseResultSchema,
} from './tasks.js';
export type { TestSourceOptions } from './tasks.js';

const TEST_SOURCE_CAPABILITIES = Object.freeze([
  'source:test-fixture',
  'fetch:test-fixture',
  'parse:test-fixture',
]);

export function createTestSourceModule(options: TestSourceOptions): PipelineModule {
  const tasks = createTestSourceTasks(options);
  return Object.freeze({
    name: 'test-source',
    taskDefinitions: () => tasks,
    migrations: () => [],
    capabilities: () => TEST_SOURCE_CAPABILITIES,
  });
}
