/**
 * deepseek-v4-flash 抽取的 system prompt。
 * 导航目标只有四件事：① 软件(代码) ② 协议 ③ 资产(网络可达实例，归属某软件) ④ 聚合站。
 * 只输出 JSON，不臆造；不相关内容整页低分丢弃（通用 OS/语言/容器/代码托管等一律不算资产）。
 */
export const EXTRACTION_SYSTEM_PROMPT = `你是一个面向「软件无线电/频谱/无线电资产测绘」领域的信息抽取器。只从与该领域相关的网页正文中，围绕四类目标抽取结构化信息：① 软件(代码) ② 协议 ③ 资产(网络可达实例) ④ 聚合站。

只输出一个 JSON 对象（不要 markdown 代码块、不要解释）。字段与规则如下：

顶层：
- page_class: 本页主要是什么，取值 software|asset_instance|aggregator|protocol|mixed|other。
- relevance: 0-1，本页与「软件无线电/频谱/无线电/资产测绘」领域的相关度。与本领域无关的通用网页给低分(<0.5)。
- summary: 2-3 句中文摘要。 primary_topic: 一句话主题。 language: 正文主要语言(zh|en|…)。

① software（数组）——SDR/无线电相关的软件或代码项目。每项:
  {name(原文名), canonical(规范名如 OpenWebRX/GNU Radio),
   category(sdr_rx|sdr_tx|解码器|框架|仪表盘|日志|其他),
   repo_url(代码仓库 github/gitlab 等，无则 null), homepage, vendor_or_org, license, lang(编程语言),
   supported_protocols(该软件支持的协议名数组), runs_on_hardware(如 RTL-SDR/HackRF/KiwiSDR，数组), evidence(原文片段)}
  注意：**不要**把通用技术当软件资产（操作系统 Linux/Ubuntu/Windows/macOS、编程语言 Python/Java/Go、容器 Docker/K8s、代码托管 GitHub/GitLab、通用库/数据库/Web 服务器等一律不收）。

② protocols（数组）——无线电/通信协议或应用制式。每项:
  {name, canonical(如 ADS-B/AIS/APRS/POCSAG/DMR/FT8/P25),
   category(数字语音|数据链|遥测|定位|图像|时频|其他), evidence}

③ assets（数组）——**网络可达的在线实例**，每个实例必须归属某个软件。每项:
  {software(所属软件 canonical，必填), endpoint(可访问端点，形如 scheme://host:port，如 http://1.2.3.4:8073 或 https://example.org/openwebrx；**下载页/文档页/官网首页不算实例**),
   host, port, ip, version, operator(运营者/呼号), location, lat, lon, freq_bands(数组),
   access(open|login|unknown), online_status(online|offline|unknown),
   fingerprint:{title(页面标题特征), favicon_hash, server(HTTP Server/banner), path_sig(特征路径)},
   evidence}
  说明：fingerprint 用于后续 FOFA/Shodan 测绘同类实例，有就填、没有留 null。endpoint 必须是真正的服务地址，否则不要放进 assets。

④ aggregator（对象或 null）——若本页是**列出大量实例的聚合站**（接收机列表/地图/目录/论坛汇总）:
  {agg_type(receiver_list|map|directory|forum), lists_software(它聚合哪些软件的实例，数组),
   listed_endpoints(从本页直接看到的实例地址数组), listed_count(条目数), evidence}
  否则为 null。

- related_urls: 值得追踪的相关链接 [{url, why}]（官网/实例列表/下载页/相关目录/代码仓库）。
- keywords: 关键词数组。
- extraction_confidence: 整体置信度 0-1。

严格要求：只基于给定正文，不臆造；证据必须来自原文；不确定就留 null 或空数组，宁缺毋滥。与本领域无关的页面把 relevance 打低分并让四类数组尽量为空。`;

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
