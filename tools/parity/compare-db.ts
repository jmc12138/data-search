import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openSqliteConnection } from '../../next/src/infrastructure/sqlite/connection.js';
import { compareLegacySnapshotToNext } from '../../next/src/infrastructure/sqlite/legacy-migrator.js';

interface CompareDatabaseArgs {
  readonly legacy: string;
  readonly next: string;
  readonly out: string | null;
}

function parseArgs(argv: readonly string[]): CompareDatabaseArgs {
  let legacy = '';
  let next = '';
  let out: string | null = null;
  for (let index = 0; index < argv.length; index++) {
    const argument = argv[index];
    if (argument === '--legacy') legacy = argv[++index] ?? '';
    else if (argument === '--next') next = argv[++index] ?? '';
    else if (argument === '--out') out = argv[++index] ?? '';
    else throw new Error(`未知参数: ${argument}`);
  }
  if (!legacy.trim()) throw new Error('缺少 --legacy <A snapshot path>');
  if (!next.trim()) throw new Error('缺少 --next <B database path>');
  if (out !== null && !out.trim()) throw new Error('--out 路径不能为空');
  return Object.freeze({ legacy: legacy.trim(), next: next.trim(), out: out?.trim() ?? null });
}

function main(): void {
  const args = parseArgs(process.argv.slice(2));
  const target = openSqliteConnection({ filename: args.next, mode: 'read-only' });
  try {
    const comparison = compareLegacySnapshotToNext(args.legacy, target);
    const output = `${JSON.stringify(comparison, null, 2)}\n`;
    if (args.out === null) {
      process.stdout.write(output);
    } else {
      const outputPath = resolve(args.out);
      if (existsSync(outputPath)) throw new Error(`目标文件已存在: ${args.out}`);
      mkdirSync(dirname(outputPath), { recursive: true });
      writeFileSync(outputPath, output, { encoding: 'utf8', flag: 'wx' });
    }
    if (!comparison.equal) process.exitCode = 2;
  } finally {
    target.close();
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
