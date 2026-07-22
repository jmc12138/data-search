import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';

export type BaselineCheckDefinition = readonly [
  name: string,
  command: string,
  args: readonly string[],
];

export interface BaselineCommandResult {
  status: number | null;
  stdout?: string | null;
  stderr?: string | null;
  error?: Error;
}

export type BaselineCommandRunner = (
  command: string,
  args: readonly string[],
) => BaselineCommandResult;

export interface BaselineCheckResult {
  name: string;
  command: string;
  exitCode: number;
  durationMs: number;
  outputTail?: string[];
}

export interface BaselineEnvironment {
  node: string;
  python: string;
  sqlite: string;
  platform: string;
}

export interface BaselineContractHashes {
  features: string;
  cli: string;
  http: string;
  providers: string;
  database: string;
}

export interface BaselineReport {
  version: 1;
  commit: string;
  environment: BaselineEnvironment;
  contracts: BaselineContractHashes;
  checks: BaselineCheckResult[];
  passed: boolean;
}

export const BASELINE_CHECKS: readonly BaselineCheckDefinition[] = [
  ['typescript-tests', 'npm', ['test']],
  ['typescript-typecheck', 'npx', ['tsc', '--noEmit']],
  ['typescript-build', 'npm', ['run', 'build']],
  [
    'python-tests',
    'python3',
    ['-m', 'unittest', 'discover', '-s', 'training', '-p', 'test_*.py', '-v'],
  ],
  ['parity-tests', 'npx', ['vitest', 'run', 'test/parity-*.test.ts']],
] as const;

const repositoryRoot = resolve(fileURLToPath(new URL('../../', import.meta.url)));

export function redactEvidenceText(text: string): string {
  return text
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]')
    .replace(/\b(?:sk|ghp|github_pat|tvly|xox[baprs]|AIza)[-_][A-Za-z0-9_-]{16,}\b/g, '[REDACTED]')
    .replace(/(https?:\/\/)[^/@\s]+@/gi, '$1[REDACTED]@')
    .replace(
      /\b([A-Z0-9_]*(?:API_KEY|TOKEN|SECRET|PASSWORD)[A-Z0-9_]*)\s*[:=]\s*[^\s]+/gi,
      '$1=[REDACTED]',
    )
    .replace(
      /(?:10(?:\.\d{1,3}){3}|127(?:\.\d{1,3}){3}|192\.168(?:\.\d{1,3}){2}|172\.(?:1[6-9]|2\d|3[01])(?:\.\d{1,3}){2})/g,
      '[PRIVATE_IP]',
    )
    .replace(/::1|f[cd][a-f0-9]{2}:[a-f0-9:]+|fe80:[a-f0-9:]+/gi, '[PRIVATE_IP]')
    .replace(/-----BEGIN [A-Z ]+-----[\s\S]*?-----END [A-Z ]+-----/g, '[REDACTED PEM]');
}

function commandText(command: string, args: readonly string[]): string {
  return [command, ...args].join(' ');
}

function evidenceTail(result: BaselineCommandResult): string[] | undefined {
  const combined = [result.stdout ?? '', result.stderr ?? '', result.error?.message ?? '']
    .filter(Boolean)
    .join('\n');
  if (!combined) return undefined;
  const lines = redactEvidenceText(combined).replace(/\r/g, '').split('\n').slice(-40);
  return lines.length > 0 ? lines : undefined;
}

export function collectBaselineChecks(
  definitions: readonly BaselineCheckDefinition[] = BASELINE_CHECKS,
  runner: BaselineCommandRunner = runCommand,
  clock: () => number = Date.now,
): BaselineCheckResult[] {
  const checks: BaselineCheckResult[] = [];
  for (const [name, command, args] of definitions) {
    const startedAt = clock();
    let result: BaselineCommandResult;
    try {
      result = runner(command, args);
    } catch (error) {
      result = { status: 1, error: error instanceof Error ? error : new Error(String(error)) };
    }
    const durationMs = Math.max(0, clock() - startedAt);
    const outputTail = evidenceTail(result);
    checks.push({
      name,
      command: commandText(command, args),
      exitCode: result.status ?? 1,
      durationMs,
      ...(outputTail ? { outputTail } : {}),
    });
  }
  return checks;
}

export function buildBaselineReport(input: {
  commit: string;
  environment: BaselineEnvironment;
  contracts: BaselineContractHashes;
  checks: BaselineCheckResult[];
}): BaselineReport {
  return {
    version: 1,
    commit: input.commit,
    environment: input.environment,
    contracts: input.contracts,
    checks: input.checks,
    passed: input.checks.every((check) => check.exitCode === 0),
  };
}

function runCommand(command: string, args: readonly string[]): BaselineCommandResult {
  const result = spawnSync(command, [...args], {
    cwd: repositoryRoot,
    shell: false,
    encoding: 'utf8',
    maxBuffer: 10 * 1024 * 1024,
  });
  return {
    status: result.status,
    stdout: result.stdout,
    stderr: result.stderr,
    error: result.error,
  };
}

function requiredCommandOutput(command: string, args: readonly string[]): string {
  const result = runCommand(command, args);
  if (result.status !== 0) {
    throw new Error(`${commandText(command, args)} 失败: ${result.stderr || result.error?.message || ''}`);
  }
  return String(result.stdout || result.stderr || '').trim();
}

function sha256File(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

function environmentFingerprint(): BaselineEnvironment {
  const database = new Database(':memory:');
  try {
    const sqlite = String(
      (database.prepare('SELECT sqlite_version() AS version').get() as { version: string }).version,
    );
    return {
      node: process.version,
      python: requiredCommandOutput('python3', ['--version']).replace(/^Python\s+/, ''),
      sqlite,
      platform: process.platform,
    };
  } finally {
    database.close();
  }
}

function contractHashes(databaseManifestPath: string): BaselineContractHashes {
  const databaseManifest = JSON.parse(readFileSync(databaseManifestPath, 'utf8')) as {
    databaseSha256?: unknown;
  };
  if (
    typeof databaseManifest.databaseSha256 !== 'string' ||
    !/^[a-f0-9]{64}$/.test(databaseManifest.databaseSha256)
  ) {
    throw new Error('数据库 manifest 缺少有效的 databaseSha256');
  }

  return {
    features: sha256File(resolve(repositoryRoot, 'contracts/parity/features.json')),
    cli: sha256File(resolve(repositoryRoot, 'contracts/parity/cli-cases.json')),
    http: sha256File(resolve(repositoryRoot, 'contracts/parity/http-cases.json')),
    providers: sha256File(
      resolve(repositoryRoot, 'contracts/parity/provider-fixtures/manifest.json'),
    ),
    database: databaseManifest.databaseSha256,
  };
}

interface BaselineArgs {
  databaseManifest: string;
  out?: string;
}

function parseBaselineArgs(argv: string[]): BaselineArgs {
  let databaseManifest = '';
  let out: string | undefined;
  for (let index = 0; index < argv.length; index++) {
    const argument = argv[index];
    if (argument === '--db-manifest') databaseManifest = argv[++index] ?? '';
    else if (argument === '--out') out = argv[++index] ?? '';
    else throw new Error(`未知参数: ${argument}`);
  }
  if (!databaseManifest.trim()) throw new Error('缺少 --db-manifest <path>');
  if (out !== undefined && !out.trim()) throw new Error('--out 需要一个非空路径');
  return { databaseManifest: databaseManifest.trim(), ...(out ? { out: out.trim() } : {}) };
}

function main(): void {
  const args = parseBaselineArgs(process.argv.slice(2));
  const commit = requiredCommandOutput('git', [
    '-c',
    `safe.directory=${repositoryRoot}`,
    'rev-parse',
    'HEAD',
  ]);
  const checks = collectBaselineChecks(BASELINE_CHECKS, runCommand);
  const report = buildBaselineReport({
    commit,
    environment: environmentFingerprint(),
    contracts: contractHashes(resolve(repositoryRoot, args.databaseManifest)),
    checks,
  });
  const outputPath = resolve(
    repositoryRoot,
    args.out ?? `data/parity/baseline-${commit.slice(0, 12)}.json`,
  );
  mkdirSync(dirname(outputPath), { recursive: true });
  writeFileSync(outputPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  console.log(`A 基线报告: ${outputPath} (${report.passed ? 'PASS' : 'FAIL'})`);
  if (!report.passed) process.exitCode = 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
