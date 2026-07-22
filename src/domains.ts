/**
 * 领域/主题（domain）维度：与实体的 kind 正交、可扩展、支持层级。
 *
 * 设计目标：以后每来一个新目标（卫星SDR、带网口服务端、水声、潜艇信号…）都能
 *  - 把新发现的软件/协议/设备/实例挂到对应领域上（多对多）；
 *  - 在看板/搜索里按领域筛选、分组；
 *  - 新增领域只需在此扩词表（+ 预置到 domains/categories 表），无需改核心流程。
 *
 * 领域判定用「关键词命中打分」规则化实现（确定性、可复跑、可回填存量），
 * LLM 抽取可再给出 primary_domain/domains 作为额外信号（见 extraction/schema.ts）。
 */

export interface DomainDef {
  domain_id: string; // 稳定 slug
  name_zh: string;
  name_en: string;
  parent_id: string | null;
  description: string;
  keywords: string[]; // 小写子串匹配（中英混合）；命中即计分
}

/** 领域词表（可扩展）。父域用于层级聚合（如 underwater_acoustic 下辖 hydrophone/acoustic_modem/sonar）。 */
export const DOMAINS: DomainDef[] = [
  {
    domain_id: 'radio_sdr',
    name_zh: '无线电/SDR（通用）',
    name_en: 'Radio / SDR (general)',
    parent_id: null,
    description: '软件无线电、频谱、无线电接收/解码等通用领域。',
    keywords: [
      'sdr', 'software defined radio', '软件无线电', 'rtl-sdr', 'rtl_sdr', 'hackrf', 'limesdr',
      'gnuradio', 'gnu radio', 'gr-', '无线电', '频谱', 'spectrum', 'receiver', '接收机',
      'openwebrx', 'kiwisdr', 'websdr', 'ham radio', '业余无线电', '短波', 'shortwave',
      'hf ', 'vhf', 'uhf', 'demodulat', '解调', 'decoder', '解码', 'airspy', 'sdrplay',
    ],
  },
  {
    domain_id: 'satellite_sdr',
    name_zh: '卫星SDR/地面站',
    name_en: 'Satellite SDR / Ground Station',
    parent_id: null,
    description: '卫星接收、地面站、气象/信标卫星、卫星跟踪与解码。',
    keywords: [
      'satellite', '卫星', 'satnogs', 'ground station', '地面站', 'noaa apt', 'apt ',
      '气象卫星', 'gr-satellites', '信标', 'beacon', 'tle', 'cubesat', '立方星',
      'lrpt', 'meteor m2', 'orbit', '轨道', 'doppler', 'gpredict', '卫星接收', '遥感',
    ],
  },
  {
    domain_id: 'network_radio_server',
    name_zh: '网络无线电服务端（带网口）',
    name_en: 'Networked Radio Server',
    parent_id: 'radio_sdr',
    description: '带网口、网络可达、可远程访问的无线电/SDR 服务端。',
    keywords: [
      'openwebrx', 'kiwisdr', 'websdr', 'spyserver', 'soapyremote', 'soapy remote',
      'rtl_tcp', 'ka9q', 'remote sdr', 'network sdr', 'networked', '网口', 'ethernet',
      '远程访问', '远程', 'remote access', 'server', '服务端', 'online receiver', '在线接收',
      'web receiver', 'streaming server', '流服务', 'tcp server', 'multicast',
    ],
  },
  {
    domain_id: 'underwater_acoustic',
    name_zh: '水声/水下声学',
    name_en: 'Underwater Acoustics',
    parent_id: null,
    description: '水声通信、水下声学监测、水听器/声呐、海洋声学观测。',
    keywords: [
      '水声', '水下声学', 'underwater acoustic', 'underwater acoustics', 'hydrophone', '水听器',
      'passive acoustic', '被动声学', 'pamguard', 'orcasound', 'ocean sound', 'ocean acoustic',
      '海洋声学', 'acoustic monitoring', '声学监测', '水下通信', 'underwater communication',
      'ooi hydrophone', 'marine mammal', '海洋哺乳', 'bioacoustic', '生物声学', 'sofar',
    ],
  },
  {
    domain_id: 'hydrophone',
    name_zh: '水听器',
    name_en: 'Hydrophone',
    parent_id: 'underwater_acoustic',
    description: '水听器/听音阵列/声学浮标及其数据采集。',
    keywords: ['hydrophone', '水听器', '听音', '声学浮标', 'hydrophone array', '水听器阵列'],
  },
  {
    domain_id: 'acoustic_modem',
    name_zh: '水声通信/声学 Modem',
    name_en: 'Acoustic Modem',
    parent_id: 'underwater_acoustic',
    description: '水声通信调制解调设备与协议。',
    keywords: [
      'acoustic modem', 'underwater modem', '水声通信', '水声调制', '水声 modem', 'evologics',
      'underwater acoustic modem', '水下通信 modem', 'micron modem', 'seatrac',
    ],
  },
  {
    domain_id: 'sonar',
    name_zh: '声呐',
    name_en: 'Sonar',
    parent_id: 'underwater_acoustic',
    description: '主/被动声呐、侧扫声呐、声呐软件。',
    keywords: ['sonar', '声呐', '声纳', 'side scan', '侧扫', 'active sonar', 'passive sonar', 'echosounder', '回声测深'],
  },
  {
    domain_id: 'underwater_robot',
    name_zh: '水下机器人',
    name_en: 'Underwater Robot / ROV / AUV',
    parent_id: 'underwater_acoustic',
    description: '水下机器人/无人潜航器：ROV、AUV/UUV、水下滑翔机及其控制/通信软硬件。',
    keywords: [
      '水下机器人', '水下航行器', '水下无人', '无人潜航', '水下滑翔机', 'underwater robot',
      'underwater vehicle', 'remotely operated vehicle', 'rov ', '(rov)', 'auv', 'uuv',
      'autonomous underwater', 'ardusub', 'bluerov', 'blue robotics', 'underwater glider',
      'seaglider', 'work-class rov', 'tethered robot', '潜水器',
    ],
  },
  {
    domain_id: 'submarine_signal',
    name_zh: '潜艇信号/VLF·反潜',
    name_en: 'Submarine Signal / VLF / ASW',
    parent_id: null,
    description: '潜艇通信（甚低频/超低频）、反潜声学、潜艇信号侦测。',
    keywords: [
      'submarine', '潜艇', '潜航', 'vlf', 'elf', '甚低频', '超低频', 'anti-submarine', '反潜',
      'sosus', 'asw', '潜艇通信', '潜射', '声纹', '潜标', 'submarine communication', 'towed array',
    ],
  },
  {
    domain_id: 'acoustic_general',
    name_zh: '声波/声学（通用）',
    name_en: 'Acoustic / Sound (general)',
    parent_id: null,
    description: '声波、声学信号处理、超声/次声等通用声学（非水下）。',
    keywords: [
      '声波', '声学信号', 'acoustic signal', 'ultrasonic', '超声', '次声', 'infrasound',
      'acoustic sensor', '声传感', 'sound wave', '声呐信号', 'acoustic array',
    ],
  },
];

export const DOMAIN_IDS: string[] = DOMAINS.map((d) => d.domain_id);
const DOMAIN_BY_ID = new Map(DOMAINS.map((d) => [d.domain_id, d]));

export interface CategoryDef {
  kind: 'software' | 'protocol' | 'hardware';
  domain_id: string | null; // null=通用（跨领域）
  category_slug: string;
  name_zh: string;
}

/** 分类词表（可扩展）：加新领域只需在此追加，不再改硬编码 enum。 */
export const CATEGORIES: CategoryDef[] = [
  // 通用软件分类（沿用历史枚举，domain=null）
  { kind: 'software', domain_id: null, category_slug: 'sdr_rx', name_zh: 'SDR 接收' },
  { kind: 'software', domain_id: null, category_slug: 'sdr_tx', name_zh: 'SDR 发射' },
  { kind: 'software', domain_id: null, category_slug: '解码器', name_zh: '解码器' },
  { kind: 'software', domain_id: null, category_slug: '框架', name_zh: '框架' },
  { kind: 'software', domain_id: null, category_slug: '仪表盘', name_zh: '仪表盘' },
  { kind: 'software', domain_id: null, category_slug: '日志', name_zh: '日志' },
  { kind: 'software', domain_id: null, category_slug: '其他', name_zh: '其他' },
  // 通用协议分类
  { kind: 'protocol', domain_id: null, category_slug: '数字语音', name_zh: '数字语音' },
  { kind: 'protocol', domain_id: null, category_slug: '数据链', name_zh: '数据链' },
  { kind: 'protocol', domain_id: null, category_slug: '遥测', name_zh: '遥测' },
  { kind: 'protocol', domain_id: null, category_slug: '定位', name_zh: '定位' },
  { kind: 'protocol', domain_id: null, category_slug: '图像', name_zh: '图像' },
  { kind: 'protocol', domain_id: null, category_slug: '时频', name_zh: '时频' },
  { kind: 'protocol', domain_id: null, category_slug: '其他', name_zh: '其他' },
  // 水声领域专属分类
  { kind: 'software', domain_id: 'underwater_acoustic', category_slug: '声学处理', name_zh: '声学信号处理' },
  { kind: 'software', domain_id: 'underwater_acoustic', category_slug: '被动监测', name_zh: '被动声学监测' },
  { kind: 'software', domain_id: 'underwater_acoustic', category_slug: '流服务', name_zh: '数据流/在线服务' },
  { kind: 'software', domain_id: 'underwater_acoustic', category_slug: '建模仿真', name_zh: '声传播建模/仿真' },
  { kind: 'protocol', domain_id: 'underwater_acoustic', category_slug: '水声通信', name_zh: '水声通信制式' },
  { kind: 'hardware', domain_id: 'underwater_acoustic', category_slug: '水听器', name_zh: '水听器' },
  { kind: 'hardware', domain_id: 'underwater_acoustic', category_slug: '声学modem', name_zh: '声学 Modem' },
  { kind: 'hardware', domain_id: 'underwater_acoustic', category_slug: '声呐', name_zh: '声呐' },
  { kind: 'hardware', domain_id: 'underwater_acoustic', category_slug: '采集器', name_zh: '采集/记录器' },
  // 水下机器人专属分类
  { kind: 'software', domain_id: 'underwater_robot', category_slug: '控制固件', name_zh: '控制/自驾固件' },
  { kind: 'software', domain_id: 'underwater_robot', category_slug: '地面站', name_zh: '地面站/操控端' },
  { kind: 'hardware', domain_id: 'underwater_robot', category_slug: 'rov平台', name_zh: 'ROV/AUV 平台' },
  { kind: 'hardware', domain_id: 'underwater_robot', category_slug: '推进器', name_zh: '推进器/执行器' },
  // 卫星领域专属分类
  { kind: 'software', domain_id: 'satellite_sdr', category_slug: '地面站', name_zh: '地面站软件' },
  { kind: 'software', domain_id: 'satellite_sdr', category_slug: '跟踪预报', name_zh: '跟踪/预报' },
  { kind: 'software', domain_id: 'satellite_sdr', category_slug: '解调解码', name_zh: '卫星解调/解码' },
  // 潜艇领域专属分类
  { kind: 'hardware', domain_id: 'submarine_signal', category_slug: 'vlf接收', name_zh: 'VLF/ELF 接收' },
  { kind: 'hardware', domain_id: 'submarine_signal', category_slug: '声学阵列', name_zh: '声学阵列/拖曳阵' },
  // 通用硬件分类
  { kind: 'hardware', domain_id: null, category_slug: '接收机', name_zh: '接收机' },
  { kind: 'hardware', domain_id: null, category_slug: '传感器', name_zh: '传感器' },
  { kind: 'hardware', domain_id: null, category_slug: '天线', name_zh: '天线' },
  { kind: 'hardware', domain_id: null, category_slug: '其他', name_zh: '其他' },
];

/**
 * 分类归一（category canonicalization）。
 *
 * 目标：LLM 抽取/人工都可能对同一概念给出近义或变体分类（如「声纳/声呐/侧扫声呐」「收发机/收发器/收发信机」
 * 「客户端 (Python)/客户端 (Raspberry Pi)」）。若原样入库会导致分类无限增殖、看板杂乱。
 * 因此在写入实体 category 前统一走 canonicalizeCategory：
 *   ① 先按 kind 剥离括号后缀、归一化空白；
 *   ② 命中「标准分类」(CATEGORIES 的 slug) → 用标准写法；
 *   ③ 命中别名表 CATEGORY_ALIASES → 归并到标准分类；
 *   ④ 否则保留（允许扩展新分类），空值回退「其他」。
 *
 * 新增目标/新分类时：优先在 CATEGORIES 登记标准分类，并把常见变体写进 CATEGORY_ALIASES，即可自动并入。
 */
export const CATEGORY_ALIASES: Record<CategoryDef['kind'], Record<string, string>> = {
  software: {
    解协议: '解码器', 解码: '解码器', 译码: '解码器', decoder: '解码器', decode: '解码器', 'decoding': '解码器',
    仿真: '建模仿真', 建模: '建模仿真', simulation: '建模仿真', modeling: '建模仿真',
    propagation: '建模仿真', antenna_simulator: '建模仿真', 传播建模: '建模仿真',
    dashboard: '仪表盘', 面板: '仪表盘', panel: '仪表盘', web前端: '仪表盘', 配置前端: '仪表盘',
    framework: '框架', 库: '框架', library: '框架', sdk: '框架',
    logging: '日志', logger: '日志', 记录: '日志',
    接收: 'sdr_rx', sdr接收: 'sdr_rx', 接收软件: 'sdr_rx', 'sdr_processing': 'sdr_rx',
    发射: 'sdr_tx', sdr发射: 'sdr_tx',
    服务器: '流服务', 服务端: '流服务', server: '流服务', 监控服务器: '流服务',
    网络无线电服务器: '流服务', radio_server: '流服务', radio_network: '流服务', 在线服务: '流服务',
    信号处理: '声学处理', dsp: '声学处理', dsp_audio: '声学处理',
    工具: '辅助工具', utility: '辅助工具', tool: '辅助工具', 教学工具: '辅助工具',
  },
  protocol: {
    数据链路: '数据链', 数据: '数据链', datalink: '数据链',
    voip: '数字语音', 模拟语音: '数字语音', 语音: '数字语音',
    水声调制: '水声通信', 水声通信制式: '水声通信', 潜艇通信: '水声通信',
    radar_waveform: '雷达', radar: '雷达',
    压缩: '压缩协议', 图像压缩: '压缩协议',
    导航定位: '定位', navigation: '定位', 导航: '定位',
  },
  hardware: {
    声纳: '声呐', sonar: '声呐', 侧扫声呐: '声呐', 多波束: '声呐', echosounder: '声呐', 回声测深仪: '声呐',
    声学调制解调器: '声学modem', 水声modem: '声学modem', 调制解调器: '声学modem',
    'acoustic_modem': '声学modem', 'acoustic modem': '声学modem', 水声通信机: '声学modem', 水下电话: '声学modem',
    hydrophone: '水听器', 水听器阵列: '水听器', 听音器: '水听器', 声学浮标: '水听器',
    收发机: '收发信机', 收发器: '收发信机', 收发转换器: '收发信机', 收发机套件: '收发信机', transceiver: '收发信机', 电台套件: '收发信机',
    记录仪: '采集器', 数据记录仪: '采集器', 采集记录器: '采集器', recorder: '采集器', 记录器: '采集器', 数据采集器: '采集器',
    receiver: '接收机', 接收器: '接收机', sdr接收机: '接收机', 'sdr设备': '接收机', 'sdr硬件': '接收机', 'sdr_addon': '接收机', sdr: '接收机',
    sensor: '传感器', 传感器件: '传感器', 换能器: '传感器',
    antenna: '天线', '天线/馈源': '天线', 馈源: '天线',
    手持电台: '电台', '电台/对讲机': '电台', 对讲机: '电台', 移动无线电台: '电台', 移动电台: '电台',
    发射机: '发射系统', 信号发生器: '发射系统', 信标: '发射系统', '信标/发射机': '发射系统',
  },
};

/** 各 kind 的「标准分类」slug 集合（大小写无关映射到 CATEGORIES 中登记的写法）。 */
const KNOWN_CATEGORY_BY_KIND: Record<CategoryDef['kind'], Map<string, string>> = (() => {
  const m: Record<CategoryDef['kind'], Map<string, string>> = { software: new Map(), protocol: new Map(), hardware: new Map() };
  for (const c of CATEGORIES) m[c.kind].set(c.category_slug.toLowerCase(), c.category_slug);
  // 别名目标也算作标准写法（即使未在 CATEGORIES 单独登记，如「收发信机」「电台」「雷达」）。
  for (const kind of Object.keys(CATEGORY_ALIASES) as CategoryDef['kind'][]) {
    for (const canonical of Object.values(CATEGORY_ALIASES[kind])) m[kind].set(canonical.toLowerCase(), canonical);
  }
  return m;
})();

/** 去掉括号后缀（"客户端 (Python)"→"客户端"）、归一化空白。 */
function stripCategory(raw: string): string {
  return raw
    .replace(/[（(][^（()]*[)）]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** 把任意分类字符串归一到标准分类：命中标准/别名则归并，否则保留（可扩展），空值回退「其他」。 */
export function canonicalizeCategory(kind: CategoryDef['kind'], raw: string | null | undefined): string {
  const base = stripCategory((raw ?? '').trim());
  if (!base) return '其他';
  const key = base.toLowerCase();
  const known = KNOWN_CATEGORY_BY_KIND[kind];
  if (known.has(key)) return known.get(key)!;
  const alias = CATEGORY_ALIASES[kind]?.[key];
  if (alias) return alias;
  return base;
}

export interface DomainScore {
  domain_id: string;
  score: number;
}

/**
 * 规则化领域判定：对小写文本做关键词子串命中计数。
 * 命中子域时，自动给其父域也计一分（保证层级聚合）。返回按分降序、score>=minScore 的领域。
 */
export function classifyDomains(text: string | null | undefined, minScore = 1): DomainScore[] {
  const t = (text ?? '').toLowerCase();
  if (!t.trim()) return [];
  const score = new Map<string, number>();
  for (const d of DOMAINS) {
    let hits = 0;
    for (const kw of d.keywords) {
      if (kw && t.includes(kw.toLowerCase())) hits++;
    }
    if (hits > 0) {
      score.set(d.domain_id, (score.get(d.domain_id) ?? 0) + hits);
      if (d.parent_id) score.set(d.parent_id, (score.get(d.parent_id) ?? 0) + 1);
    }
  }
  return [...score.entries()]
    .filter(([, s]) => s >= minScore)
    .map(([domain_id, s]) => ({ domain_id, score: s }))
    .sort((a, b) => b.score - a.score);
}

/** 主域：命中分最高者（并列时取更“具体”的子域，即有 parent 的优先）。无命中返回 null。 */
export function primaryDomain(text: string | null | undefined): string | null {
  const ds = classifyDomains(text);
  if (!ds.length) return null;
  const top = ds[0].score;
  const tied = ds.filter((d) => d.score === top);
  const specific = tied.find((d) => DOMAIN_BY_ID.get(d.domain_id)?.parent_id);
  return (specific ?? tied[0]).domain_id;
}

export function isKnownDomain(id: string | null | undefined): boolean {
  return !!id && DOMAIN_BY_ID.has(id);
}
