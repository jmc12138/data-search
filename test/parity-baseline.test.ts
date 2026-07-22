import { describe, expect, it } from 'vitest';
import {
  BASELINE_CHECKS,
  buildBaselineReport,
  collectBaselineChecks,
  redactEvidenceText,
  type BaselineCheckDefinition,
} from '../tools/parity/baseline.js';

describe('可审计 A 基线报告', () => {
  it('parity 门禁使用 Vitest 前缀过滤而不是 shell glob', () => {
    const parityCheck = BASELINE_CHECKS.find(([name]) => name === 'parity-tests');

    expect(parityCheck).toBeDefined();
    expect(parityCheck?.[2]).toEqual(['vitest', 'run', 'test/parity-']);
  });

  it('聚合 commit、环境、contract hash 和检查结果', () => {
    expect(
      buildBaselineReport({
        commit: '0123456789abcdef',
        environment: {
          node: 'v22.0.0',
          python: '3.12.0',
          sqlite: '3.49.1',
          platform: 'linux',
        },
        contracts: {
          features: 'f1',
          cli: 'f2',
          http: 'f3',
          providers: 'f4',
          database: 'f5',
        },
        checks: [
          {
            name: 'typescript-tests',
            command: 'npm test',
            exitCode: 0,
            durationMs: 1200,
          },
        ],
      }),
    ).toEqual({
      version: 1,
      commit: '0123456789abcdef',
      environment: {
        node: 'v22.0.0',
        python: '3.12.0',
        sqlite: '3.49.1',
        platform: 'linux',
      },
      contracts: {
        features: 'f1',
        cli: 'f2',
        http: 'f3',
        providers: 'f4',
        database: 'f5',
      },
      checks: [
        {
          name: 'typescript-tests',
          command: 'npm test',
          exitCode: 0,
          durationMs: 1200,
        },
      ],
      passed: true,
    });
  });

  it('任一命令失败时仍收集后续检查并把 passed 置为 false', () => {
    const definitions: BaselineCheckDefinition[] = [
      ['first', 'command-a', ['--one']],
      ['second', 'command-b', ['--two']],
    ];
    const calls: string[] = [];
    let now = 100;
    const checks = collectBaselineChecks(
      definitions,
      (command, args) => {
        calls.push([command, ...args].join(' '));
        return command === 'command-a'
          ? { status: 1, stdout: 'failed', stderr: '' }
          : { status: 0, stdout: 'passed', stderr: '' };
      },
      () => {
        now += 25;
        return now;
      },
    );
    const report = buildBaselineReport({
      commit: 'abcdef',
      environment: { node: 'n', python: 'p', sqlite: 's', platform: 'linux' },
      contracts: { features: '1', cli: '2', http: '3', providers: '4', database: '5' },
      checks,
    });

    expect(calls).toEqual(['command-a --one', 'command-b --two']);
    expect(checks.map((check) => check.durationMs)).toEqual([25, 25]);
    expect(report.passed).toBe(false);
  });

  it('证据尾部会脱敏 token、私网 IP 和 key 赋值', () => {
    const redacted = redactEvidenceText(
      'Authorization: Bearer synthetic-secret-value\nAPI_KEY=sk-synthetic012345678901234567890\nhttp://10.1.2.3/path',
    );

    expect(redacted).not.toContain('synthetic-secret-value');
    expect(redacted).not.toContain('sk-synthetic');
    expect(redacted).not.toContain('10.1.2.3');
    expect(redacted).toContain('[REDACTED]');
    expect(redacted).toContain('[PRIVATE_IP]');
  });
});
