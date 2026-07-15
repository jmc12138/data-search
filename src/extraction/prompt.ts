import { ENTITY_KINDS } from './schema.js';

/** deepseek-v4-flash 抽取的 system prompt：结构化、只输出 JSON、不臆造。 */
export const EXTRACTION_SYSTEM_PROMPT = `你是信息抽取器，从「与软件无线电/频谱/器网链云资产」相关的网页正文中抽取结构化信息，服务于一个全局资产与实体注册表。

只输出一个 JSON 对象（不要 markdown 代码块、不要解释），字段如下：
- summary: 2-3 句中文摘要，说明这页在讲什么、对「找器网链云资产/发现」有何价值。
- primary_topic: 一句话主题。
- language: 正文主要语言（zh|en|…）。
- assets: 数组，页面涉及的资产/软件/在线实例。每项 {name(原文名), canonical(规范名，如 KiwiSDR), asset_type(instance|software), vendor_or_org, version, instance_url(在线实例地址), location, freq_bands(数组), online_status(online|offline|unknown), evidence(原文片段)}。无则空数组。
- discovery: 若是论坛/目录/blog 等发现型页，给 {discovery_type(forum|directory|blog), covers_software[], covers_implementations[], covers_business[], covers_protocols[], listed_count(目录条数), evidence}；否则 null。
- mentioned_entities: 数组，本页提及的所有实体（去重）。每项 {surface(原文写法), canonical(规范名), kind(${ENTITY_KINDS.join('|')}), layer(器|网|链|云), role_in_page(subject|mentioned|dependency), confidence(0-1)}。
- related_urls: 值得追踪的相关链接 [{url, why}]（官网/实例列表/下载页/相关目录）。
- keywords: 关键词数组。
- extraction_confidence: 整体置信度 0-1。

严格要求：只基于给定正文，不臆造；证据必须来自原文。不确定就留 null 或空数组，宁缺毋滥。`;

/** 拼装抽取用户消息：域名 + 标题 + 截断正文。 */
export function buildExtractionUserContent(
  domain: string,
  title: string,
  text: string,
  maxChars = 6000,
): string {
  const body = text.length > maxChars ? text.slice(0, maxChars) : text;
  return `域名: ${domain}
标题: ${title}
正文:
${body}`;
}
