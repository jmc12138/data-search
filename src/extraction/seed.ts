import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { ENTITY_KINDS, type EntityKind } from './schema.js';
import type { EntitySeed } from './registry.js';

const SEED_PATH = join(dirname(fileURLToPath(import.meta.url)), 'known-entities.seed.json');

function isEntityKind(v: unknown): v is EntityKind {
  return typeof v === 'string' && (ENTITY_KINDS as readonly string[]).includes(v);
}

/** 读取并校验冷启动实体种子（KiwiSDR/OpenWebRX/…）。 */
export function loadEntitySeeds(path: string = SEED_PATH): EntitySeed[] {
  const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'));
  if (!Array.isArray(parsed)) throw new Error(`实体种子必须是数组: ${path}`);
  const out: EntitySeed[] = [];
  for (const item of parsed) {
    if (typeof item !== 'object' || item === null) continue;
    const rec = item as Record<string, unknown>;
    const canonical = rec.canonical;
    const kind = rec.kind;
    if (typeof canonical !== 'string' || !canonical.trim() || !isEntityKind(kind)) continue;
    out.push({
      canonical: canonical.trim(),
      kind,
      layer: typeof rec.layer === 'string' ? rec.layer : null,
      aliases: Array.isArray(rec.aliases) ? rec.aliases.filter((a): a is string => typeof a === 'string') : [],
      description: typeof rec.description === 'string' ? rec.description : null,
      homepage: typeof rec.homepage === 'string' ? rec.homepage : null,
      vendor_or_org: typeof rec.vendor_or_org === 'string' ? rec.vendor_or_org : null,
      favicon_hash: typeof rec.favicon_hash === 'string' ? rec.favicon_hash : null,
    });
  }
  return out;
}
