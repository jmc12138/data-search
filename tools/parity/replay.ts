import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';

export const REPLAY_PROVIDERS = ['http', 'llm', 'search', 'github', 'qwen'] as const;
export const REPLAY_SCENARIOS = [
  'success',
  'rate-limit',
  'server-error',
  'timeout',
  'malformed-json',
] as const;

const NonEmptyString = z.string().trim().min(1);
const RequestSignatureSchema = z
  .object({
    method: NonEmptyString.regex(/^[A-Z]+$/),
    url: NonEmptyString.url(),
    bodySha256: z.string().regex(/^[a-f0-9]{64}$/),
  })
  .strict();

const ReplayFixtureSchema = z
  .object({
    id: NonEmptyString,
    provider: z.enum(REPLAY_PROVIDERS),
    scenario: z.enum(REPLAY_SCENARIOS),
    request: RequestSignatureSchema,
    response: z
      .object({
        status: z.number().int().min(100).max(599),
        headers: z.record(z.string()),
        bodyText: z.string(),
        delayMs: z.number().int().min(0).max(60_000),
      })
      .strict(),
  })
  .strict()
  .superRefine((fixture, context) => {
    const url = new URL(fixture.request.url);
    if (!url.hostname.endsWith('.test')) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['request', 'url'],
        message: 'fixture URL 必须使用 .test 域名',
      });
    }
    if (fixture.id !== `${fixture.provider}.${fixture.scenario}`) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['id'],
        message: 'fixture ID 必须是 <provider>.<scenario>',
      });
    }
  });

export type RequestSignature = z.infer<typeof RequestSignatureSchema>;
export type ReplayFixture = z.infer<typeof ReplayFixtureSchema>;

export interface FixtureSecretFinding {
  path: string;
  reason: string;
}

const defaultManifestPath = fileURLToPath(
  new URL('../../contracts/parity/provider-fixtures/manifest.json', import.meta.url),
);

function isSensitiveName(name: string): boolean {
  const normalized = name.toLowerCase().replace(/[^a-z0-9]+/g, '_');
  return /(^|_)(authorization|proxy_authorization|cookie|set_cookie|api_key|apikey|access_token|token|client_secret|secret|password)($|_)/.test(
    normalized,
  );
}

function valueReasons(value: string): string[] {
  const reasons: string[] = [];
  if (/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/i.test(value)) reasons.push('Bearer token');
  if (/-----BEGIN [A-Z ]*(?:PRIVATE KEY|CERTIFICATE)-----/i.test(value)) reasons.push('PEM 标记');
  if (
    /(?:^|[^\d])(?:10(?:\.\d{1,3}){3}|127(?:\.\d{1,3}){3}|192\.168(?:\.\d{1,3}){2}|172\.(?:1[6-9]|2\d|3[01])(?:\.\d{1,3}){2})(?:[^\d]|$)/.test(
      value,
    ) || /(?:^|[^a-f0-9])(?:::1|f[cd][a-f0-9]{2}:|fe80:)/i.test(value)
  ) {
    reasons.push('私网 IP');
  }
  if (/\b(?:sk|ghp|github_pat|tvly|xox[baprs]|AIza)[-_][A-Za-z0-9_-]{16,}\b/.test(value)) {
    reasons.push('疑似 API key');
  }
  return reasons;
}

export function scanFixtureSecrets(value: unknown): FixtureSecretFinding[] {
  const findings: FixtureSecretFinding[] = [];

  const visit = (current: unknown, path: string): void => {
    if (typeof current === 'string') {
      for (const reason of valueReasons(current)) findings.push({ path, reason });
      return;
    }
    if (Array.isArray(current)) {
      current.forEach((item, index) => visit(item, `${path}[${index}]`));
      return;
    }
    if (!current || typeof current !== 'object') return;
    for (const [key, child] of Object.entries(current)) {
      const childPath = path ? `${path}.${key}` : key;
      if (isSensitiveName(key)) findings.push({ path: childPath, reason: '敏感字段名' });
      visit(child, childPath);
    }
  };

  visit(value, '$');
  return findings;
}

function signatureKey(signature: RequestSignature): string {
  return `${signature.method}\0${signature.url}\0${signature.bodySha256}`;
}

export function loadReplayFixtures(path = defaultManifestPath): ReplayFixture[] {
  const fixtures = z.array(ReplayFixtureSchema).parse(JSON.parse(readFileSync(path, 'utf8')));
  const secretFindings = scanFixtureSecrets(fixtures);
  if (secretFindings.length > 0) {
    throw new Error(
      `provider fixture 包含敏感内容: ${secretFindings.map((item) => `${item.path}(${item.reason})`).join(', ')}`,
    );
  }

  const ids = new Set<string>();
  const signatures = new Set<string>();
  for (const fixture of fixtures) {
    if (ids.has(fixture.id)) throw new Error(`重复 replay fixture ID: ${fixture.id}`);
    ids.add(fixture.id);
    const key = signatureKey(fixture.request);
    if (signatures.has(key)) throw new Error(`重复 replay request signature: ${fixture.id}`);
    signatures.add(key);
  }
  return fixtures;
}

function sanitizeStructuredValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sanitizeStructuredValue);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .filter(([key]) => !isSensitiveName(key))
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, child]) => [key, sanitizeStructuredValue(child)]),
  );
}

function normalizeUrl(rawUrl: string): string {
  const url = new URL(rawUrl);
  url.username = '';
  url.password = '';
  url.hash = '';
  const query = [...url.searchParams.entries()]
    .filter(([key]) => !isSensitiveName(key))
    .sort(([leftKey, leftValue], [rightKey, rightValue]) =>
      leftKey === rightKey ? leftValue.localeCompare(rightValue) : leftKey.localeCompare(rightKey),
    );
  url.search = '';
  for (const [key, value] of query) url.searchParams.append(key, value);
  return url.toString();
}

function normalizeBody(body: string): string {
  if (!body) return '';
  try {
    return JSON.stringify(sanitizeStructuredValue(JSON.parse(body)));
  } catch {
    return body;
  }
}

export async function requestSignature(
  method: string,
  url: string,
  body: string,
): Promise<RequestSignature> {
  const normalizedBody = normalizeBody(body);
  return {
    method: method.toUpperCase(),
    url: normalizeUrl(url),
    bodySha256: createHash('sha256').update(normalizedBody, 'utf8').digest('hex'),
  };
}

function abortReason(signal: AbortSignal): Error {
  return signal.reason instanceof Error
    ? signal.reason
    : new DOMException('The operation was aborted.', 'AbortError');
}

async function abortableDelay(delayMs: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) throw abortReason(signal);
  if (delayMs === 0) return;
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, delayMs);
    const onAbort = (): void => {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      reject(abortReason(signal));
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

export function createReplayFetch(fixtures: ReplayFixture[]): typeof fetch {
  const fixtureBySignature = new Map(
    fixtures.map((fixture) => [signatureKey(fixture.request), fixture] as const),
  );

  return (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const request = new Request(input, init);
    const body = request.method === 'GET' || request.method === 'HEAD' ? '' : await request.clone().text();
    const signature = await requestSignature(request.method, request.url, body);
    const fixture = fixtureBySignature.get(signatureKey(signature));
    if (!fixture) {
      throw new Error(
        `没有 replay fixture: ${signature.method} ${signature.url} ${signature.bodySha256}`,
      );
    }
    await abortableDelay(fixture.response.delayMs, request.signal);
    return new Response(fixture.response.bodyText, {
      status: fixture.response.status,
      headers: fixture.response.headers,
    });
  }) as typeof fetch;
}
