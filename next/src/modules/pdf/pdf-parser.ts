import { getDocumentProxy } from 'unpdf';
import { isAppError } from '../../domain/errors.js';
import { documentSchema, type Artifact, type Document } from '../../domain/resources.js';
import {
  awaitWithAbort,
  mediaTypeOf,
  parserError,
  requireParserVersion,
  stableDocumentId,
  throwIfAborted,
  validatedArtifactBody,
  type DocumentParseInput,
  type DocumentParser,
} from '../parsing/document-parser.js';

export interface PdfDocumentParserOptions {
  readonly version: string;
  readonly maxInputBytes?: number;
  readonly maxPages?: number;
  readonly maxTextBytes?: number;
}

const PARSER_NAME = 'pdf-unpdf';
type PdfProxy = Awaited<ReturnType<typeof getDocumentProxy>>;
type PdfPage = Awaited<ReturnType<PdfProxy['getPage']>>;
type PdfTextContent = Awaited<ReturnType<PdfPage['getTextContent']>>;

function validateLimit(value: number, field: string): void {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw parserError('DOCUMENT_PARSER_CONFIG_INVALID', `${field} 必须是正安全整数`);
  }
}

function isAbort(error: unknown): boolean {
  return error instanceof DOMException && error.name === 'AbortError';
}

export class PdfDocumentParser implements DocumentParser {
  readonly name = PARSER_NAME;
  readonly version: string;
  readonly #maxInputBytes: number;
  readonly #maxPages: number;
  readonly #maxTextBytes: number;

  constructor(options: PdfDocumentParserOptions) {
    this.version = requireParserVersion(options.version);
    this.#maxInputBytes = options.maxInputBytes ?? 32 * 1024 * 1024;
    this.#maxPages = options.maxPages ?? 1_000;
    this.#maxTextBytes = options.maxTextBytes ?? 16 * 1024 * 1024;
    validateLimit(this.#maxInputBytes, 'maxInputBytes');
    validateLimit(this.#maxPages, 'maxPages');
    validateLimit(this.#maxTextBytes, 'maxTextBytes');
  }

  supports(artifact: Artifact): boolean {
    return mediaTypeOf(artifact.mediaType) === 'application/pdf';
  }

  async parse(input: DocumentParseInput, signal: AbortSignal): Promise<Document> {
    throwIfAborted(signal);
    if (!this.supports(input.artifact)) {
      throw parserError('DOCUMENT_PARSER_UNSUPPORTED', `PDF parser 不支持 ${input.artifact.mediaType}`);
    }
    const body = validatedArtifactBody(input.artifact, input.body);
    if (body.byteLength > this.#maxInputBytes) {
      throw parserError('PDF_INPUT_TOO_LARGE', `PDF 超过 ${this.#maxInputBytes} bytes`);
    }

    const loading = getDocumentProxy(new Uint8Array(body));
    let pdf: PdfProxy | null = null;
    let destroyPromise: Promise<void> | null = null;
    const destroy = async (): Promise<void> => {
      if (!pdf) return;
      if (!destroyPromise) destroyPromise = pdf.destroy().then(() => undefined).catch(() => undefined);
      await destroyPromise;
    };
    try {
      pdf = await awaitWithAbort(loading, signal, () => {
        void loading.then((loaded) => loaded.destroy()).catch(() => undefined);
      });
      if (pdf.numPages > this.#maxPages) {
        throw parserError('PDF_PAGE_LIMIT_EXCEEDED', `PDF 页数超过 ${this.#maxPages}`);
      }
      const parts: string[] = [];
      let textBytes = 0;
      for (let pageNumber = 1; pageNumber <= pdf.numPages; pageNumber++) {
        throwIfAborted(signal);
        const page = await awaitWithAbort<PdfPage>(
          pdf.getPage(pageNumber) as Promise<PdfPage>,
          signal,
          destroy,
        );
        const content = await awaitWithAbort<PdfTextContent>(
          page.getTextContent() as Promise<PdfTextContent>,
          signal,
          destroy,
        );
        const pageText = (content.items as Array<{ str?: unknown }>)
          .map((item) => (typeof item?.str === 'string' ? item.str : ''))
          .join(' ');
        textBytes += Buffer.byteLength(pageText, 'utf8');
        if (textBytes > this.#maxTextBytes) {
          throw parserError('PDF_TEXT_TOO_LARGE', `PDF 文本超过 ${this.#maxTextBytes} bytes`);
        }
        parts.push(pageText);
      }
      const text = parts.join('\n').replace(/\0/g, '').trim();
      if (!text) throw parserError('PDF_TEXT_EMPTY', 'PDF 没有可提取文本');
      throwIfAborted(signal);
      return documentSchema.parse({
        schemaVersion: 1,
        documentId: stableDocumentId(input.artifact, this),
        artifactId: input.artifact.artifactId,
        parser: { name: this.name, version: this.version },
        title: null,
        text,
        links: [],
        mediaType: 'application/pdf',
        language: null,
        metadata: { pageCount: pdf.numPages },
        createdAt: input.artifact.collectedAt,
      });
    } catch (cause) {
      if (isAppError(cause) || isAbort(cause)) throw cause;
      throw parserError('PDF_PARSE_FAILED', 'PDF 解析失败', cause);
    } finally {
      await destroy();
    }
  }
}
