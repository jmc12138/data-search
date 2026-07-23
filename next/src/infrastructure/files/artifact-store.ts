import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { AppError } from '../../domain/errors.js';

export interface StoredArtifactBody {
  readonly storageKey: string;
  readonly contentHash: string;
  readonly byteLength: number;
}

export interface FileArtifactStoreOptions {
  readonly rootDir: string;
  readonly maxBytes: number;
}

function artifactError(code: string, message: string, cause?: unknown): AppError {
  return new AppError({ code, message, retryable: false, cause });
}

function validateSignal(signal?: AbortSignal): void {
  if (signal?.aborted) throw new DOMException('操作已取消', 'AbortError');
}

export class FileArtifactStore {
  readonly #rootDir: string;
  readonly #maxBytes: number;

  constructor(options: FileArtifactStoreOptions) {
    if (!options.rootDir.trim()) throw artifactError('ARTIFACT_STORE_CONFIG_INVALID', 'rootDir 不能为空');
    if (!Number.isSafeInteger(options.maxBytes) || options.maxBytes < 1) {
      throw artifactError('ARTIFACT_STORE_CONFIG_INVALID', 'maxBytes 必须是正安全整数');
    }
    this.#rootDir = resolve(options.rootDir);
    this.#maxBytes = options.maxBytes;
  }

  async put(body: Uint8Array, signal?: AbortSignal): Promise<StoredArtifactBody> {
    validateSignal(signal);
    const bytes = Buffer.from(body);
    if (bytes.byteLength > this.#maxBytes) {
      throw artifactError('ARTIFACT_TOO_LARGE', `artifact 超过 ${this.#maxBytes} bytes`);
    }
    const digest = createHash('sha256').update(bytes).digest('hex');
    const storageKey = `sha256/${digest}`;
    const target = this.targetPath(storageKey);
    try {
      await mkdir(dirname(target), { recursive: true });
      try {
        const existing = await readFile(target);
        if (!existing.equals(bytes)) {
          throw artifactError('ARTIFACT_STORAGE_CONFLICT', `storageKey 内容冲突: ${storageKey}`);
        }
        return Object.freeze({ storageKey, contentHash: `sha256:${digest}`, byteLength: bytes.byteLength });
      } catch (cause) {
        if (cause instanceof AppError || (cause as NodeJS.ErrnoException)?.code !== 'ENOENT') throw cause;
      }
      validateSignal(signal);
      const temporary = `${target}.${randomUUID()}.tmp`;
      try {
        await writeFile(temporary, bytes, { flag: 'wx', signal });
        validateSignal(signal);
        await rename(temporary, target);
      } catch (cause) {
        await unlink(temporary).catch(() => undefined);
        if ((cause as NodeJS.ErrnoException)?.code !== 'EEXIST') throw cause;
      }
      return Object.freeze({ storageKey, contentHash: `sha256:${digest}`, byteLength: bytes.byteLength });
    } catch (cause) {
      if (cause instanceof AppError) throw cause;
      throw artifactError('ARTIFACT_STORE_WRITE_FAILED', `artifact 写入失败: ${storageKey}`, cause);
    }
  }

  async read(storageKey: string, signal?: AbortSignal): Promise<Buffer> {
    validateSignal(signal);
    const target = this.targetPath(storageKey);
    try {
      const body = await readFile(target);
      if (body.byteLength > this.#maxBytes) throw artifactError('ARTIFACT_TOO_LARGE', 'artifact 超过读取上限');
      return body;
    } catch (cause) {
      if (cause instanceof AppError) throw cause;
      throw artifactError('ARTIFACT_STORE_READ_FAILED', `artifact 读取失败: ${storageKey}`, cause);
    }
  }

  private targetPath(storageKey: string): string {
    if (!/^sha256\/[a-f0-9]{64}$/.test(storageKey)) {
      throw artifactError('ARTIFACT_STORAGE_KEY_INVALID', 'storageKey 格式无效');
    }
    const target = resolve(join(this.#rootDir, storageKey));
    const fromRoot = relative(this.#rootDir, target);
    if (!fromRoot || fromRoot.startsWith('..') || isAbsolute(fromRoot)) {
      throw artifactError('ARTIFACT_STORAGE_KEY_INVALID', 'storageKey 越界');
    }
    return target;
  }
}
