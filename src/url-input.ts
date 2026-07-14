import { normalizeUrl } from './normalize.js';

function candidateUrl(line: string): string {
  const parts = line.split('\t').map((p) => p.trim()).filter(Boolean);
  return parts.find((p) => /^https?:\/\//i.test(p)) ?? '';
}

export function parseUrlsText(text: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const url = candidateUrl(line);
    if (!url) continue;
    const key = normalizeUrl(url);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(url);
  }
  return out;
}

export function readUrlsFile(urlsFile: string, fs: typeof import('node:fs')): string[] {
  return parseUrlsText(fs.readFileSync(urlsFile, 'utf8'));
}
