/**
 * Phase 0 连通性探针：验证三件外部依赖是否可用。
 *   ① DeepSeek v4-flash / v4-pro 真实可调（确认 model id）
 *   ② Serper key 有效
 *   ③ HTTPS_PROXY（若设置）能通
 *
 * 用法: npm run probe
 */
import { completeDeepseek, labelModel, initProxy, MODEL_FLASH, MODEL_PRO, MODEL_ZHIPU, MODEL_QWEN } from './llm.js';
import { classifyPageViaQwen } from './classification/qwen-classifier.js';
import { settings } from './config.js';

type Result = { name: string; ok: boolean; detail: string };

async function check(name: string, fn: () => Promise<string>): Promise<Result> {
  try {
    const detail = await fn();
    console.log(`✅ ${name}: ${detail}`);
    return { name, ok: true, detail };
  } catch (e) {
    const detail = e instanceof Error ? e.message : String(e);
    // 截断过长的错误（如完整 stack）
    const short = detail.split('\n')[0].slice(0, 300);
    console.log(`❌ ${name}: ${short}`);
    return { name, ok: false, detail: short };
  }
}

async function main(): Promise<void> {
  initProxy();
  console.log('--- Phase 0 连通性探针 ---');
  console.log(`代理: HTTPS_PROXY=${settings.HTTPS_PROXY || '(空, 直连)'}`);
  console.log(`NO_PROXY=${settings.NO_PROXY}`);
  console.log(`模型: flash=${MODEL_FLASH}  pro=${MODEL_PRO}  zhipu=${MODEL_ZHIPU}`);
  console.log(`本地 Qwen4B 分类服务: ${MODEL_QWEN} @ ${settings.QWEN_CLASSIFIER_URL}\n`);

  const results: Result[] = [];

  // ① DeepSeek
  if (!settings.DEEPSEEK_API_KEY) {
    console.log('⚠️  DEEPSEEK_API_KEY 未设置（请在 .env 填入），跳过 DeepSeek 验证\n');
  } else {
    results.push(
      await check(`DeepSeek flash (${MODEL_FLASH})`, async () => {
        const r = await completeDeepseek(
          MODEL_FLASH,
          'You are a connectivity probe.',
          [{ role: 'user', content: '回复两个字符: OK' }],
          64,
        );
        return `content=${JSON.stringify(r.text)} in=${r.usage.prompt_tokens} out=${r.usage.completion_tokens}`;
      }),
    );
    results.push(
      await check(`DeepSeek pro (${MODEL_PRO})`, async () => {
        const r = await completeDeepseek(
          MODEL_PRO,
          'You are a connectivity probe.',
          [{ role: 'user', content: '回复两个字符: OK' }],
          64,
        );
        return `content=${JSON.stringify(r.text)} in=${r.usage.prompt_tokens} out=${r.usage.completion_tokens}`;
      }),
    );
  }

  // ①' 智谱 GLM（Anthropic 兼容端点，coding plan 覆盖 glm-5.2，打标签默认模型）
  if (!settings.ZHIPU_API_KEY) {
    console.log('⚠️  ZHIPU_API_KEY 未设置（请在 .env 填入），跳过 智谱 GLM 验证\n');
  } else {
    results.push(
      await check(`智谱 GLM (${MODEL_ZHIPU} @ anthropic)`, async () => {
        const LM = labelModel('glm-5.2');
        const { text, usage } = await LM.complete(
          'You are a connectivity probe.',
          [{ role: 'user', content: '只回复两个字符: OK' }],
          64,
        );
        return `content=${JSON.stringify(text)} in=${usage.prompt_tokens} out=${usage.completion_tokens} cache=${usage.prompt_cache_hit_tokens ?? 0}`;
      }),
    );
  }

  // ①'' 本地 Qwen4B 分类服务（serve.py /classify 或 Triton KServe v2）。
  // 按实际配置的端点（settings，含默认值）做就绪探测：显式设了 env 但不可达要报失败；
  // 未显式设置且服务没起，才跳过（默认离线打标不依赖它）。
  const qwenReachable = await (async () => {
    try {
      const u = new URL(settings.QWEN_CLASSIFIER_URL);
      const healthPath = u.pathname.includes('/v2/models/') ? '/v2/health/ready' : '/health';
      const res = await fetch(`${u.origin}${healthPath}`, { signal: AbortSignal.timeout(3000) });
      return res.ok;
    } catch {
      return false;
    }
  })();
  if (!process.env.QWEN_CLASSIFIER_URL && !qwenReachable) {
    console.log(`⚪ 本地 Qwen4B 分类服务未启动（${settings.QWEN_CLASSIFIER_URL} 不可达）且未显式配置，跳过验证（默认离线打标不依赖它）\n`);
  } else {
    results.push(
      await check(`本地 Qwen4B 分类服务 (${MODEL_QWEN} @ ${settings.QWEN_CLASSIFIER_URL})`, async () => {
        const label = await classifyPageViaQwen({
          domain: 'probe.local',
          title: 'connectivity probe',
          text: '这是一段用于连通性探测的示例网页正文。',
        });
        return `label: asset=${label.is_asset} discovery=${label.is_discovery} role=${label.role ?? '-'}`;
      }),
    );
  }

  // ② Serper
  if (!settings.SERPER_API_KEY) {
    console.log('⚠️  SERPER_API_KEY 未设置，跳过 Serper 验证\n');
  } else {
    results.push(
      await check('Serper (google.serper.dev)', async () => {
        const res = await fetch('https://google.serper.dev/search', {
          method: 'POST',
          headers: {
            'X-API-KEY': settings.SERPER_API_KEY,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ q: 'kiwisdr receiver', num: 3 }),
        });
        if (!res.ok) {
          const body = await res.text();
          throw new Error(`HTTP ${res.status} ${body.slice(0, 160)}`);
        }
        const j = (await res.json()) as { organic?: Array<{ link?: string; title?: string }> };
        const n = j.organic?.length ?? 0;
        const first = j.organic?.[0]?.link ?? '(无)';
        return `${n} hits, first=${first}`;
      }),
    );
  }

  console.log('\n--- 结论 ---');
  if (results.length === 0) {
    console.log('⚪ 没有可验证项（请先在 .env 配置 DEEPSEEK_API_KEY 与 SERPER_API_KEY）');
    return;
  }
  const passed = results.filter((r) => r.ok).length;
  if (passed === results.length) {
    console.log(`🟢 全部通过 (${passed}/${results.length}) — 可进入下一步`);
  } else {
    console.log(`🟡 ${passed}/${results.length} 通过 — 未通过项见上方 ❌`);
    console.log('排查提示: DeepSeek model id 错→改 .env 的 *_MODEL_*；Serper/境外站不通→设 HTTPS_PROXY');
  }
}

main().catch((e) => {
  console.error('探针异常:', e);
  process.exit(1);
});
