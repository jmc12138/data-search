import { TextDecoder } from 'node:util';
import { Readability } from '@mozilla/readability';
import * as cheerio from 'cheerio';
import { parseHTML } from 'linkedom';
import { documentSchema, type Artifact, type Document } from '../../domain/resources.js';
import {
  mediaTypeOf,
  parserError,
  requireParserVersion,
  stableDocumentId,
  throwIfAborted,
  validatedArtifactBody,
  type DocumentParseInput,
  type DocumentParser,
} from '../parsing/document-parser.js';

export interface HtmlDocumentParserOptions {
  readonly version: string;
  readonly maxInputBytes?: number;
}

const PARSER_NAME = 'html-readability';
const HTML_MEDIA_TYPES = new Set([
  'text/html',
  'application/xhtml+xml',
  'application/xml',
  'text/xml',
  'text/plain',
]);

function validateLimit(value: number): void {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw parserError('DOCUMENT_PARSER_CONFIG_INVALID', 'maxInputBytes 必须是正安全整数');
  }
}

function decodeBody(body: Buffer, contentType: string): string {
  const headerCharset = /charset\s*=\s*["']?([\w-]+)/i.exec(contentType)?.[1];
  const sniffedCharset = /<meta[^>]+charset\s*=\s*["']?([\w-]+)/i.exec(
    body.subarray(0, 4096).toString('latin1'),
  )?.[1];
  const charset = (headerCharset ?? sniffedCharset ?? 'utf-8').toLowerCase();
  try {
    return new TextDecoder(charset).decode(body);
  } catch {
    return body.toString('utf8');
  }
}

function sourceUrl(input: DocumentParseInput): string {
  const metadataUrl = input.artifact.metadata.finalUrl;
  const candidate = input.sourceUrl ?? (typeof metadataUrl === 'string' ? metadataUrl : undefined);
  if (!candidate) throw parserError('HTML_BASE_URL_MISSING', 'HTML parser 缺少 sourceUrl');
  let url: URL;
  try {
    url = new URL(candidate);
  } catch (cause) {
    throw parserError('HTML_BASE_URL_INVALID', `sourceUrl 无效: ${candidate}`, cause);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw parserError('HTML_BASE_URL_INVALID', `sourceUrl scheme 不支持: ${url.protocol}`);
  }
  return url.toString();
}

function extractLinks($: cheerio.CheerioAPI, baseUrl: string): string[] {
  const links: string[] = [];
  const seen = new Set<string>();
  $('a[href]').each((_index, element) => {
    const href = $(element).attr('href') ?? '';
    if (!href || href.startsWith('#') || /^(?:javascript|mailto):/i.test(href)) return;
    try {
      const resolved = new URL(href, baseUrl);
      if (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') return;
      resolved.hash = '';
      const normalized = resolved.toString();
      if (!seen.has(normalized)) {
        seen.add(normalized);
        links.push(normalized);
      }
    } catch {
      // 无效 href 不阻断整页解析。
    }
  });
  return links;
}

function normalizeLanguage(value: string | undefined): string | null {
  const language = value?.trim().replace(/_/g, '-');
  return language && /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/.test(language)
    ? language
    : null;
}

function extractText(html: string, $: cheerio.CheerioAPI): {
  readonly text: string;
  readonly mode: 'readability' | 'fallback';
} {
  try {
    const { document } = parseHTML(html);
    type ReadabilityDocument = ConstructorParameters<typeof Readability>[0];
    const article = new Readability(document as unknown as ReadabilityDocument, {
      charThreshold: 200,
    }).parse();
    const readable = article?.textContent?.replace(/\s+\n/g, '\n').trim() ?? '';
    if (readable.length >= 200) return { text: readable, mode: 'readability' };
  } catch {
    // 与 A 一致，Readability 失败时走 DOM 文本兜底。
  }
  $('script,style,noscript,svg,nav,footer,header,form,iframe,button,template').remove();
  return {
    text: $('body').text().replace(/\s+/g, ' ').trim(),
    mode: 'fallback',
  };
}

export class HtmlDocumentParser implements DocumentParser {
  readonly name = PARSER_NAME;
  readonly version: string;
  readonly #maxInputBytes: number;

  constructor(options: HtmlDocumentParserOptions) {
    this.version = requireParserVersion(options.version);
    this.#maxInputBytes = options.maxInputBytes ?? 16 * 1024 * 1024;
    validateLimit(this.#maxInputBytes);
  }

  supports(artifact: Artifact): boolean {
    return HTML_MEDIA_TYPES.has(mediaTypeOf(artifact.mediaType));
  }

  async parse(input: DocumentParseInput, signal: AbortSignal): Promise<Document> {
    throwIfAborted(signal);
    if (!this.supports(input.artifact)) {
      throw parserError('DOCUMENT_PARSER_UNSUPPORTED', `HTML parser 不支持 ${input.artifact.mediaType}`);
    }
    const body = validatedArtifactBody(input.artifact, input.body);
    if (body.byteLength > this.#maxInputBytes) {
      throw parserError('HTML_INPUT_TOO_LARGE', `HTML 超过 ${this.#maxInputBytes} bytes`);
    }
    const baseUrl = sourceUrl(input);
    const contentType = input.contentType ?? input.artifact.mediaType;
    const html = decodeBody(body, contentType);
    const $ = cheerio.load(html);
    const title =
      $('title').first().text().trim() ||
      $('meta[property="og:title"]').attr('content')?.trim() ||
      $('h1').first().text().trim() ||
      null;
    const links = extractLinks($, baseUrl);
    const language = normalizeLanguage($('html').first().attr('lang'));
    const extracted = extractText(html, $);
    throwIfAborted(signal);
    return documentSchema.parse({
      schemaVersion: 1,
      documentId: stableDocumentId(input.artifact, this),
      artifactId: input.artifact.artifactId,
      parser: { name: this.name, version: this.version },
      title,
      text: extracted.text,
      links,
      mediaType: mediaTypeOf(input.artifact.mediaType),
      language,
      metadata: {
        extractionMode: extracted.mode,
        sourceUrl: baseUrl,
        linkCount: links.length,
      },
      createdAt: input.artifact.collectedAt,
    });
  }
}
