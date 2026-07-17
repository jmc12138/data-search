import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { isIP } from 'node:net';
import { settings } from './config.js';

const FLAG = 'DATASEARCH_UNDER_PROXYCHAINS';

export interface ProxychainsConfig {
  enabled: boolean;
  bin: string;
  configFile: string;
  proxyType: string;
  proxyHost: string;
  proxyPort: number;
}

export function crawlProxychainsConfig(): ProxychainsConfig {
  return {
    enabled: Boolean(settings.CRAWL_USE_PROXYCHAINS),
    bin: settings.PROXYCHAINS_BIN,
    configFile: settings.PROXYCHAINS_CONFIG_FILE,
    proxyType: settings.PROXYCHAINS_PROXY_TYPE,
    proxyHost: settings.PROXYCHAINS_PROXY_HOST,
    proxyPort: settings.PROXYCHAINS_PROXY_PORT,
  };
}

export function proxychainsFileContent(cfg: ProxychainsConfig, directIps: string[] = []): string {
  return [
    'strict_chain',
    'proxy_dns',
    'tcp_read_time_out 15000',
    'tcp_connect_time_out 8000',
    'localnet 127.0.0.0/255.0.0.0',
    'localnet 10.0.0.0/255.0.0.0',
    'localnet 172.16.0.0/255.240.0.0',
    'localnet 192.168.0.0/255.255.0.0',
    // 直连域名的当前 IP（PROXYCHAINS_DIRECT_HOSTS）：连这些 IP 不进代理。
    ...directIps.map((ip) => `localnet ${ip}/255.255.255.255`),
    '',
    '[ProxyList]',
    `${cfg.proxyType} ${cfg.proxyHost} ${cfg.proxyPort}`,
    '',
  ].join('\n');
}

/** 用 getent 把直连域名解析成 IPv4 列表（启动时、尚未进 proxychains，getaddrinfo 未被劫持）。 */
export function resolveDirectHostIps(hosts: readonly string[]): string[] {
  const ips: string[] = [];
  for (const host of hosts) {
    const result = spawnSync('getent', ['ahostsv4', host], { encoding: 'utf8' });
    for (const line of (result.stdout ?? '').split('\n')) {
      const ip = line.trim().split(/\s+/)[0];
      if (ip && isIP(ip) && !ips.includes(ip)) ips.push(ip);
    }
  }
  return ips;
}

export function ensureProxychainsFile(cfg: ProxychainsConfig): string {
  const path = resolve(cfg.configFile);
  let proxyHost = cfg.proxyHost;
  if (!isIP(proxyHost)) {
    const result = spawnSync('getent', ['ahostsv4', proxyHost], { encoding: 'utf8' });
    const resolved = result.stdout?.trim().split(/\s+/)[0];
    if (!resolved || !isIP(resolved)) {
      throw new Error(`无法解析 proxychains 代理主机: ${proxyHost}`);
    }
    proxyHost = resolved;
  }
  mkdirSync(dirname(path), { recursive: true });
  const directIps = resolveDirectHostIps(settings.PROXYCHAINS_DIRECT_HOSTS);
  writeFileSync(path, proxychainsFileContent({ ...cfg, proxyHost }, directIps), 'utf8');
  return path;
}

export function reexecWithProxychainsIfNeeded(argv: string[] = process.argv): void {
  const cfg = crawlProxychainsConfig();
  if (!cfg.enabled || process.env[FLAG] === '1') return;
  const configPath = ensureProxychainsFile(cfg);
  const result = spawnSync(cfg.bin, ['-f', configPath, process.execPath, ...process.execArgv, ...argv.slice(1)], {
    stdio: 'inherit',
    env: { ...process.env, [FLAG]: '1' },
  });
  if (result.error) throw result.error;
  process.exit(result.status ?? 1);
}

export function proxychainsStatus(): string {
  const cfg = crawlProxychainsConfig();
  return cfg.enabled
    ? `proxychains=on (${cfg.proxyType} ${cfg.proxyHost}:${cfg.proxyPort})`
    : 'proxychains=off';
}
