import { parentPort } from 'node:worker_threads';
import { settings } from '../config.js';

/**
 * BGE 推理 worker 线程入口：transformers.js pipeline 的加载与前向都在本线程执行。
 * onnxruntime-node 前向是同步原生调用，放主线程会阻塞事件循环
 * （fetch 的 reader.read() 推不动、AbortController 定时器不触发），
 * 隔离到 worker 后主线程只做消息 RPC，抓取/定时器始终响应。
 *
 * 协议：
 *   收 { id, texts: string[] } → 回 { id, vectors: number[][] } 或 { id, error }
 *   加载完成/失败回一次 { type: 'ready', error? }
 */

export interface BgeWorkerRequest {
  id: number;
  texts: string[];
}

export type BgeWorkerResponse =
  | { type: 'ready'; error?: string }
  | { id: number; vectors: number[][] }
  | { id: number; error: string };

const port = parentPort;

async function loadExtractor(): Promise<(texts: string[], opts: object) => Promise<unknown>> {
  const mod: any = await import('@huggingface/transformers');
  mod.env.remoteHost = 'https://hf-mirror.com'; // 国内镜像；直连 huggingface.co 会 SSL 失败
  if (settings.HF_CACHE_DIR) mod.env.cacheDir = settings.HF_CACHE_DIR; // 持久化模型缓存（容器挂命名卷）
  if (settings.HF_LOCAL_ONLY) mod.env.allowRemoteModels = false; // 只读本地缓存，不联网
  const pipeline = mod.pipeline ?? mod.default?.pipeline;
  return pipeline('feature-extraction', 'Xenova/bge-m3');
}

/** [n, dim] 张量按行还原为 number[][]。 */
export function tensorToVectors(res: unknown, count: number): number[][] {
  const data = Array.from(((res as { data?: ArrayLike<number> })?.data ?? res) as ArrayLike<number>).map(Number);
  const dim = data.length / count;
  const out: number[][] = [];
  for (let j = 0; j < count; j++) out.push(data.slice(j * dim, (j + 1) * dim));
  return out;
}

if (port) {
  const extractorPromise = loadExtractor();
  extractorPromise.then(
    () => port.postMessage({ type: 'ready' } satisfies BgeWorkerResponse),
    (e) => port.postMessage({ type: 'ready', error: (e as Error)?.message ?? String(e) } satisfies BgeWorkerResponse),
  );
  port.on('message', async ({ id, texts }: BgeWorkerRequest) => {
    try {
      const extractor = await extractorPromise;
      const res = await extractor(texts, { pooling: 'mean', normalize: true });
      port.postMessage({ id, vectors: tensorToVectors(res, texts.length) } satisfies BgeWorkerResponse);
    } catch (e) {
      port.postMessage({ id, error: (e as Error)?.message ?? String(e) } satisfies BgeWorkerResponse);
    }
  });
}
