/** 看板前端：CSS/JS/HTML 拆分存放，运行时拼装为完整 HTML 返回。
 *  轮询 /api/snapshot 刷新。四项导航：软件(代码) / 协议 / 资产(可达实例) / 聚合站。 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

let _cachedHtml: string | null = null;
let _cachedMtime = 0;

/** 惰性读取并缓存看板 HTML：静态资源 mtime 变化时自动失效（改看板无需重启进程）。
 *  避免模块顶层 readFileSync 导致 tsc 编译后 dist/ 缺少静态资源而 ENOENT。 */
export function getDashboardHtml(): string {
  const mtime = Math.max(
    fs.statSync(path.join(__dirname, 'styles.css')).mtimeMs,
    fs.statSync(path.join(__dirname, 'index.html')).mtimeMs,
    fs.statSync(path.join(__dirname, 'client.js')).mtimeMs,
  );
  if (_cachedHtml && mtime === _cachedMtime) return _cachedHtml;
  const styles = fs.readFileSync(path.join(__dirname, 'styles.css'), 'utf-8');
  const html = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf-8');
  const script = fs.readFileSync(path.join(__dirname, 'client.js'), 'utf-8');
  _cachedHtml = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>data-search · SDR 资产发现看板</title>
<style>${styles}</style>
</head>
<body>
${html}
<script>${script}</script>
</body>
</html>`;
  _cachedMtime = mtime;
  return _cachedHtml;
}
