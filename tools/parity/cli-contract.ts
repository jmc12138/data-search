import { readFileSync } from 'node:fs';
import { resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { z } from 'zod';

const NonEmptyString = z.string().trim().min(1);
const Role = z.enum(['normal', 'error-or-help']);
const ValueExpected = z.object({ value: z.record(z.unknown()) }).strict();
const ErrorExpected = z.object({ errorContains: NonEmptyString }).strict();

const ParserCase = z
  .object({
    id: NonEmptyString,
    featureId: NonEmptyString.regex(/^cli\./),
    role: Role,
    kind: z.literal('parser'),
    module: NonEmptyString,
    exportName: NonEmptyString,
    argv: z.array(z.string()),
    expected: z.union([ValueExpected, ErrorExpected]),
  })
  .strict();

const InspectionCase = z
  .object({
    id: NonEmptyString,
    featureId: NonEmptyString.regex(/^cli\./),
    role: Role,
    kind: z.literal('inspection'),
    source: NonEmptyString,
    contains: z.array(NonEmptyString).min(1),
    expected: z.object({ matched: z.literal(true) }).strict(),
  })
  .strict();

const CliCaseSchema = z.discriminatedUnion('kind', [ParserCase, InspectionCase]);

export type CliContractCase = z.infer<typeof CliCaseSchema>;
export type CliContractResult = CliContractCase['expected'];

const repositoryRoot = resolve(fileURLToPath(new URL('../../', import.meta.url)));
const defaultCasesPath = fileURLToPath(
  new URL('../../contracts/parity/cli-cases.json', import.meta.url),
);

function resolveRepositoryPath(relativePath: string): string {
  const absolutePath = resolve(repositoryRoot, relativePath);
  if (absolutePath !== repositoryRoot && !absolutePath.startsWith(`${repositoryRoot}${sep}`)) {
    throw new Error(`contract 路径越界: ${relativePath}`);
  }
  return absolutePath;
}

export function loadCliCases(path = defaultCasesPath): CliContractCase[] {
  const cases = z.array(CliCaseSchema).parse(JSON.parse(readFileSync(path, 'utf8')));
  const ids = new Set<string>();
  for (const contractCase of cases) {
    if (ids.has(contractCase.id)) throw new Error(`重复 CLI case ID: ${contractCase.id}`);
    ids.add(contractCase.id);
  }
  return cases;
}

export async function runCliCase(contractCase: CliContractCase): Promise<CliContractResult> {
  if (contractCase.kind === 'inspection') {
    const source = readFileSync(resolveRepositoryPath(contractCase.source), 'utf8');
    const missing = contractCase.contains.filter((text) => !source.includes(text));
    if (missing.length > 0) {
      throw new Error(`${contractCase.id} 缺少源码标记: ${missing.join(', ')}`);
    }
    return contractCase.expected;
  }

  const moduleUrl = pathToFileURL(resolveRepositoryPath(contractCase.module)).href;
  const imported = (await import(moduleUrl)) as Record<string, unknown>;
  const parser = imported[contractCase.exportName];
  if (typeof parser !== 'function') {
    throw new Error(`${contractCase.module} 未导出函数 ${contractCase.exportName}`);
  }

  if ('value' in contractCase.expected) {
    const value = await parser([...contractCase.argv]);
    return { value } as CliContractResult;
  }

  try {
    await parser([...contractCase.argv]);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (!message.includes(contractCase.expected.errorContains)) {
      throw new Error(
        `${contractCase.id} 错误不匹配: expected=${contractCase.expected.errorContains}, actual=${message}`,
      );
    }
    return contractCase.expected;
  }

  throw new Error(`${contractCase.id} 应失败但 parser 正常返回`);
}
