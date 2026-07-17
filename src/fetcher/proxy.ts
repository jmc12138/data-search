import { Agent, buildConnector, type Dispatcher } from 'undici';
import { SocksClient } from 'socks';
import { settings } from '../config.js';

/**
 * 抓取专用 socks5 代理 dispatcher（请求级）：只有页面抓取/robots 走它，
 * 同进程的 LLM/Serper/Triton 请求不受影响（对比 proxychains 的进程级全量劫持）。
 * 目标域名交给代理端解析（remote DNS，socks5 CONNECT 带域名），与 proxychains proxy_dns 行为一致。
 */
let dispatcher: Dispatcher | null | undefined;

function buildSocksAgent(): Agent {
  const tlsUpgrade = buildConnector({ timeout: 15_000 });
  return new Agent({
    connect(opts, callback) {
      const port = Number(opts.port) || (opts.protocol === 'https:' ? 443 : 80);
      SocksClient.createConnection({
        proxy: { type: 5, host: settings.CRAWL_PROXY.HOST, port: settings.CRAWL_PROXY.PORT },
        command: 'connect',
        destination: { host: opts.hostname, port },
        timeout: 15_000,
      }).then(
        ({ socket }) => {
          if (opts.protocol === 'https:') {
            // 复用 undici 内置 connector 在 socks 隧道上做 TLS 升级
            tlsUpgrade({ ...opts, httpSocket: socket }, callback);
          } else {
            // 明文 http：socks 隧道即最终 socket（undici 断言 httpSocket 仅限 TLS 升级）
            callback(null, socket);
          }
        },
        (err: Error) => callback(err, null),
      );
    },
  });
}

export function crawlDispatcher(): Dispatcher | undefined {
  if (dispatcher === undefined) {
    dispatcher = settings.CRAWL_PROXY.ENABLED ? buildSocksAgent() : null;
  }
  return dispatcher ?? undefined;
}

/** Playwright 用的代理地址（chromium --proxy-server 支持 socks5，域名由代理端解析）。 */
export function crawlProxyServer(): string | undefined {
  return settings.CRAWL_PROXY.ENABLED
    ? `socks5://${settings.CRAWL_PROXY.HOST}:${settings.CRAWL_PROXY.PORT}`
    : undefined;
}
