import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export function isMainModule(importMetaUrl: string, argv1 = process.argv[1]): boolean {
  return Boolean(argv1) && resolve(argv1) === fileURLToPath(importMetaUrl);
}
