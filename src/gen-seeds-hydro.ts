/* 临时：为「水声/声波/潜艇信号 + 带网口」主题用项目自带 Serper 生成去重种子。 */
import { writeFileSync } from 'node:fs';
import { SerperSearch } from './retriever/serper-search.js';

const QUERIES: string[] = [
  // 水声 / 水下声学 / hydrophone
  '水声通信 modem 设备',
  'underwater acoustic communication modem',
  '水下声学 声呐 软件',
  '水声 信号处理 开源',
  'hydrophone network data server stream',
  'hydrophone ethernet network streaming server',
  'passive acoustic monitoring software',
  'PAMGuard passive acoustic monitoring',
  'raspberry pi hydrophone recorder network',
  'orcasound hydrophone live stream',
  'ocean acoustic monitoring hydrophone live',
  'OOI hydrophone data portal',
  '海洋声学 观测 数据 平台',
  '水听器 阵列 数据采集 网络',
  '水声 传感器 网络 服务端',
  'underwater acoustic sensor network',
  'distributed acoustic sensing DAS underwater',
  'ocean sound observatory data stream',
  // 声波 / 声学信号
  'acoustic signal processing open source',
  '声波 信号 采集 网络 设备',
  'sonar open source software',
  'acoustic sensor ethernet server live data',
  // 潜艇信号
  'submarine signal detection receiver',
  '潜艇 通信 甚低频 VLF 信号 接收',
  'VLF ELF submarine communication receiver SDR',
  'anti-submarine warfare acoustic sensor',
  'SOSUS hydrophone array network',
  'underwater glider acoustic modem network',
  // 带网口 / 网络可达
  '带网口 水声 接收 设备 服务端',
  'network hydrophone server remote access',
];

async function main() {
  const s = new SerperSearch();
  const seen = new Set<string>();
  const urls: string[] = [];
  for (const q of QUERIES) {
    try {
      const hits = await s.search(q, { pages: 2 });
      for (const h of hits) {
        const u = (h.url || '').trim();
        if (!u || !/^https?:\/\//i.test(u)) continue;
        const key = u.replace(/[#?].*$/, '').replace(/\/+$/, '').toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        urls.push(u);
      }
      console.error(`[q] ${q} -> total unique ${urls.length}`);
    } catch (e) {
      console.error(`[q-fail] ${q}: ${(e as Error).message}`);
    }
  }
  const header = '# 水声/声波/潜艇信号/带网口 — 自动生成种子\n';
  writeFileSync('data/seed-underwater-acoustic.txt', header + urls.join('\n') + '\n');
  console.error(`\nWROTE ${urls.length} seeds -> data/seed-underwater-acoustic.txt`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
