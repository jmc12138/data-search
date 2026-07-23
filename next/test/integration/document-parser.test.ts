import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { artifactId, instant, resourceId } from '../../src/domain/ids.js';
import { createArtifact } from '../../src/domain/resources.js';
import { HtmlDocumentParser } from '../../src/modules/web/html-parser.js';
import { PdfDocumentParser } from '../../src/modules/pdf/pdf-parser.js';

const RESOURCE_ID = resourceId('resource_01J00000000000000000000000');
const COLLECTED_AT = instant('2026-07-23T00:00:00.000Z');

function artifact(body: Buffer, mediaType: string, suffix: string) {
  return createArtifact({
    schemaVersion: 1,
    artifactId: artifactId(`artifact_01J0000000000000000000000${suffix}`),
    resourceId: RESOURCE_ID,
    contentHash: `sha256:${createHash('sha256').update(body).digest('hex')}`,
    mediaType,
    byteLength: body.byteLength,
    storageKey: `sha256/${createHash('sha256').update(body).digest('hex')}`,
    collectedAt: COLLECTED_AT,
    metadata: {},
  });
}

function minimalPdf(text: string): Buffer {
  const stream = `BT\n/F1 18 Tf\n72 720 Td\n(${text}) Tj\nET\n`;
  const objects = [
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
    '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n',
    '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>\nendobj\n',
    `4 0 obj\n<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}endstream\nendobj\n`,
    '5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n',
  ];
  const header = '%PDF-1.4\n';
  const offsets: number[] = [];
  let body = header;
  for (const object of objects) {
    offsets.push(Buffer.byteLength(body));
    body += object;
  }
  const xrefOffset = Buffer.byteLength(body);
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  body += offsets.map((offset) => `${String(offset).padStart(10, '0')} 00000 n \n`).join('');
  body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  return Buffer.from(body, 'ascii');
}

describe('HtmlDocumentParser', () => {
  it('与 A 保持标题、短页正文和链接规范化行为', async () => {
    const body = Buffer.from(`<!doctype html>
      <html lang="zh-CN"><head>
        <title> Primary title </title>
        <meta property="og:title" content="Fallback title">
      </head><body>
        <header>navigation noise</header><script>secretScript()</script>
        <h1>Heading fallback</h1><p>Hello   rendered world.</p>
        <a href="/manual#one">Manual</a>
        <a href="/manual#two">Duplicate</a>
        <a href="mailto:test@example.com">Mail</a>
        <a href="https://other.example/item">Other</a>
      </body></html>`, 'utf8');
    const parser = new HtmlDocumentParser({ version: '1.0.0' });

    const document = await parser.parse({
      artifact: artifact(body, 'text/html', '0'),
      body,
      sourceUrl: 'https://example.com/base/',
      contentType: 'text/html; charset=utf-8',
    }, new AbortController().signal);

    expect(document).toMatchObject({
      parser: { name: 'html-readability', version: '1.0.0' },
      title: 'Primary title',
      links: ['https://example.com/manual', 'https://other.example/item'],
      language: 'zh-CN',
      mediaType: 'text/html',
    });
    expect(document.text).toContain('Hello rendered world.');
    expect(document.text).not.toContain('secretScript');
    expect(document.text).not.toContain('navigation noise');
  });

  it('parser version 变化会产生可重建的新 Document ID，错误字节会被拒绝', async () => {
    const body = Buffer.from('<html><body><p>fixture</p></body></html>');
    const storedArtifact = artifact(body, 'text/html', '1');
    const input = { artifact: storedArtifact, body, sourceUrl: 'https://example.com/' };

    const first = await new HtmlDocumentParser({ version: '1.0.0' }).parse(
      input,
      new AbortController().signal,
    );
    const upgraded = await new HtmlDocumentParser({ version: '1.1.0' }).parse(
      input,
      new AbortController().signal,
    );

    expect(upgraded.documentId).not.toBe(first.documentId);
    expect(upgraded.text).toBe(first.text);
    await expect(new HtmlDocumentParser({ version: '1.0.0' }).parse(
      { ...input, body: Buffer.from('wrong') },
      new AbortController().signal,
    )).rejects.toMatchObject({ code: 'ARTIFACT_BODY_LENGTH_MISMATCH' });
  });
});

describe('PdfDocumentParser', () => {
  it('从固定 PDF fixture 提取文本和页数，并可取消', async () => {
    const body = minimalPdf('Hello PDF Fixture');
    const parser = new PdfDocumentParser({ version: '1.0.0' });
    const storedArtifact = artifact(body, 'application/pdf', '2');

    const document = await parser.parse(
      { artifact: storedArtifact, body },
      new AbortController().signal,
    );

    expect(document).toMatchObject({
      artifactId: storedArtifact.artifactId,
      parser: { name: 'pdf-unpdf', version: '1.0.0' },
      title: null,
      links: [],
      mediaType: 'application/pdf',
      metadata: { pageCount: 1 },
    });
    expect(document.text).toContain('Hello PDF Fixture');

    const controller = new AbortController();
    controller.abort();
    await expect(parser.parse({ artifact: storedArtifact, body }, controller.signal)).rejects.toMatchObject({
      name: 'AbortError',
    });
  });
});
