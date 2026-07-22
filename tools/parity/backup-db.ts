import { existsSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';

export async function backupDatabase(sourcePath: string, destinationPath: string): Promise<void> {
  const source = resolve(sourcePath);
  const destination = resolve(destinationPath);
  if (source === destination) throw new Error('源数据库与目标数据库不能相同');
  if (existsSync(destination)) throw new Error(`目标文件已存在: ${destinationPath}`);

  mkdirSync(dirname(destination), { recursive: true });
  const database = new Database(source, { readonly: true, fileMustExist: true });
  try {
    await database.backup(destination, { progress: () => 100 });
  } finally {
    database.close();
  }

  const snapshot = new Database(destination, { readonly: true, fileMustExist: true });
  try {
    const integrity = snapshot.pragma('integrity_check', { simple: true });
    if (integrity !== 'ok') throw new Error(`SQLite 备份完整性检查失败: ${String(integrity)}`);
  } finally {
    snapshot.close();
  }
}

interface BackupArgs {
  source: string;
  out: string;
}

function parseBackupArgs(argv: string[]): BackupArgs {
  let source = '';
  let out = '';
  for (let index = 0; index < argv.length; index++) {
    const argument = argv[index];
    if (argument === '--source') source = argv[++index] ?? '';
    else if (argument === '--out') out = argv[++index] ?? '';
    else throw new Error(`未知参数: ${argument}`);
  }
  if (!source.trim()) throw new Error('缺少 --source <path>');
  if (!out.trim()) throw new Error('缺少 --out <path>');
  return { source: source.trim(), out: out.trim() };
}

async function main(): Promise<void> {
  const args = parseBackupArgs(process.argv.slice(2));
  await backupDatabase(args.source, args.out);
  console.log(`SQLite online backup 完成: ${args.out}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
