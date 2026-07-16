import {
  labelModel,
  usageBucketFor,
  parseJsonLoose,
  addUsage,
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
 * 大模型兜底分类器：复用 classify 的 system prompt / few-shot / 解析，
 * 默认 provider 与离线打标一致（glm-5.2 / deepseek-pro）。
 * 训练好的 Qwen4B LoRA（合并权重，OpenAI 兼容端点）已作为 provider `qwen4b` 接入，
 * 复用同一 Classifier 接口：`llmClassifier('qwen4b')` 即可切换。
 */
export function llmClassifier(provider: LabelProvider): Classifier {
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
