import {
  labelModel,
  usageBucketFor,
  parseJsonLoose,
  addUsage,
  MODEL_QWEN,
  type LabelProvider,
} from '../llm.js';
import {
  CLASSIFICATION_SYSTEM_PROMPT,
  buildUserContent,
  fewShot,
  normalizeModelLabelOutput,
  parseModelLabelOutput,
  stripFences,
  type LinkInfo,
} from '../classification/prompt.js';
import { classifyPageViaQwen } from '../classification/qwen-classifier.js';
import type { PageLabel } from '../taxonomy.js';

export interface ClassifierInput {
  domain: string | null;
  title: string | null;
  text: string | null;
}

/** 抽象分类器：focus-crawl 用它给新页打三维度标签（is_asset/is_discovery/role）。 */
export interface Classifier {
  readonly provider: LabelProvider;
  readonly model: string;
  classify(page: ClassifierInput, links?: LinkInfo): Promise<PageLabel | null>;
}

/**
 * 大模型分类器：复用 classify 的 system prompt / few-shot / 解析，走 glm-5.2 / deepseek-pro。
 */
export function llmClassifier(provider: Exclude<LabelProvider, 'qwen4b'>): Classifier {
  const lm = labelModel(provider);
  return {
    provider,
    model: lm.model,
    async classify(page, links) {
      const { text, usage } = await lm.complete(
        CLASSIFICATION_SYSTEM_PROMPT,
        [
          ...fewShot(),
          { role: 'user', content: buildUserContent(page.domain ?? '', page.title ?? '', page.text ?? '', links) },
        ],
        lm.maxTokens,
      );
      addUsage(usageBucketFor(provider), usage);
      if (!text.trim()) return null;
      const parsed = parseModelLabelOutput(
        normalizeModelLabelOutput(parseJsonLoose(stripFences(text))),
      );
      return parsed.success ? parsed.data : null;
    },
  };
}

/**
 * 本地 Qwen4B 分类器：训练好的「encoder + 5 分类头」，走 training/serve.py 起的 HTTP 服务
 * （POST {domain,title,text} → 五维标签）。不产实体名/证据，走后续抽取阶段。
 */
export function qwenClassifier(): Classifier {
  return {
    provider: 'qwen4b',
    model: MODEL_QWEN,
    async classify(page) {
      const label = await classifyPageViaQwen({
        domain: page.domain,
        title: page.title,
        text: page.text,
      });
      addUsage('qwen', undefined); // 本地推理无 token 计费，仅计调用数
      return label;
    },
  };
}

/** 按 provider 选分类器：qwen4b 走本地分类服务，其余走 LLM。 */
export function makeClassifier(provider: LabelProvider): Classifier {
  return provider === 'qwen4b' ? qwenClassifier() : llmClassifier(provider);
}
