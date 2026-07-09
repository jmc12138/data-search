import { query } from '@anthropic-ai/claude-agent-sdk';
import { settings } from './config.js';

/** 追加到 Claude Code 默认 system prompt 之上的关键词扩展指令。 */
const AGENT_APPEND = `你的任务是：根据用户给的一段需求提示词，**详尽**扩展出可直接用于 Google 搜索的关键词，目标是覆盖尽可能多的相关网页，供后续爬虫批量检索。

工作流程：
1. 逐项识别提示词里提到的每一个具体目标——设备型号、软件名、网站、服务、协议、品牌，**每一个都单独成关键词**
2. 为每个目标生成变体：中英文、缩写/全称、常见组合查询（如 "X directory"、"X open source"、"X online list"、"X remote access"、"X public server"、"X 网口"）
3. 补充提示词没明说但同类的目标（替代品、竞品、同生态项目、上下游工具）
4. 每条关键词独立可用作 Google 搜索，不要编号、不要解释、不要重复、不要 markdown 符号
5. **数量不设上限**——提示词里有 N 个目标，期望至少产出 N×3 条以上关键词（含变体）。宁可多不可少

如需确认某个目标的存在/拼写/同类项，可调用 WebSearch（不必逐个验证，抽样即可）。最终结果通过结构化输出返回。`;

/** structured output 的 JSON schema：强制 agent 返回 { keywords: string[] }。 */
const KEYWORDS_SCHEMA = {
  type: 'object',
  properties: {
    keywords: {
      type: 'array',
      items: { type: 'string' },
      description: '扩展出的检索关键词列表',
    },
  },
  required: ['keywords'],
} as const;

/** 构造指向 DeepSeek 的 Anthropic 兼容环境变量（不污染全局 process.env）。 */
function deepseekEnv(): Record<string, string | undefined> {
  return {
    ...process.env,
    ANTHROPIC_BASE_URL: 'https://api.deepseek.com/anthropic',
    ANTHROPIC_AUTH_TOKEN: settings.DEEPSEEK_API_KEY,
    ANTHROPIC_MODEL: 'deepseek-v4-pro[1m]',
    ANTHROPIC_DEFAULT_OPUS_MODEL: 'deepseek-v4-pro[1m]',
    ANTHROPIC_DEFAULT_SONNET_MODEL: 'deepseek-v4-pro[1m]',
    ANTHROPIC_DEFAULT_HAIKU_MODEL: 'deepseek-v4-flash',
    CLAUDE_CODE_SUBAGENT_MODEL: 'deepseek-v4-flash',
  };
}

export interface AgenticExpandResult {
  keywords: string[];
  costUsd: number;
  numTurns: number;
  durationMs: number;
  rawResult: string;
}

/**
 * 用 Claude Code agent（底层 DeepSeek v4-pro）自主扩展关键词。agent 可多步推理 + WebSearch
 * 验证。结果通过 structured output（JSON schema）强制返回 { keywords: string[] }，不靠
 * 正则解析文本，agent 输出不规矩也不会混入垃圾行。
 */
export async function agenticExpand(
  promptText: string,
  opts: { maxTurns?: number; allowWebSearch?: boolean } = {},
): Promise<AgenticExpandResult> {
  const allowWebSearch = opts.allowWebSearch ?? true;
  const allowedTools = allowWebSearch ? ['WebSearch'] : [];

  const userPrompt = `用户需求提示词:\n"""\n${promptText.trim()}\n"""\n\n请根据上述需求，扩展出多样化的搜索关键词。`;

  const started = Date.now();
  let rawResult = '';
  let structured: unknown = undefined;
  let costUsd = 0;
  let numTurns = 0;
  try {
    const conversation = await query({
      prompt: userPrompt,
      options: {
        model: 'deepseek-v4-pro[1m]',
        systemPrompt: { type: 'preset', preset: 'claude_code', append: AGENT_APPEND },
        outputFormat: { type: 'json_schema', schema: KEYWORDS_SCHEMA } as never,
        ...(opts.maxTurns ? { maxTurns: opts.maxTurns } : {}),
        maxBudgetUsd: settings.AGENT_MAX_BUDGET_USD,
        allowedTools,
        cwd: process.cwd(),
        env: deepseekEnv(),
        permissionMode: 'bypassPermissions' as never,
        settingSources: [] as never,
      },
    });
    for await (const msg of conversation) {
      if (msg.type === 'result') {
        const r = msg as {
          result?: string;
          structured_output?: unknown;
          total_cost_usd?: number;
          num_turns?: number;
        };
        rawResult = r.result ?? '';
        structured = r.structured_output;
        costUsd = r.total_cost_usd ?? 0;
        numTurns = r.num_turns ?? 0;
      }
    }
  } catch (e) {
    // agent 崩了(限流/网络/解析全失败)不挂整个命令，返回空 + 错误信息
    console.error(`[agent-expand] agent 执行失败: ${(e as Error).message.split('\n')[0].slice(0, 200)}`);
    return { keywords: [], costUsd, numTurns, durationMs: Date.now() - started, rawResult: `ERROR: ${(e as Error).message}` };
  }

  const keywords = extractKeywords(structured, rawResult);
  return { keywords, costUsd, numTurns, durationMs: Date.now() - started, rawResult };
}

/** 从 structured_output 拿关键词（主路径）；缺失则从 rawResult 文本降级提取。纯函数，便于单测。 */
export function extractKeywords(structured: unknown, raw: string): string[] {
  let kws: string[] = [];
  // 主路径：SDK 强制的 structured output
  if (structured && typeof structured === 'object') {
    const arr = (structured as { keywords?: unknown }).keywords;
    if (Array.isArray(arr)) {
      kws = arr.filter((k): k is string => typeof k === 'string');
    }
  }
  // 降级：万一 structured output 没返回，从文本里抓 JSON
  if (!kws.length && raw) {
    try {
      const m = raw.match(/\{[\s\S]*"keywords"[\s\S]*\}/);
      const obj = JSON.parse(m ? m[0] : raw);
      if (Array.isArray(obj.keywords)) kws = obj.keywords.filter((k: unknown): k is string => typeof k === 'string');
    } catch {
      /* structured output + 文本都失败 → 返回空，由调用方处理 */
    }
  }
  // 去重保序
  const seen = new Set<string>();
  const out: string[] = [];
  for (const k of kws) {
    const t = k.trim();
    if (t && !seen.has(t.toLowerCase())) {
      seen.add(t.toLowerCase());
      out.push(t);
    }
  }
  return out;
}
