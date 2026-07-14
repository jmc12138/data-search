import { describe, expect, it } from 'vitest';
import {
  buildSchema,
  packChunks,
  splitUnits,
  type FTRow,
} from '../src/build-dataset.js';
import { LABEL_CONTRACT } from '../src/label-contract.js';
import {
  ASSET_TYPES,
  DISCOVERY_TYPES,
  LABEL_FIELDS,
  PAGE_ROLES,
} from '../src/taxonomy.js';

const fixture = LABEL_CONTRACT;

describe('shared label contract', () => {
  it('locks dimension order, null encoding, parents, and class order', () => {
    expect(LABEL_CONTRACT.dimensions).toEqual(LABEL_FIELDS);
    expect(LABEL_CONTRACT.null_value).toBe(-100);
    expect(LABEL_CONTRACT.boolean_classes).toEqual(['false', 'true']);
    expect(LABEL_CONTRACT.parents).toEqual({
      asset_type: 'is_asset',
      discovery_type: 'is_discovery',
    });
    expect(LABEL_CONTRACT.labels.asset_type.classes).toEqual(
      [...ASSET_TYPES].sort(),
    );
    expect(LABEL_CONTRACT.labels.discovery_type.classes).toEqual(
      [...DISCOVERY_TYPES].sort(),
    );
    expect(LABEL_CONTRACT.labels.role.classes).toEqual([...PAGE_ROLES].sort());
  });

  it('is the class-order source for generated label2id schemas', () => {
    const schema = buildSchema([] as FTRow[], {
      mode: 'bge-m3',
      budget: 8000,
      note: 'contract test',
    });
    expect(schema.labels).toEqual(LABEL_CONTRACT.labels);
  });
});

describe('shared chunking fixtures', () => {
  it.each(fixture.chunking.split_cases)(
    'splits and reconstructs "$text"',
    ({ text, units }) => {
      expect(splitUnits(text)).toEqual(units);
      expect(units.join('')).toBe(text);
    },
  );

  it.each(fixture.chunking.pack_cases)(
    'greedily packs "$text"',
    ({ text, budget, chunks }) => {
      const units = splitUnits(text);
      const result = packChunks(
        units,
        units.map((unit) => unit.length),
        budget,
        (unit) => [unit],
      );
      expect(result.chunks).toEqual(chunks);
      expect(result.chunks.join('')).toBe(text);
    },
  );
});
