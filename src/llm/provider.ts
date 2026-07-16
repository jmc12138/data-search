export const LABEL_PROVIDER_NAMES = ['glm-5.2', 'deepseek-pro', 'qwen4b'] as const;
export type LabelProvider = (typeof LABEL_PROVIDER_NAMES)[number];

/**
 * `--model both` 的双模型共识只跑云端两家（glm-5.2 + deepseek-pro）。
 * qwen4b 是本地训练好的分类模型，需显式 `--model qwen4b` 选用，
 * 不默认并入 both，避免本地推理服务未起时拖垮默认离线打标。
 */
export const CONSENSUS_PROVIDER_NAMES = [
  'glm-5.2',
  'deepseek-pro',
] as const satisfies readonly LabelProvider[];
