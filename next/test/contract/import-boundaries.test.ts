import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { IMPORT_RULES } from '../../src/architecture.js';

const repositoryRoot = resolve(fileURLToPath(new URL('../../../', import.meta.url)));
const nextSourceRoot = join(repositoryRoot, 'next', 'src');
const legacySourceRoot = join(repositoryRoot, IMPORT_RULES.legacySourceRoot);

interface SourceFileInput {
  path: string;
  source: string;
}

function sourceFiles(directory: string): SourceFileInput[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return sourceFiles(path);
    if (!entry.isFile() || !entry.name.endsWith('.ts')) return [];
    return [{ path, source: readFileSync(path, 'utf8') }];
  });
}

function importSpecifiers(source: string, filePath: string): string[] {
  const parsed = ts.createSourceFile(filePath, source, ts.ScriptTarget.Latest, true);
  const specifiers: string[] = [];
  const visit = (node: ts.Node): void => {
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      specifiers.push(node.moduleSpecifier.text);
    }
    if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      node.arguments.length === 1 &&
      ts.isStringLiteral(node.arguments[0])
    ) {
      specifiers.push(node.arguments[0].text);
    }
    ts.forEachChild(node, visit);
  };
  visit(parsed);
  return specifiers;
}

function inside(path: string, root: string): boolean {
  return path === root || path.startsWith(`${root}${sep}`);
}

function nextLayer(path: string): string | null {
  if (!inside(path, nextSourceRoot)) return null;
  const layer = relative(nextSourceRoot, path).split(sep)[0];
  return layer && !layer.includes('.') ? layer : null;
}

function boundaryViolations(files: SourceFileInput[]): string[] {
  const violations: string[] = [];
  for (const file of files) {
    const sourceLayer = nextLayer(file.path);
    for (const specifier of importSpecifiers(file.source, file.path)) {
      if (!specifier.startsWith('.')) continue;
      const target = resolve(dirname(file.path), specifier);
      if (inside(target, legacySourceRoot)) {
        violations.push(`${relative(repositoryRoot, file.path)} -> ${specifier}: 禁止导入 Legacy A`);
        continue;
      }
      const targetLayer = nextLayer(target);
      if (
        sourceLayer === 'domain' &&
        targetLayer &&
        IMPORT_RULES.domainForbiddenLayers.includes(targetLayer)
      ) {
        violations.push(`${relative(repositoryRoot, file.path)} -> ${specifier}: domain 反向依赖`);
      }
      if (
        sourceLayer === 'application' &&
        targetLayer &&
        IMPORT_RULES.applicationForbiddenLayers.includes(targetLayer)
      ) {
        violations.push(`${relative(repositoryRoot, file.path)} -> ${specifier}: application 依赖具体 adapter`);
      }
    }
  }
  return violations;
}

describe('B import boundaries', () => {
  it('当前 next/src 没有跨层违规', () => {
    expect(boundaryViolations(sourceFiles(nextSourceRoot))).toEqual([]);
  });

  it('能识别 Legacy A、domain 反向依赖和 application adapter 依赖', () => {
    const files: SourceFileInput[] = [
      {
        path: join(nextSourceRoot, 'domain', 'bad-legacy.ts'),
        source: "import '../../../src/config.js';",
      },
      {
        path: join(nextSourceRoot, 'domain', 'bad-application.ts'),
        source: "export { value } from '../application/service.js';",
      },
      {
        path: join(nextSourceRoot, 'application', 'bad-adapter.ts'),
        source: "const adapter = import('../infrastructure/sqlite/adapter.js');",
      },
    ];

    expect(boundaryViolations(files)).toEqual([
      expect.stringContaining('禁止导入 Legacy A'),
      expect.stringContaining('domain 反向依赖'),
      expect.stringContaining('application 依赖具体 adapter'),
    ]);
  });
});
