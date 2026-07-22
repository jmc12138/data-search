import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';

export const EXPECTED_FEATURE_IDS = [
  'cli.search',
  'cli.crawl-urls',
  'cli.expand',
  'cli.focus-crawl',
  'cli.pipeline',
  'cli.report',
  'cli.extract',
  'cli.search-expand',
  'cli.score-candidates',
  'cli.dashboard',
  'cli.classify',
  'cli.compare-labels',
  'cli.dataset',
  'cli.probe',
  'ops.mig-check',
  'ops.backfill-domains',
  'ops.canon-categories',
  'ops.gen-seeds',
  'ops.domain-summaries',
  'ops.finalize-tmp',
  'http.dashboard',
  'http.openai.models',
  'http.openai.chat',
  'http.snapshot',
  'http.export',
  'http.search',
  'http.search.stream',
  'http.search.export',
  'http.search.stats',
  'http.search.reindex',
  'http.github.enrich',
  'http.github.read',
  'http.software.page',
  'http.protocol.page',
  'http.hardware.page',
  'http.domains',
  'http.timeseries',
  'http.domain-summary',
  'http.protocol-summary',
  'http.aggregator-summary',
  'task.crawl',
  'task.classify',
  'task.extract',
  'task.keyword-generate',
  'task.search-expand',
  'task.candidate-score',
  'task.github-enrich',
  'task.protocol-summarize',
  'task.aggregator-summarize',
  'task.domain-summarize',
  'task.index-rebuild',
  'training.dataset',
  'training.train',
  'training.evaluate',
  'training.predict',
  'training.serve',
  'training.smoke-data',
] as const;

const NonEmptyString = z.string().trim().min(1);
const Surface = z.enum(['cli', 'ops', 'http', 'task', 'training']);
const SideEffect = z.enum([
  'none',
  'network',
  'paid-api',
  'file-read',
  'file-write',
  'database-read',
  'database-write',
  'process',
]);

const FeatureSchema = z
  .object({
    id: NonEmptyString.regex(/^[a-z][a-z0-9.-]+$/),
    surface: Surface,
    legacyEntries: z.array(NonEmptyString).min(1),
    compatibility: z.enum(['exact', 'normalized', 'migration-only']),
    inputs: z.array(NonEmptyString),
    outputs: z.array(NonEmptyString),
    sideEffects: z.array(SideEffect).min(1),
    evidence: z.array(NonEmptyString).min(1),
  })
  .strict()
  .superRefine((feature, context) => {
    if (!feature.id.startsWith(`${feature.surface}.`)) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: `feature ID ${feature.id} 与 surface ${feature.surface} 不一致`,
        path: ['id'],
      });
    }
    if (feature.sideEffects.includes('none') && feature.sideEffects.length !== 1) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'sideEffects 为 none 时不能包含其他副作用',
        path: ['sideEffects'],
      });
    }
  });

export type Feature = z.infer<typeof FeatureSchema>;

const defaultMatrixPath = fileURLToPath(
  new URL('../../contracts/parity/features.json', import.meta.url),
);

export function loadFeatureMatrix(path = defaultMatrixPath): Feature[] {
  const features = z.array(FeatureSchema).parse(JSON.parse(readFileSync(path, 'utf8')));
  const seen = new Set<string>();
  const duplicates = new Set<string>();

  for (const feature of features) {
    if (seen.has(feature.id)) duplicates.add(feature.id);
    seen.add(feature.id);
  }

  if (duplicates.size > 0) {
    throw new Error(`重复 feature ID: ${[...duplicates].sort().join(', ')}`);
  }

  return features;
}

export function auditFeatureMatrix(features = loadFeatureMatrix()): void {
  const actual = new Set(features.map((feature) => feature.id));
  const expected = new Set<string>(EXPECTED_FEATURE_IDS);
  const missing = EXPECTED_FEATURE_IDS.filter((id) => !actual.has(id));
  const unexpected = [...actual].filter((id) => !expected.has(id)).sort();

  if (missing.length > 0 || unexpected.length > 0) {
    throw new Error(
      `功能矩阵不完整: missing=[${missing.join(', ')}], unexpected=[${unexpected.join(', ')}]`,
    );
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const features = loadFeatureMatrix();
  auditFeatureMatrix(features);
  console.log(`功能矩阵校验通过：${features.length} 项`);
}
