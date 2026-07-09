import * as cheerio from 'cheerio';
import { Readability } from '@mozilla/readability';
import { parseHTML } from 'linkedom';
import type { OutLink } from '../models.js';

export interface Extracted {
  title: string;
  text: string;
  outboundLinks: OutLink[];
}

/** 从 HTML 提取 title / 正文 / 真实外链 a[href]。 */
export function extract(html: string, baseUrl: string): Extracted {
  const $ = cheerio.load(html);
  const title =
    $('title').first().text().trim() ||
    $('meta[property="og:title"]').attr('content')?.trim() ||
    $('h1').first().text().trim() ||
    '';

  // 真实外链
  const links: OutLink[] = [];
  const seen = new Set<string>();
  $('a[href]').each((_, el) => {
    const href = $(el).attr('href') ?? '';
    const anchor = $(el).text().trim().slice(0, 200);
    if (!href || href.startsWith('#') || href.startsWith('javascript:') || href.startsWith('mailto:')) {
      return;
    }
    let abs: string;
    try {
      abs = new URL(href, baseUrl).toString();
    } catch {
      return;
    }
    if (!/^https?:\/\//i.test(abs)) return;
    const norm = abs.split('#')[0];
    if (seen.has(norm)) return;
    seen.add(norm);
    links.push({ url: norm, anchor });
  });

  // 正文：Readability(linkedom)，文本过少则 cheerio 兜底（目录/列表页）
  let text = '';
  try {
    const { document } = parseHTML(html);
    const reader = new Readability(document as any, { charThreshold: 200 });
    const article = reader.parse();
    text = article?.textContent?.replace(/\s+\n/g, '\n').trim() ?? '';
  } catch {
    text = '';
  }
  if (text.length < 200) {
    $(
      'script,style,noscript,svg,nav,footer,header,form,iframe,button,template',
    ).remove();
    text = $('body').text().replace(/\s+/g, ' ').trim();
  }

  return { title, text, outboundLinks: links };
}
