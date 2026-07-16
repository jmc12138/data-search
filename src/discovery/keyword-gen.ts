import type { EntityKind } from '../extraction/schema.js';

/** 值得据以搜索的实体类别（软件/实现/产品/服务/协议才产生新关键词；组织/硬件噪声大，跳过）。 */
const SEARCHABLE_KINDS: ReadonlySet<EntityKind> = new Set<EntityKind>([
  'software',
  'implementation',
  'product',
  'service',
  'protocol',
]);

export interface CreatedEntity {
  canonical: string;
  kind: EntityKind;
}

/**
 * 由"新发现的实体"生成搜索关键词（线2出口A）。
 * 只对可搜索类别产生：实体名本身 + 一个"找活体实例/目录"的变体，控量避免关键词爆炸。
 */
export function keywordsForEntity(e: CreatedEntity): string[] {
  const name = e.canonical.trim();
  if (!name || !SEARCHABLE_KINDS.has(e.kind)) return [];
  return [name, `${name} online`];
}

/** 批量：多实体去重后的关键词列表。 */
export function keywordsForEntities(entities: CreatedEntity[]): string[] {
  const out = new Set<string>();
  for (const e of entities) for (const kw of keywordsForEntity(e)) out.add(kw);
  return [...out];
}
