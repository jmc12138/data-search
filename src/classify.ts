import Database from 'better-sqlite3';
import pc from 'picocolors';
import { settings } from './config.js';
import {
  isLabelProvider,
  CONSENSUS_PROVIDER_NAMES,
  labelModel,
  usageBucketFor,
  parseJsonLoose,
  addUsage,
  tokenSnapshot,
  estimatedCostUsd,
  runConcurrent,
  MODEL_QWEN,
  type LabelModel,
  type LabelProvider,
} from './llm.js';
import { classifyPageViaQwen } from './classification/qwen-classifier.js';
import { ArgError, parseNonNegInt, parseRequiredString } from './args.js';
import { applySchema } from './storage/schema.js';
import {
  emptyPageLabel,
  type PageLabel,
} from './taxonomy.js';
import { isMainModule } from './main-module.js';
import { MIN_BODY_CHARS } from './runtime-constants.js';
import { rollupDomainLabels } from './classification/domain-rollup.js';
import {
  LabelRepository,
  type ClassificationPage,
} from './classification/label-repository.js';
import {
  CLASSIFICATION_SYSTEM_PROMPT,
  buildUserContent,
  fewShot,
  normalizeModelLabelOutput,
  parseModelLabelOutput,
  stripFences,
  type LinkInfo,
} from './classification/prompt.js';

export {
  CLASSIFICATION_SYSTEM_PROMPT,
  buildUserContent,
  normalizeModelLabelOutput,
};

type DB = InstanceType<typeof Database>;

interface Classified {
  label: PageLabel;
  rawJson: string;
}

async function classifyOne(row: ClassificationPage, text: string | null, lm: LabelModel, links?: LinkInfo): Promise<Classified | null> {
  const { text: raw, usage } = await lm.complete(
    CLASSIFICATION_SYSTEM_PROMPT,
    [...fewShot(), { role: 'user', content: buildUserContent(row.domain ?? '', row.title ?? '', text ?? '', links) }],
    lm.maxTokens,
  );
  addUsage(usageBucketFor(lm.provider), usage);
  if (!raw.trim()) return null;
  const parsed = parseModelLabelOutput(
    normalizeModelLabelOutput(parseJsonLoose(stripFences(raw))),
  );
  if (!parsed.success) {
    console.error(pc.yellow(`  ⚠ ${row.domain} 解析失败: ${parsed.error.issues[0]?.message}`));
    return null;
  }
  return { label: parsed.data, rawJson: raw };
}

/** qwen4b：调本地分类服务给单页打标（rawJson 存归一化后的标签 JSON）。 */
async function classifyOneQwen(row: ClassificationPage, text: string | null): Promise<Classified | null> {
  const label = await classifyPageViaQwen({ domain: row.domain, title: row.title, text });
  addUsage('qwen', undefined); // 本地推理无 token 计费，仅计调用数
  return { label, rawJson: JSON.stringify(label) };
}

export interface ClassifyArgs {
  limit: number;
  redo: boolean;
  concurrency: number | null;
  glmConcurrency: number | null;
  deepseekConcurrency: number | null;
  dryRun: boolean;
  random: boolean;
  rollupOnly: boolean;
  model: 'both' | LabelProvider;
  db: string;
}

function parseModel(value: string): 'both' | LabelProvider {
  if (value === 'both') return 'both';
  if (isLabelProvider(value)) return value;
  throw new ArgError(`--model 必须是 both、glm-5.2、deepseek-pro 或 qwen4b，收到: ${value}`);
}

export function parseClassifyArgs(argv: string[]): ClassifyArgs {
  const a: ClassifyArgs = {
    limit: 0,
    redo: false,
    concurrency: null,
    glmConcurrency: null,
    deepseekConcurrency: null,
    dryRun: false,
    random: false,
    rollupOnly: false,
    model: 'both',
    db: settings.DB_PATH,
  };
  for (let i = 0; i < argv.length; i++) {
    const t = argv[i];
    if (t === '--limit') a.limit = parseNonNegInt(argv[++i], '--limit');
    else if (t === '--redo') a.redo = true;
    else if (t === '--concurrency') a.concurrency = parseNonNegInt(argv[++i], '--concurrency');
    else if (t === '--glm-concurrency') a.glmConcurrency = parseNonNegInt(argv[++i], '--glm-concurrency');
    else if (t === '--deepseek-concurrency') a.deepseekConcurrency = parseNonNegInt(argv[++i], '--deepseek-concurrency');
    else if (t === '--dry-run') a.dryRun = true;
    else if (t === '--random') a.random = true;
    else if (t === '--rollup-only') a.rollupOnly = true;
    else if (t === '--model') a.model = parseModel(parseRequiredString(argv[++i], '--model'));
    else if (t === '--db') a.db = parseRequiredString(argv[++i], '--db');
  }
  for (const [name, concurrency] of [
    ['--concurrency', a.concurrency],
    ['--glm-concurrency', a.glmConcurrency],
    ['--deepseek-concurrency', a.deepseekConcurrency],
  ] as const) {
    if (concurrency !== null && concurrency < 1) throw new ArgError(`${name} 必须大于 0`);
  }
  return a;
}

function providersFor(model: ClassifyArgs['model']): LabelProvider[] {
  return model === 'both' ? [...CONSENSUS_PROVIDER_NAMES] : [model];
}

export function providerConcurrency(
  provider: LabelProvider,
  args: Pick<ClassifyArgs, 'concurrency' | 'glmConcurrency' | 'deepseekConcurrency'>,
): number {
  if (provider === 'glm-5.2') {
    return args.glmConcurrency ?? args.concurrency ?? settings.LABEL_CONCURRENCY['glm-5.2'];
  }
  if (provider === 'qwen4b') {
    return args.concurrency ?? settings.LABEL_CONCURRENCY['qwen4b'];
  }
  return args.deepseekConcurrency ?? args.concurrency ?? settings.LABEL_CONCURRENCY['deepseek-pro'];
}

async function runProvider(db: DB, provider: LabelProvider, args: ClassifyArgs): Promise<void> {
  const repository = new LabelRepository(db);
  const rows = repository.selectPages(provider, args);
  // qwen4b 走本地分类服务（encoder + 分类头），其余走 LLM 文本补全。
  const isQwen = provider === 'qwen4b';
  const lm = isQwen ? null : labelModel(provider);
  const modelId = isQwen ? MODEL_QWEN : lm!.model;
  const concurrency = providerConcurrency(provider, args);
  console.log(pc.cyan(`[classify] ${provider} 待分类 ${rows.length} 页 | 模型 ${modelId} | 并发 ${concurrency}${args.dryRun ? ' | DRY-RUN' : ''}`));
  if (!rows.length) return;

  const writeLabel = (
    row: ClassificationPage,
    label: PageLabel,
    rawJson: string,
  ): void => {
    if (!args.dryRun) {
      repository.saveLabel(row, provider, modelId, label, rawJson);
    }
  };

  const liveRows = rows.filter((r) => r.text_len >= MIN_BODY_CHARS);
  const emptyRows = rows.filter((r) => r.text_len < MIN_BODY_CHARS);
  let done = 0, ok = 0, fail = 0, empties = 0;
  for (const row of emptyRows) {
    const label = emptyPageLabel();
    writeLabel(row, label, JSON.stringify(label));
    done++; ok++; empties++;
    console.log(`  [${done}/${rows.length}] ${pc.gray('empty')} ${pc.dim(row.domain ?? '')}`);
  }

  await runConcurrent(
    liveRows.map((row) => async () => {
      // 惰性加载正文：内存峰值从 O(全部待分类页正文) 降为 O(并发数×单页)。
      const text = repository.textOf(row.url_hash);
      const classified = await (isQwen
        ? classifyOneQwen(row, text)
        : classifyOne(row, text, lm!, repository.linksFor(row.url_hash))
      ).catch((error) => {
        console.error(pc.red(`  ✗ ${row.domain}: ${(error as Error).message}`));
        return null;
      });
      done++;
      if (!classified) {
        fail++;
        return;
      }
      const { label, rawJson } = classified;
      ok++;
      writeLabel(row, label, rawJson);
      console.log(`  [${done}/${rows.length}] asset=${label.is_asset} discovery=${label.is_discovery} role=${label.role ?? '-'} ${pc.dim(row.domain ?? '')}`);
    }),
    concurrency,
  );
  console.log(pc.dim(`  ${provider}: 空页确定性标签 ${empties} 页（未耗 LLM）`));
  console.log(pc.cyan(`[classify] ${provider} 完成：成功 ${ok} / 失败 ${fail} / 共 ${done}`));
}

async function main(): Promise<void> {
  const args = parseClassifyArgs(process.argv.slice(2));
  const providers = providersFor(args.model);
  const db = new Database(args.db) as DB;
  applySchema(db);

  if (args.rollupOnly) {
    const n = rollupDomainLabels(db, providers);
    console.log(pc.cyan(`[classify] rollup 完成：${n} 个 provider/domain 写入 domain_labels`));
    db.close();
    return;
  }

  await Promise.all(providers.map((provider) => runProvider(db, provider, args)));
  const cost = estimatedCostUsd();
  const tok = tokenSnapshot();
  console.log(pc.dim(`tokens pro in/out=${tok.proIn}/${tok.proOut} | glm in/out=${tok.glmIn}/${tok.glmOut}(订阅) | qwen in/out=${tok.qwenIn}/${tok.qwenOut}(本地) | 估算成本 $${cost.pro.toFixed(4)}`));
  if (!args.dryRun) {
    const n = rollupDomainLabels(db, providers);
    console.log(pc.cyan(`[classify] rollup：${n} 个 provider/domain 写入 domain_labels`));
  }
  db.close();
}

if (isMainModule(import.meta.url)) {
  main().catch((e) => {
    if (e instanceof ArgError) console.error(pc.red(e.message));
    else console.error(pc.red(`致命错误: ${(e as Error).stack ?? e}`));
    process.exit(1);
  });
}
