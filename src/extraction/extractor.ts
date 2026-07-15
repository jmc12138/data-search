import { completeDeepseek, MODEL_FLASH, parseJsonLoose, addUsage } from '../llm.js';
import { stripFences } from '../classification/prompt.js';
import { EXTRACTION_SYSTEM_PROMPT, buildExtractionUserContent } from './prompt.js';
import { parseExtraction, type PageExtraction } from './schema.js';

export interface ExtractorInput {
  domain: string | null;
  title: string | null;
  text: string | null;
}

/** 抽象抽取器：keep 页产出结构化 PageExtraction，失败返回 null。 */
export interface Extractor {
  readonly model: string;
  extract(page: ExtractorInput): Promise<PageExtraction | null>;
}

/** deepseek-v4-flash 抽取器：便宜、快，用于批量 keep 页信息抽取。 */
export function flashExtractor(): Extractor {
  return {
    model: MODEL_FLASH,
    async extract(page) {
      const text = page.text ?? '';
      if (!text.trim()) return null;
      const res = await completeDeepseek(
        MODEL_FLASH,
        EXTRACTION_SYSTEM_PROMPT,
        [{ role: 'user', content: buildExtractionUserContent(page.domain ?? '', page.title ?? '', text) }],
        8192,
      );
      addUsage('flash', res.usage);
      if (!res.text.trim()) return null;
      return parseExtraction(parseJsonLoose(stripFences(res.text)));
    },
  };
}
