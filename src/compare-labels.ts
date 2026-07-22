import Database from 'better-sqlite3';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import pc from 'picocolors';
import { settings } from './config.js';
import { LABEL_FIELDS, normalizeEntityName, type LabelField } from './taxonomy.js';
import { ArgError, parseRequiredString } from './args.js';
import { applySchema } from './storage/schema.js';
import { isMainModule } from './main-module.js';
import { MIN_BODY_CHARS } from './runtime-constants.js';

interface LabelSide {
  is_asset: boolean;
  asset_type: string | null;
  is_discovery: boolean;
  discovery_type: string | null;
  role: string | null;
  entity_name: string | null;
  evidence: string;
}

export interface ComparisonRow {
  url_hash: string;
  url: string;
  title: string;
  text: string;
  glm: LabelSide | null;
  deepseek: LabelSide | null;
}

interface FieldStat {
  equal: number;
  total: number;
  rate: number;
}

interface CoverageStats {
  input_total: number;
  fetch_ok: number;
  classifiable_body: number;
  short_body: number;
  skipped: number;
}

export interface ComparisonReport {
  generated_at: string;
  coverage: CoverageStats;
  pages_total: number;
  glm_labeled: number;
  deepseek_labeled: number;
  paired: number;
  missing_glm: number;
  missing_deepseek: number;
  fields: Record<LabelField, FieldStat>;
  exact_five: FieldStat;
  entity_name: FieldStat;
  top_conflicts: Array<{ field: LabelField; glm: string; deepseek: string; count: number }>;
  examples: Array<{
    url: string;
    title: string;
    glm: LabelSide;
    deepseek: LabelSide;
    summary: string;
  }>;
}

function rate(equal: number, total: number): number {
  return total ? equal / total : 0;
}

function value(v: unknown): string {
  if (v === null || v === undefined || v === '') return 'null';
  return String(v);
}

export { normalizeEntityName } from './taxonomy.js';

export function compareRows(
  rows: readonly ComparisonRow[],
  exampleLimit = 20,
  coverage?: CoverageStats,
): ComparisonReport {
  const glmLabeled = rows.filter((r) => r.glm).length;
  const deepseekLabeled = rows.filter((r) => r.deepseek).length;
  const paired = rows.filter((r): r is ComparisonRow & { glm: LabelSide; deepseek: LabelSide } => Boolean(r.glm && r.deepseek));
  const fields = Object.fromEntries(
    LABEL_FIELDS.map((field) => {
      const equal = paired.filter((r) => r.glm[field] === r.deepseek[field]).length;
      return [field, { equal, total: paired.length, rate: rate(equal, paired.length) }];
    }),
  ) as Record<LabelField, FieldStat>;
  const exact = paired.filter((r) => LABEL_FIELDS.every((field) => r.glm[field] === r.deepseek[field])).length;
  const entityEqual = paired.filter((r) => normalizeEntityName(r.glm.entity_name) === normalizeEntityName(r.deepseek.entity_name)).length;

  const conflictMap = new Map<string, number>();
  for (const r of paired) {
    for (const field of LABEL_FIELDS) {
      if (r.glm[field] === r.deepseek[field]) continue;
      const key = `${field}\u0000${value(r.glm[field])}\u0000${value(r.deepseek[field])}`;
      conflictMap.set(key, (conflictMap.get(key) ?? 0) + 1);
    }
  }
  const topConflicts = [...conflictMap.entries()]
    .map(([key, count]) => {
      const [field, glm, deepseek] = key.split('\u0000');
      return { field: field as LabelField, glm, deepseek, count };
    })
    .sort((a, b) => b.count - a.count || a.field.localeCompare(b.field))
    .slice(0, 20);

  const examples = paired
    .filter((r) => !LABEL_FIELDS.every((field) => r.glm[field] === r.deepseek[field])
      || normalizeEntityName(r.glm.entity_name) !== normalizeEntityName(r.deepseek.entity_name))
    .slice(0, exampleLimit)
    .map((r) => ({
      url: r.url,
      title: r.title,
      glm: r.glm,
      deepseek: r.deepseek,
      summary: (r.text || r.glm.evidence || r.deepseek.evidence)
        .replace(/\s+/g, ' ')
        .slice(0, 300)
        .trim(),
    }));

  return {
    generated_at: new Date().toISOString(),
    coverage: coverage ?? {
      input_total: rows.length,
      fetch_ok: rows.length,
      classifiable_body: rows.length,
      short_body: 0,
      skipped: 0,
    },
    pages_total: rows.length,
    glm_labeled: glmLabeled,
    deepseek_labeled: deepseekLabeled,
    paired: paired.length,
    missing_glm: rows.length - glmLabeled,
    missing_deepseek: rows.length - deepseekLabeled,
    fields,
    exact_five: { equal: exact, total: paired.length, rate: rate(exact, paired.length) },
    entity_name: { equal: entityEqual, total: paired.length, rate: rate(entityEqual, paired.length) },
    top_conflicts: topConflicts,
    examples,
  };
}

function pct(v: number): string {
  return `${(v * 100).toFixed(2)}%`;
}

export function reportMarkdown(r: ComparisonReport): string {
  const fieldLines = LABEL_FIELDS.map((field) =>
    `| ${field} | ${r.fields[field].equal}/${r.fields[field].total} | ${pct(r.fields[field].rate)} |`,
  ).join('\n');
  const conflicts = r.top_conflicts.length
    ? r.top_conflicts.map((c) => `| ${c.field} | ${c.glm} | ${c.deepseek} | ${c.count} |`).join('\n')
    : '| - | - | - | 0 |';
  const examples = r.examples.length
    ? r.examples.map((e, i) => `### ${i + 1}. ${e.title || '(无标题)'}

- URL: ${e.url}
- GLM: \`${JSON.stringify(e.glm)}\`
- DeepSeek: \`${JSON.stringify(e.deepseek)}\`
- 页面证据/摘要: ${e.summary || '(无正文)'}
`).join('\n')
    : '五个分类字段与规范化 entity_name 均无分歧样例。';

  const weaker = LABEL_FIELDS
    .map((field) => ({ field, rate: r.fields[field].rate }))
    .sort((a, b) => a.rate - b.rate)[0];
  return `# GLM 与 DeepSeek Pro 网页标签对比

生成时间：${r.generated_at}

## 覆盖情况

- 输入 URL 总数：${r.coverage.input_total}
- 抓取状态成功：${r.coverage.fetch_ok}
- 正文可供模型判断（≥80 字符）：${r.coverage.classifiable_body}
- 抓取成功但正文过短：${r.coverage.short_body}
- 抓取失败/跳过：${r.coverage.skipped}
- 本报告语义比较池：${r.pages_total}
- GLM 已打标：${r.glm_labeled}
- DeepSeek Pro 已打标：${r.deepseek_labeled}
- 两边都有结果：${r.paired}
- 缺失 GLM：${r.missing_glm}
- 缺失 DeepSeek Pro：${r.missing_deepseek}

## 一致率

| 字段 | 一致数/配对数 | 一致率 |
|---|---:|---:|
${fieldLines}
| 五字段完全一致 | ${r.exact_five.equal}/${r.exact_five.total} | ${pct(r.exact_five.rate)} |
| entity_name（规范化） | ${r.entity_name.equal}/${r.entity_name.total} | ${pct(r.entity_name.rate)} |

## 主要冲突组合

| 字段 | GLM | DeepSeek Pro | 数量 |
|---|---|---|---:|
${conflicts}

## 文字结论

- 两模型五字段完全一致率为 ${pct(r.exact_five.rate)}。
- 当前一致率最低的字段是 \`${weaker?.field ?? '-'}\`（${pct(weaker?.rate ?? 0)}），应优先复核其 prompt 边界和训练样本。
- entity_name 使用 NFKC、忽略大小写/空白/标点后比较，一致率为 ${pct(r.entity_name.rate)}。
- 一致率只计算正文可供模型判断且两边都有真实标签的页面；短页、空页和抓取失败页的确定性标签不进入分母。

## 典型分歧页面

${examples}
`;
}

function loadRows(db: InstanceType<typeof Database>): ComparisonRow[] {
  interface Raw {
    url_hash: string;
    url: string;
    title: string | null;
    text: string | null;
    g_is_asset: number | null;
    g_asset_type: string | null;
    g_is_discovery: number | null;
    g_discovery_type: string | null;
    g_role: string | null;
    g_entity_name: string | null;
    g_evidence: string | null;
    d_is_asset: number | null;
    d_asset_type: string | null;
    d_is_discovery: number | null;
    d_discovery_type: string | null;
    d_role: string | null;
    d_entity_name: string | null;
    d_evidence: string | null;
  }
  const raw = db.prepare(
    `SELECT p.url_hash, p.url, p.title, p.text,
            g.is_asset g_is_asset, g.asset_type g_asset_type, g.is_discovery g_is_discovery,
            g.discovery_type g_discovery_type, g.role g_role, g.entity_name g_entity_name, g.evidence g_evidence,
            d.is_asset d_is_asset, d.asset_type d_asset_type, d.is_discovery d_is_discovery,
            d.discovery_type d_discovery_type, d.role d_role, d.entity_name d_entity_name, d.evidence d_evidence
     FROM pages p
     LEFT JOIN page_labels g ON g.url_hash=p.url_hash AND g.provider='glm-5.2'
     LEFT JOIN page_labels d ON d.url_hash=p.url_hash AND d.provider='deepseek-pro'
     WHERE p.status='ok'
     ORDER BY p.url_hash`,
  ).all() as Raw[];
  const side = (x: Raw, prefix: 'g' | 'd'): LabelSide | null => {
    const isAsset = prefix === 'g' ? x.g_is_asset : x.d_is_asset;
    if (isAsset === null) return null;
    return {
      is_asset: Boolean(isAsset),
      asset_type: prefix === 'g' ? x.g_asset_type : x.d_asset_type,
      is_discovery: Boolean(prefix === 'g' ? x.g_is_discovery : x.d_is_discovery),
      discovery_type: prefix === 'g' ? x.g_discovery_type : x.d_discovery_type,
      role: prefix === 'g' ? x.g_role : x.d_role,
      entity_name: prefix === 'g' ? x.g_entity_name : x.d_entity_name,
      evidence: (prefix === 'g' ? x.g_evidence : x.d_evidence) ?? '',
    };
  };
  return raw
    .map((x) => ({
      url_hash: x.url_hash,
      url: x.url,
      title: x.title ?? '',
      text: x.text ?? '',
      glm: side(x, 'g'),
      deepseek: side(x, 'd'),
    }))
    .filter((row) => row.text.replace(/\s+/g, ' ').trim().length >= MIN_BODY_CHARS);
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  let dbPath: string = settings.DB_PATH;
  let mdPath = 'docs/双模型标签对比.md';
  let jsonPath = 'docs/双模型标签对比.json';
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--db') dbPath = parseRequiredString(args[++i], '--db');
    else if (args[i] === '--md') mdPath = parseRequiredString(args[++i], '--md');
    else if (args[i] === '--json') jsonPath = parseRequiredString(args[++i], '--json');
    else throw new ArgError(`未知参数: ${args[i]}`);
  }
  const db = new Database(dbPath);
  applySchema(db, { readOnly: true });
  interface CoverageRaw {
    status: string;
    text: string | null;
  }
  const allPages = db.prepare('SELECT status, text FROM pages').all() as CoverageRaw[];
  const fetchOk = allPages.filter((row) => row.status === 'ok');
  const classifiable = fetchOk.filter(
    (row) => (row.text ?? '').replace(/\s+/g, ' ').trim().length >= MIN_BODY_CHARS,
  ).length;
  const report = compareRows(loadRows(db), 20, {
    input_total: allPages.length,
    fetch_ok: fetchOk.length,
    classifiable_body: classifiable,
    short_body: fetchOk.length - classifiable,
    skipped: allPages.length - fetchOk.length,
  });
  db.close();
  mkdirSync(dirname(resolve(mdPath)), { recursive: true });
  mkdirSync(dirname(resolve(jsonPath)), { recursive: true });
  writeFileSync(jsonPath, JSON.stringify(report, null, 2) + '\n', 'utf8');
  writeFileSync(mdPath, `${reportMarkdown(report).trimEnd()}\n`, 'utf8');
  console.log(pc.green(`[compare-labels] paired=${report.paired} exact=${pct(report.exact_five.rate)} → ${mdPath}`));
}

if (isMainModule(import.meta.url)) {
  main().catch((e) => {
    console.error(pc.red(e instanceof Error ? e.message : String(e)));
    process.exit(1);
  });
}
