/** mulberry32 —— 确定性 PRNG（可复现划分）。 */
export function mulberry32(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Fisher-Yates 种子洗牌。 */
export function seededShuffle<T>(arr: readonly T[], rng: () => number): T[] {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

/**
 * Domain groups are indivisible, so exact stratification is not always possible.
 * Each of 128 deterministic shuffles runs a greedy search; the score weights
 * validation-size error twice and mean per-label error once. The best trial wins.
 */
export function groupedStratifiedSplit<T>(
  rows: readonly T[],
  groupFn: (r: T) => string,
  keyFn: (r: T) => string,
  valRatioPct: number,
  seed: number,
): { train: T[]; val: T[] } {
  if (!rows.length || valRatioPct <= 0) return { train: [...rows], val: [] };
  const ratio = Math.min(1, valRatioPct / 100);
  const groups = new Map<string, T[]>();
  const totalByKey = new Map<string, number>();
  for (const row of rows) {
    const group = groupFn(row);
    if (!groups.has(group)) groups.set(group, []);
    groups.get(group)!.push(row);
    const key = keyFn(row);
    totalByKey.set(key, (totalByKey.get(key) ?? 0) + 1);
  }
  if (groups.size <= 1) return { train: [...rows], val: [] };

  const entries = [...groups.entries()].map(([group, items]) => {
    const byKey = new Map<string, number>();
    for (const row of items) {
      const key = keyFn(row);
      byKey.set(key, (byKey.get(key) ?? 0) + 1);
    }
    return { group, items, byKey };
  });
  const score = (count: number, byKey: Map<string, number>): number => {
    const sizeError = Math.abs(count - rows.length * ratio) / rows.length;
    const labelError = [...totalByKey].reduce(
      (sum, [key, total]) => sum + Math.abs((byKey.get(key) ?? 0) - total * ratio) / total,
      0,
    ) / Math.max(1, totalByKey.size);
    return sizeError * 2 + labelError;
  };

  let best = new Set<string>();
  let bestScore = Number.POSITIVE_INFINITY;
  for (let trial = 0; trial < 128; trial++) {
    const selected = new Set<string>();
    const order = seededShuffle(entries, mulberry32(seed + trial));
    const selectedByKey = new Map<string, number>();
    let selectedCount = 0;
    for (const entry of order) {
      const before = score(selectedCount, selectedByKey);
      selectedCount += entry.items.length;
      for (const [key, count] of entry.byKey) {
        selectedByKey.set(key, (selectedByKey.get(key) ?? 0) + count);
      }
      if (score(selectedCount, selectedByKey) < before) {
        selected.add(entry.group);
      } else {
        selectedCount -= entry.items.length;
        for (const [key, count] of entry.byKey) {
          selectedByKey.set(key, (selectedByKey.get(key) ?? 0) - count);
        }
      }
    }
    if (selected.size === 0) {
      let candidate = entries[0];
      let candidateScore = Number.POSITIVE_INFINITY;
      for (const entry of entries) {
        const oneScore = score(entry.items.length, entry.byKey);
        if (oneScore < candidateScore) {
          candidate = entry;
          candidateScore = oneScore;
        }
      }
      selected.add(candidate.group);
      selectedCount = candidate.items.length;
      for (const [key, count] of candidate.byKey) selectedByKey.set(key, count);
    }
    if (selected.size === groups.size) {
      const removed = order[order.length - 1];
      selected.delete(removed.group);
      selectedCount -= removed.items.length;
      for (const [key, count] of removed.byKey) {
        selectedByKey.set(key, (selectedByKey.get(key) ?? 0) - count);
      }
    }
    const currentScore = score(selectedCount, selectedByKey);
    if (currentScore < bestScore) {
      best = selected;
      bestScore = currentScore;
    }
  }

  return {
    train: rows.filter((row) => !best.has(groupFn(row))),
    val: rows.filter((row) => best.has(groupFn(row))),
  };
}
