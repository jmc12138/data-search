import { readFileSync } from 'node:fs';
import type { IncomingHttpHeaders } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { fileURLToPath } from 'node:url';
import { Readable } from 'node:stream';
import Database from 'better-sqlite3';
import { z } from 'zod';
import { ensureAggregatorSummaryTable } from '../../src/aggregator/summary.js';
import { settings } from '../../src/config.js';
import { ensureDomainSummaryTable } from '../../src/domain-summaries.js';
import { ensureGithubTable } from '../../src/github/enrich.js';
import { ensureSpendTable } from '../../src/llm/budget.js';
import { ensureProtocolTable } from '../../src/protocol/summary.js';
import { handleRequest } from '../../src/server.js';
import { applySchema } from '../../src/storage/schema.js';

const NonEmptyString = z.string().trim().min(1);
const CommonExpected = {
  status: z.number().int().min(100).max(599),
  contentType: NonEmptyString,
};
const JsonExpected = z
  .object({ ...CommonExpected, jsonKeys: z.array(NonEmptyString) })
  .strict();
const TextExpected = z
  .object({ ...CommonExpected, bodyContains: z.array(NonEmptyString).min(1) })
  .strict();
const SseExpected = z
  .object({ ...CommonExpected, events: z.array(NonEmptyString).min(1) })
  .strict();

const HttpCaseSchema = z
  .object({
    id: NonEmptyString,
    featureId: NonEmptyString.regex(/^http\./),
    method: z.enum(['GET', 'POST']),
    path: NonEmptyString.regex(/^\//),
    body: z.string().optional(),
    expected: z.union([JsonExpected, TextExpected, SseExpected]),
  })
  .strict();

export type HttpContractCase = z.infer<typeof HttpCaseSchema>;
export type HttpContractResult = HttpContractCase['expected'];

const defaultCasesPath = fileURLToPath(
  new URL('../../contracts/parity/http-cases.json', import.meta.url),
);

class ContractRequest extends Readable {
  readonly headers: IncomingHttpHeaders = {};
  private delivered = false;

  constructor(
    readonly method: string,
    readonly url: string,
    private readonly requestBody: string | undefined,
  ) {
    super();
  }

  override _read(): void {
    if (this.delivered) return;
    this.delivered = true;
    if (this.requestBody !== undefined) this.push(this.requestBody);
    this.push(null);
  }
}

class ContractResponse {
  status = 0;
  readonly headers: Record<string, unknown> = {};
  readonly chunks: Buffer[] = [];
  readonly done: Promise<void>;
  private finish!: () => void;
  private ended = false;

  constructor(readonly req: IncomingMessage) {
    this.done = new Promise((resolve) => {
      this.finish = resolve;
    });
  }

  writeHead(status: number, headers: Record<string, unknown> = {}): this {
    this.status = status;
    for (const [name, value] of Object.entries(headers)) this.headers[name.toLowerCase()] = value;
    return this;
  }

  write(chunk: unknown): boolean {
    this.chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
    return true;
  }

  end(chunk?: unknown): this {
    if (chunk !== undefined) this.write(chunk);
    if (!this.ended) {
      this.ended = true;
      this.finish();
    }
    return this;
  }

  body(): string {
    return Buffer.concat(this.chunks).toString('utf8');
  }
}

export function loadHttpCases(path = defaultCasesPath): HttpContractCase[] {
  const cases = z.array(HttpCaseSchema).parse(JSON.parse(readFileSync(path, 'utf8')));
  const ids = new Set<string>();
  for (const contractCase of cases) {
    if (ids.has(contractCase.id)) throw new Error(`重复 HTTP case ID: ${contractCase.id}`);
    ids.add(contractCase.id);
  }
  return cases;
}

export function extractHttpRoutes(source: string): string[] {
  const routes = new Set<string>();
  for (const line of source.split(/\r?\n/)) {
    const branch = /if\s*\(method === '(GET|POST)' && (.+)\)\s*\{/.exec(line);
    if (!branch) continue;
    for (const match of branch[2].matchAll(/url\.pathname === '([^']+)'/g)) {
      routes.add(`${branch[1]} ${match[1]}`);
    }
  }
  return [...routes].sort();
}

function contentType(response: ContractResponse): string {
  return String(response.headers['content-type'] ?? '')
    .split(';', 1)[0]
    .trim()
    .toLowerCase();
}

async function waitForResponse(response: ContractResponse, caseId: string): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      response.done,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${caseId} 响应超时`)), 2000);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function runHttpCase(contractCase: HttpContractCase): Promise<HttpContractResult> {
  const db = new Database(':memory:');
  applySchema(db);
  ensureGithubTable(db);
  ensureProtocolTable(db);
  ensureAggregatorSummaryTable(db);
  ensureDomainSummaryTable(db);
  ensureSpendTable(db);

  const previousAdminToken = settings.ADMIN_TOKEN;
  settings.ADMIN_TOKEN = 'parity-contract-token';
  const request = new ContractRequest(contractCase.method, contractCase.path, contractCase.body);
  const response = new ContractResponse(request as unknown as IncomingMessage);

  try {
    handleRequest(
      db,
      `:memory:${contractCase.id}`,
      request as unknown as IncomingMessage,
      response as unknown as ServerResponse,
    );
    await waitForResponse(response, contractCase.id);

    const actualContentType = contentType(response);
    if (response.status !== contractCase.expected.status) {
      throw new Error(
        `${contractCase.id} status 不匹配: expected=${contractCase.expected.status}, actual=${response.status}`,
      );
    }
    if (actualContentType !== contractCase.expected.contentType) {
      throw new Error(
        `${contractCase.id} content-type 不匹配: expected=${contractCase.expected.contentType}, actual=${actualContentType}`,
      );
    }

    const body = response.body();
    if ('jsonKeys' in contractCase.expected) {
      const parsed = JSON.parse(body) as Record<string, unknown>;
      const missing = contractCase.expected.jsonKeys.filter(
        (key) => !Object.prototype.hasOwnProperty.call(parsed, key),
      );
      if (missing.length > 0) throw new Error(`${contractCase.id} 缺少 JSON key: ${missing.join(', ')}`);
      return contractCase.expected;
    }
    if ('bodyContains' in contractCase.expected) {
      const missing = contractCase.expected.bodyContains.filter((text) => !body.includes(text));
      if (missing.length > 0) throw new Error(`${contractCase.id} 响应正文缺少: ${missing.join(', ')}`);
      return contractCase.expected;
    }

    const events = [...new Set([...body.matchAll(/^event:\s*([^\s]+)\s*$/gm)].map((match) => match[1]))].sort();
    const expectedEvents = [...contractCase.expected.events].sort();
    if (JSON.stringify(events) !== JSON.stringify(expectedEvents)) {
      throw new Error(
        `${contractCase.id} SSE event 不匹配: expected=${expectedEvents.join(',')}, actual=${events.join(',')}`,
      );
    }
    return contractCase.expected;
  } finally {
    settings.ADMIN_TOKEN = previousAdminToken;
    db.close();
  }
}
