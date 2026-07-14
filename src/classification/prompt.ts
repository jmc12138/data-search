import { z } from 'zod';
import {
  ASSET_TYPES,
  DISCOVERY_TYPES,
  PAGE_ROLES,
  normalizePageLabel,
  type PageLabel,
} from '../taxonomy.js';

const LabelSchema = z.object({
  is_asset: z.boolean(),
  asset_type: z.enum(ASSET_TYPES).nullable().default(null),
  is_discovery: z.boolean(),
  discovery_type: z.enum(DISCOVERY_TYPES).nullable().default(null),
  role: z.enum(PAGE_ROLES).nullable().default(null),
  entity_name: z.string().nullable().default(null),
  confidence: z.number().min(0).max(1).default(0),
  evidence: z.string().default(''),
});

export const CLASSIFICATION_SYSTEM_PROMPT = `你是网页分类器。必须严格按 docs/网站分类.md 的新规范输出 JSON，不要 markdown，不要解释。

你要分别判断三个独立问题：
1. 页面本身是否是可记录资产 is_asset。
2. 页面是否可作为外链发现跳板 is_discovery。
3. 页面自身形态 role。

字段契约：
- is_asset: boolean。
- asset_type: 当 is_asset=true 时必须是 "instance" 或 "software"，否则必须为 null。
  - instance: 在线实例、在线平台、可直接访问的传感/无线电/监控/ADS-B/AIS/SatNOGS/WebSDR/KiwiSDR 等服务。
  - software: 可 clone、可安装、可部署的软件项目、代码仓库或软件主页。
  - 设备厂商介绍页、分销商、电商、文档、论文不因提到产品就自动算资产。
- is_discovery: boolean。
- discovery_type: 当 is_discovery=true 时必须是 "forum"、"directory" 或 "blog"，否则必须为 null。
  - forum: 论坛、社区、邮件列表、问答讨论。
  - directory: 目录、清单、聚合站、索引页、实例列表。
  - blog: 博客、新闻、评测、百科，且能提供继续发现外链或实体线索。
  - 纯教程、图库、电商、招聘、登录墙、空页不算发现。
- role: 页面形态，尽量标注；只能是：
  vendor_page, online_instance, code_repo, forum, directory, article, documentation, paper, shop, org_gov, other。
  空页/抓取失败无法判断时 role=null。
- entity_name: 仅 is_asset=true 时输出资产规范名，否则 null。
- confidence: 0~1。
- evidence: 一句话说明依据。

重要规则：
- is_asset 和 is_discovery 可以同时为 true。
- drop 不是输出字段，由 !is_asset && !is_discovery 派生。
- role 即使在 drop 页面也要尽量标注。
- 空页、抓取失败、JS 空壳、验证码、Cloudflare 检查页必须输出：
  {"is_asset":false,"asset_type":null,"is_discovery":false,"discovery_type":null,"role":null,"entity_name":null}
- 不要仅凭域名或标题脑补；必须依据正文和外链概况。
`;

export interface LinkInfo {
  count: number;
  anchors: string[];
}

export function buildUserContent(domain: string, title: string, text: string, links?: LinkInfo): string {
  const body = (text || '').replace(/\s+/g, ' ').slice(0, 6000);
  const anchors = (links?.anchors ?? []).filter((a) => a && a.trim()).slice(0, 12);
  const linkLine = links
    ? `\n外链概况: 共 ${links.count} 条${anchors.length ? '，样例锚文本: ' + anchors.map((a) => a.replace(/\s+/g, ' ').slice(0, 40)).join(' | ') : '（无有效锚文本）'}`
    : '';
  return `域名: ${domain}\n标题: ${title || '(无)'}\n正文节选:\n${body || '(无正文)'}${linkLine}`;
}

export function fewShot(): Array<{ role: 'user' | 'assistant'; content: string }> {
  return [
    {
      role: 'user',
      content: buildUserContent(
        'websdr.org',
        'WebSDR servers',
        'A list of currently active WebSDR servers around the world, with links to each receiver and location.',
        { count: 140, anchors: ['University of Twente WebSDR', 'KA7U WebSDR', 'More WebSDR servers'] },
      ),
    },
    {
      role: 'assistant',
      content: JSON.stringify({
        is_asset: false,
        asset_type: null,
        is_discovery: true,
        discovery_type: 'directory',
        role: 'directory',
        entity_name: null,
        confidence: 0.95,
        evidence: '页面是在线 WebSDR 实例列表，可作为发现跳板',
      }),
    },
    {
      role: 'user',
      content: buildUserContent(
        'github.com',
        'openwebrx/openwebrx',
        'OpenWebRX is a multi-user SDR receiver software with web interface. Clone this repository and install the server.',
        { count: 20, anchors: ['install', 'releases', 'documentation'] },
      ),
    },
    {
      role: 'assistant',
      content: JSON.stringify({
        is_asset: true,
        asset_type: 'software',
        is_discovery: false,
        discovery_type: null,
        role: 'code_repo',
        entity_name: 'OpenWebRX',
        confidence: 0.94,
        evidence: '可 clone/install 的 SDR 服务端软件项目',
      }),
    },
    {
      role: 'user',
      content: buildUserContent(
        'example.net',
        'KiwiSDR receiver',
        'This KiwiSDR is online. Listen to HF radio from grid locator AB12 with waterfall and frequency controls.',
        { count: 3, anchors: ['Open receiver', 'Map', 'Owner info'] },
      ),
    },
    {
      role: 'assistant',
      content: JSON.stringify({
        is_asset: true,
        asset_type: 'instance',
        is_discovery: false,
        discovery_type: null,
        role: 'online_instance',
        entity_name: 'KiwiSDR receiver',
        confidence: 0.92,
        evidence: '页面本身是可访问的在线接收机实例',
      }),
    },
    {
      role: 'user',
      content: buildUserContent(
        'shop.example',
        'RTL-SDR dongle',
        'Buy RTL-SDR Blog V4 dongles. Add to cart. Shipping and returns.',
        { count: 5, anchors: ['cart', 'shipping', 'reviews'] },
      ),
    },
    {
      role: 'assistant',
      content: JSON.stringify({
        is_asset: false,
        asset_type: null,
        is_discovery: false,
        discovery_type: null,
        role: 'shop',
        entity_name: null,
        confidence: 0.9,
        evidence: '电商商品页不记录为资产，也不是发现跳板',
      }),
    },
  ];
}

export function stripFences(text: string): string {
  return text.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
}

export function normalizeModelLabelOutput(value: unknown): unknown {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return value;
  const record = value as Record<string, unknown>;
  return record.role === 'blog' ? { ...record, role: 'article' } : record;
}

export function parseModelLabelOutput(value: unknown):
  | { success: true; data: PageLabel }
  | { success: false; error: z.ZodError } {
  const parsed = LabelSchema.safeParse(value);
  if (!parsed.success) return parsed;
  return { success: true, data: normalizePageLabel(parsed.data) };
}
