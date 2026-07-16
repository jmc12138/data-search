import { settings } from '../config.js';
import { domainOf } from '../normalize.js';

const F = settings.FRONTIER;

/** 父页信号：来自已训练三维度分类器（is_asset/is_discovery/role），或未分类时的继承优先级。 */
export interface ParentSignal {
  classified: boolean;
  isAsset?: boolean;
  isDiscovery?: boolean;
  role?: string | null;
  /** 父页未分类时，用父页自身 frontier priority 做 shark-search 式继承。 */
  priority?: number;
}

export interface Candidate {
  url: string;
  anchor?: string;
}

export interface ScoreContext {
  depth: number;
  /** 该候选所属域名已抓完成的页数，用于同域饱和惩罚。 */
  siteDoneCount: number;
  /** 语义相关度 0~1（M3 由 BGE-M3 提供）；缺省时回退到词面相关度。 */
  semantic?: number;
}

export interface ScoreResult {
  priority: number;
  parentValue: number;
  semantic: number;
  urlPrior: number;
  depthPenalty: number;
  saturation: number;
}

const clamp01 = (x: number): number => (x < 0 ? 0 : x > 1 ? 1 : x);

function tokenize(s: string): string {
  return (s || '').normalize('NFKC').toLowerCase();
}

/** role → 基分；未知/缺省给中性低分。 */
export function roleScore(role: string | null | undefined): number {
  if (!role) return 0.2;
  return F.ROLE_SCORES[role] ?? 0.2;
}

/**
 * 父页价值：已分类页用 role 基分并对 is_discovery/is_asset 加权抬升；
 * 未分类页退化为「继承父 priority × 衰减」（shark-search）。
 */
export function parentValue(p: ParentSignal): number {
  if (!p.classified) {
    return clamp01((p.priority ?? 0.3) * F.INHERIT_DECAY);
  }
  let v = roleScore(p.role);
  if (p.isDiscovery) v = Math.max(v, 0.85); // 发现跳板：外链价值高
  if (p.isAsset) v += 0.1; // 资产页也常带相关外链（clamp01 收尾兜住上界）
  return clamp01(v);
}

/**
 * URL/域名先验：枢纽域抬升、黑名单归零、路径/锚文本正负关键词增减。
 */
export function urlPrior(candidate: Candidate): number {
  const dom = domainOf(candidate.url);
  if (settings.BLACKLIST_DOMAINS.some((b) => dom === b || dom.endsWith('.' + b))) return 0;

  let score = 0.3;
  if (F.HUB_DOMAINS.some((h) => dom === h || dom.endsWith('.' + h))) score = 0.85;

  const hay = tokenize(candidate.url + ' ' + (candidate.anchor ?? ''));
  for (const kw of F.URL_POSITIVE) if (hay.includes(kw)) score += 0.06;
  for (const kw of F.URL_NEGATIVE) if (hay.includes(kw)) score -= 0.2;
  return clamp01(score);
}

/**
 * 词面相关度（M2 兜底，M3 用 BGE-M3 语义相关度替代）：
 * 候选 url+anchor 命中主题词的比例。
 */
export function lexicalRelevance(candidate: Candidate): number {
  const hay = tokenize(candidate.url + ' ' + (candidate.anchor ?? ''));
  if (!hay) return 0;
  let hits = 0;
  for (const kw of F.TOPIC_KEYWORDS) if (hay.includes(kw)) hits++;
  // 命中 3 个及以上主题词即视为强相关
  return clamp01(hits / 3);
}

/**
 * 无父页上下文的 URL 打分（线4 用于给搜索结果 / related_urls 候选打分）：
 * 只用 URL/域名先验 + 相关度（语义或词面），黑名单/强负先验直接归零。
 * priority = 0.5·URL先验 + 0.5·相关度。Qwen3-4B LoRA 上线后可实现同一 UrlScorer 接口替换。
 */
export function scoreDiscoveredUrl(candidate: Candidate, semantic?: number): number {
  const up = urlPrior(candidate);
  if (up <= 0) return 0; // 黑名单 / 完全跑题
  const rel = semantic ?? lexicalRelevance(candidate);
  return clamp01(0.5 * up + 0.5 * rel);
}

/**
 * 融合打分：priority = α·父页价值 + β·相关度 + γ·URL先验 − δ·深度罚 − ε·同域饱和。
 * 结果 clamp 到 [0,1]，并返回各路子分供审计/调参。
 */
export function scoreCandidate(
  candidate: Candidate,
  parent: ParentSignal,
  ctx: ScoreContext,
): ScoreResult {
  const pv = parentValue(parent);
  const sem = ctx.semantic ?? lexicalRelevance(candidate);
  const up = urlPrior(candidate);
  const depthPenalty = F.DELTA_DEPTH * ctx.depth;
  const saturation =
    F.EPSILON_SATURATION * clamp01(ctx.siteDoneCount / F.PER_DOMAIN_CAP);

  const priority = clamp01(
    F.ALPHA_PARENT * pv + F.BETA_SEMANTIC * sem + F.GAMMA_URL * up - depthPenalty - saturation,
  );
  return { priority, parentValue: pv, semantic: sem, urlPrior: up, depthPenalty, saturation };
}
