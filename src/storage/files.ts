import { mkdirSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { urlHash } from '../normalize.js';
import type { Page } from '../models.js';

export interface PageArtifacts {
  /** 原始 HTML 文件路径；PDF / 无 HTML 时为 null。 */
  rawHtmlPath: string | null;
  /** 正文文本文件路径。 */
  textPath: string;
  /** 渲染截图 PNG 路径；未传截图时为 null。 */
  shotPath: string | null;
  /** normalizedUrl 的 hash（文件名基础）。 */
  hash: string;
}

/**
 * 把一页的产物落盘：原始 HTML（rawHtml 非空时）+ 正文文本 +（可选）渲染截图。文件名用
 * normalizedUrl 的 hash 做去重 key（同 URL 重抓覆盖、不同 URL 不撞）。rawDir / textDir /
 * shotDir 由调用方提供（一般是某次 run 的目录）。返回落盘路径，供 pages.raw_html_path 记录
 * 与人工核对。
 */
export async function savePageArtifacts(
  page: Page,
  normalizedUrl: string,
  rawDir: string,
  textDir: string,
  shotDir?: string,
  screenshot?: Buffer | null,
): Promise<PageArtifacts> {
  mkdirSync(rawDir, { recursive: true });
  mkdirSync(textDir, { recursive: true });
  const hash = urlHash(normalizedUrl);

  // 异步写盘：同步 writeFileSync 写几 MB 会卡住事件循环，拖慢所有并发抓取。
  const writes: Array<Promise<void>> = [];
  let rawHtmlPath: string | null = null;
  if (page.rawHtml && page.rawHtml.length) {
    rawHtmlPath = join(rawDir, `${hash}.html`);
    writes.push(writeFile(rawHtmlPath, page.rawHtml, 'utf8'));
  }
  const textPath = join(textDir, `${hash}.txt`);
  writes.push(writeFile(textPath, page.text ?? '', 'utf8'));

  let shotPath: string | null = null;
  if (shotDir && screenshot && screenshot.length) {
    mkdirSync(shotDir, { recursive: true });
    shotPath = join(shotDir, `${hash}.jpg`);
    writes.push(writeFile(shotPath, screenshot));
  }
  await Promise.all(writes);

  return { rawHtmlPath, textPath, shotPath, hash };
}
