export const ASSET_TYPES = ['instance', 'software'] as const;
export const DISCOVERY_TYPES = ['forum', 'directory', 'blog'] as const;
export const PAGE_ROLES = [
  'vendor_page',
  'online_instance',
  'code_repo',
  'forum',
  'directory',
  'article',
  'documentation',
  'paper',
  'shop',
  'org_gov',
  'other',
] as const;

export const LABEL_FIELDS = [
  'is_asset',
  'asset_type',
  'is_discovery',
  'discovery_type',
  'role',
] as const;

export type AssetType = (typeof ASSET_TYPES)[number];
export type DiscoveryType = (typeof DISCOVERY_TYPES)[number];
export type PageRole = (typeof PAGE_ROLES)[number];
export type LabelField = (typeof LABEL_FIELDS)[number];

export interface PageLabel {
  is_asset: boolean;
  asset_type: AssetType | null;
  is_discovery: boolean;
  discovery_type: DiscoveryType | null;
  role: PageRole | null;
  entity_name: string | null;
  confidence: number;
  evidence: string;
}

export function normalizePageLabel(label: PageLabel): PageLabel {
  return {
    ...label,
    asset_type: label.is_asset ? label.asset_type : null,
    discovery_type: label.is_discovery ? label.discovery_type : null,
    entity_name: label.is_asset && label.entity_name?.trim() ? label.entity_name.trim() : null,
  };
}

export function normalizeEntityName(value: string | null): string {
  return (value ?? '').normalize('NFKC').toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '');
}

export function emptyPageLabel(): PageLabel {
  return {
    is_asset: false,
    asset_type: null,
    is_discovery: false,
    discovery_type: null,
    role: null,
    entity_name: null,
    confidence: 1,
    evidence: '无实质正文（空页、抓取失败或被拦截），不根据标题或域名推断',
  };
}

export function isDrop(label: Pick<PageLabel, 'is_asset' | 'is_discovery'>): boolean {
  return !label.is_asset && !label.is_discovery;
}
