/* ============================================================
 * CLI 入参解析的小工具：统一的非负整数 / 必填字符串校验。
 * 抛 ArgError（被各命令的 catch 捕获后转成红字提示 + exit(1)），
 * 不在此处直接 process.exit，便于单测。
 * ============================================================ */

/** 入参错误（区别于其它异常：只打印 message，不打印整段 stack）。 */
export class ArgError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ArgError';
  }
}

/**
 * 把字符串解析为非负整数；非法（负数/小数/科学计数/非数字/空/缺失）一律抛 ArgError。
 * 用正则而非 Number()，避免 Number('')===0、Number('1e3')===1000 等 JS 隐式坑。
 */
export function parseNonNegInt(raw: unknown, flag: string): number {
  if (typeof raw !== 'string' || !/^\d+$/.test(raw.trim())) {
    throw new ArgError(`${flag} 需要一个非负整数，收到: ${JSON.stringify(raw)}`);
  }
  return Number(raw.trim());
}

/** 把字符串解析为 [0,1] 区间的浮点数（如 --threshold）；非数字/越界一律抛 ArgError。 */
export function parseUnitFloat(raw: unknown, flag: string): number {
  const n = typeof raw === 'string' ? Number(raw.trim()) : NaN;
  if (typeof raw !== 'string' || !raw.trim() || !Number.isFinite(n) || n < 0 || n > 1) {
    throw new ArgError(`${flag} 需要一个 [0,1] 的小数，收到: ${JSON.stringify(raw)}`);
  }
  return n;
}

/** 把字符串解析为正浮点数（如 --budget 的美元数）；非数字/<=0 一律抛 ArgError。 */
export function parsePositiveFloat(raw: unknown, flag: string): number {
  const n = typeof raw === 'string' ? Number(raw.trim()) : NaN;
  if (typeof raw !== 'string' || !raw.trim() || !Number.isFinite(n) || n <= 0) {
    throw new ArgError(`${flag} 需要一个大于 0 的数，收到: ${JSON.stringify(raw)}`);
  }
  return n;
}

/** 必填字符串参数（如 --db 的路径）；缺失/空白抛 ArgError。返回去首尾空白后的值。 */
export function parseRequiredString(raw: unknown, flag: string): string {
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new ArgError(`${flag} 需要一个非空值，收到: ${JSON.stringify(raw)}`);
  }
  return raw.trim();
}
