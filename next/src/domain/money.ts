const MICROS_PER_USD = 1_000_000n;

export class Money {
  readonly currency = 'USD' as const;

  private constructor(readonly micros: bigint) {
    if (micros < 0n) throw new Error('Money 不能为负数');
    Object.freeze(this);
  }

  static zero(): Money {
    return new Money(0n);
  }

  static fromMicros(value: bigint | number | string): Money {
    let micros: bigint;
    try {
      if (typeof value === 'number' && !Number.isSafeInteger(value)) {
        throw new Error('number 必须是安全整数');
      }
      micros = BigInt(value);
    } catch (error) {
      throw new Error(`无效微美元金额: ${String(value)}`, { cause: error });
    }
    return new Money(micros);
  }

  static fromUsd(value: string): Money {
    if (/^-/.test(value)) throw new Error('Money 不能为负数');
    const match = /^(\d+)(?:\.(\d+))?$/.exec(value);
    if (!match) throw new Error(`无效美元金额: ${value}`);
    const fraction = match[2] ?? '';
    if (fraction.length > 6) throw new Error('美元金额最多 6 位小数');
    const micros = BigInt(match[1]) * MICROS_PER_USD + BigInt(fraction.padEnd(6, '0') || '0');
    return new Money(micros);
  }

  add(other: Money): Money {
    return new Money(this.micros + other.micros);
  }

  subtract(other: Money): Money {
    return new Money(this.micros - other.micros);
  }

  compare(other: Money): -1 | 0 | 1 {
    if (this.micros === other.micros) return 0;
    return this.micros < other.micros ? -1 : 1;
  }

  toUsdString(): string {
    const whole = this.micros / MICROS_PER_USD;
    const fraction = (this.micros % MICROS_PER_USD).toString().padStart(6, '0');
    return `${whole}.${fraction}`;
  }

  toJSON(): { currency: 'USD'; micros: string } {
    return { currency: this.currency, micros: this.micros.toString() };
  }
}
