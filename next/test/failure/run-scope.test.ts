import { describe, expect, it } from 'vitest';
import { RunScope } from '../../src/runtime/run-scope.js';

function deferred(): {
  readonly promise: Promise<void>;
  resolve(): void;
} {
  let resolvePromise: () => void = () => undefined;
  const promise = new Promise<void>((resolve) => {
    resolvePromise = resolve;
  });
  return { promise, resolve: resolvePromise };
}

describe('RunScope shutdown', () => {
  it('严格按停止领取、abort、等待 child、flush、LIFO dispose 关闭', async () => {
    const events: string[] = [];
    const finishChild = deferred();
    let databaseClosed = false;
    let browserClosed = false;
    const scope = new RunScope();
    scope.onStopClaiming('scheduler', () => {
      events.push('stop-claiming');
    });
    scope.onFlush('events', () => {
      events.push('flush');
    });
    scope.use('database', {
      dispose: () => {
        databaseClosed = true;
        events.push('database-dispose');
      },
    });
    scope.use('browser', {
      dispose: () => {
        browserClosed = true;
        events.push('browser-dispose');
      },
    });
    const child = scope.run('worker', async (signal) => {
      events.push('child-start');
      await new Promise<void>((resolve) => {
        signal.addEventListener(
          'abort',
          () => {
            events.push('abort');
            resolve();
          },
          { once: true },
        );
      });
      await finishChild.promise;
      expect(databaseClosed).toBe(false);
      expect(browserClosed).toBe(false);
      events.push('child-finished');
    });
    await Promise.resolve();

    const firstShutdown = scope.shutdown('test-complete');
    const secondShutdown = scope.shutdown('ignored-second-reason');
    expect(secondShutdown).toBe(firstShutdown);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(events).toEqual(['child-start', 'stop-claiming', 'abort']);
    expect(databaseClosed).toBe(false);
    expect(browserClosed).toBe(false);

    finishChild.resolve();
    await firstShutdown;
    await child;
    expect(events).toEqual([
      'child-start',
      'stop-claiming',
      'abort',
      'child-finished',
      'flush',
      'browser-dispose',
      'database-dispose',
    ]);
    expect(scope.signal.aborted).toBe(true);
    expect(scope.activeChildren).toBe(0);
  });

  it('清理失败会汇总，但不会阻止 abort、flush 或后续 dispose', async () => {
    const events: string[] = [];
    const scope = new RunScope();
    scope.onStopClaiming('broken-stop', () => {
      events.push('stop');
      throw new Error('stop failed');
    });
    scope.onFlush('broken-flush', () => {
      events.push('flush');
      throw new Error('flush failed');
    });
    scope.use('last-resource', {
      dispose: () => {
        events.push('last-dispose');
      },
    });
    scope.use('broken-resource', {
      dispose: () => {
        events.push('broken-dispose');
        throw new Error('dispose failed');
      },
    });
    const child = scope.run('worker', async (signal) => {
      await new Promise<void>((resolve) =>
        signal.addEventListener('abort', () => resolve(), { once: true }),
      );
      events.push('child-finished');
    });
    await Promise.resolve();

    const shutdown = scope.shutdown('failure-test');
    await expect(shutdown).rejects.toMatchObject({
      code: 'RUN_SCOPE_SHUTDOWN_FAILED',
      retryable: false,
      details: {
        failures: [
          { phase: 'stop-claiming', name: 'broken-stop' },
          { phase: 'flush', name: 'broken-flush' },
          { phase: 'dispose', name: 'broken-resource' },
        ],
      },
    });
    await child;
    expect(events).toEqual([
      'stop',
      'child-finished',
      'flush',
      'broken-dispose',
      'last-dispose',
    ]);
    expect(scope.signal.aborted).toBe(true);
  });

  it('关闭开始后拒绝注册资源或启动新 child', async () => {
    const scope = new RunScope();
    const shutdown = scope.shutdown('done');

    expect(() => scope.onFlush('late', () => undefined)).toThrow(
      expect.objectContaining({ code: 'RUN_SCOPE_CLOSING' }),
    );
    expect(() => scope.use('late', { dispose: () => undefined })).toThrow(
      expect.objectContaining({ code: 'RUN_SCOPE_CLOSING' }),
    );
    await expect(scope.run('late', async () => undefined)).rejects.toMatchObject({
      code: 'RUN_SCOPE_CLOSING',
    });
    await shutdown;
  });

  it('child 因 abort 拒绝不会跳过 flush 和 dispose', async () => {
    const events: string[] = [];
    const scope = new RunScope();
    scope.onFlush('events', () => {
      events.push('flush');
    });
    scope.use('database', {
      dispose: () => {
        events.push('dispose');
      },
    });
    const child = scope.run('worker', async (signal) => {
      await new Promise<void>((_resolve, reject) =>
        signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true }),
      );
    });
    void child.catch(() => undefined);
    await Promise.resolve();

    await scope.shutdown('cancel');
    await expect(child).rejects.toThrow('aborted');
    expect(events).toEqual(['flush', 'dispose']);
  });
});
