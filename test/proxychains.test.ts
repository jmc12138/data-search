import { describe, expect, it } from 'vitest';
import { proxychainsFileContent, type ProxychainsConfig } from '../src/proxychains.js';

describe('proxychains 配置', () => {
  it('生成容器内可用配置并绕过本地/内网地址', () => {
    const cfg: ProxychainsConfig = {
      enabled: true,
      bin: '/usr/bin/proxychains4',
      configFile: 'data/proxychains.conf',
      proxyType: 'socks5',
      proxyHost: 'host.docker.internal',
      proxyPort: 29999,
    };
    const text = proxychainsFileContent(cfg);
    expect(text).toContain('proxy_dns');
    expect(text).toContain('localnet 127.0.0.0/255.0.0.0');
    expect(text).toContain('localnet 10.0.0.0/255.0.0.0');
    expect(text).toContain('localnet 172.16.0.0/255.240.0.0');
    expect(text).toContain('localnet 192.168.0.0/255.255.0.0');
    expect(text).toContain('socks5 host.docker.internal 29999');
  });
});
