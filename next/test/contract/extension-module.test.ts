import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { TaskRegistry, type TaskExecution } from '../../src/application/registry.js';
import { artifactId, attemptId, documentId, instant, resourceId, runId, workId } from '../../src/domain/ids.js';
import {
  TEST_SOURCE_TASK_KINDS,
  createTestSourceModule,
  testSourceDiscoverResultSchema,
  testSourceFetchResultSchema,
  testSourceParseResultSchema,
} from '../../src/modules/test-source/index.js';
import type { TaskContext } from '../../src/application/modules.js';

const CONTEXT: TaskContext = {
  runId: runId('run_01J00000000000000000000000'),
  workId: workId('work_01J00000000000000000000000'),
  attemptId: attemptId('attempt_01J00000000000000000000000'),
  signal: new AbortController().signal,
};

function onlyNext(execution: TaskExecution) {
  expect(execution.next).toHaveLength(1);
  const next = execution.next[0];
  if (!next) throw new Error('缺少下游任务');
  expect(next.payloadVersion).toBe(1);
  return next;
}

describe('test-source 扩展模块', () => {
  it('无需修改 runtime 即可完成 Resource -> Artifact -> Document 并创建后续工作', async () => {
    const registry = new TaskRegistry();
    registry.registerModule(
      createTestSourceModule({
        resourceId: resourceId('resource_01J00000000000000000000000'),
        artifactId: artifactId('artifact_01J00000000000000000000000'),
        documentId: documentId('document_01J00000000000000000000000'),
        now: instant('2026-07-23T00:00:00.000Z'),
      }),
    );
    registry.freeze();

    const discovered = await registry.execute(TEST_SOURCE_TASK_KINDS.discover, CONTEXT, {
      sourceKey: 'fixture:one',
      url: 'https://example.com/manual#section',
      content: '设备清单\nExample RX-1',
      mediaType: 'text/plain',
    });
    const discoveredResult = testSourceDiscoverResultSchema.parse(discovered.result);
    expect(discoveredResult.resource).toMatchObject({
      kind: 'url',
      canonicalKey: 'url:https://example.com/manual',
      source: { kind: 'test-source', key: 'fixture:one' },
    });

    const fetchWork = onlyNext(discovered);
    expect(fetchWork.taskKind).toBe(TEST_SOURCE_TASK_KINDS.fetch);
    const fetched = await registry.execute(fetchWork.taskKind, CONTEXT, fetchWork.payload);
    const fetchedResult = testSourceFetchResultSchema.parse(fetched.result);
    expect(fetchedResult.artifact.contentHash).toMatch(/^sha256:[a-f0-9]{64}$/);
    expect(fetchedResult.artifact.byteLength).toBe(Buffer.byteLength('设备清单\nExample RX-1'));
    expect(Object.isFrozen(fetchedResult.artifact)).toBe(true);

    const parseWork = onlyNext(fetched);
    expect(parseWork.taskKind).toBe(TEST_SOURCE_TASK_KINDS.parse);
    const parsed = await registry.execute(parseWork.taskKind, CONTEXT, parseWork.payload);
    const parsedResult = testSourceParseResultSchema.parse(parsed.result);
    expect(parsedResult.document).toMatchObject({
      artifactId: fetchedResult.artifact.artifactId,
      title: '设备清单',
      text: '设备清单\nExample RX-1',
      mediaType: 'text/plain',
    });

    const downstream = onlyNext(parsed);
    expect(downstream).toMatchObject({
      taskKind: TEST_SOURCE_TASK_KINDS.afterDocument,
      subjectKey: parsedResult.document.documentId,
      payload: { documentId: parsedResult.document.documentId },
    });
    const accepted = await registry.execute(downstream.taskKind, CONTEXT, downstream.payload);
    expect(accepted.result).toEqual({ documentId: parsedResult.document.documentId });
    expect(accepted.next).toEqual([]);
  });

  it('模块源码不依赖 scheduler、repository 或 infrastructure', () => {
    const files = [
      'next/src/modules/test-source/index.ts',
      'next/src/modules/test-source/tasks.ts',
    ];
    const forbidden = ['/runtime/', '/infrastructure/', '/interfaces/', '/application/ports/'];

    for (const file of files) {
      const imports = ts
        .preProcessFile(readFileSync(file, 'utf8'))
        .importedFiles.map((entry) => entry.fileName.replaceAll('\\', '/'));
      for (const specifier of imports) {
        expect(forbidden.some((segment) => `/${specifier}/`.includes(segment))).toBe(false);
      }
    }
  });
});
