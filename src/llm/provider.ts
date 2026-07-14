export const LABEL_PROVIDER_NAMES = ['glm-5.2', 'deepseek-pro'] as const;
export type LabelProvider = (typeof LABEL_PROVIDER_NAMES)[number];
