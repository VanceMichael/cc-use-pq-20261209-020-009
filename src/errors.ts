export type FaultCode = 'limit' | 'format' | 'length' | 'digest' | 'range'
  | 'unknown' | 'duplicate' | 'incomplete' | 'proof' | 'io';

export class ProofFault extends Error {
  constructor(readonly code: FaultCode, message: string, readonly offset?: number) {
    super(message);
    this.name = 'ProofFault';
  }
}

export function reject(code: FaultCode, message: string, offset?: number): never {
  throw new ProofFault(code, message, offset);
}

export function integer(value: unknown, lo: number, hi: number, label: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < lo || value > hi) {
    reject('range', `${label}须在 ${lo} 至 ${hi} 之间`);
  }
  return value;
}

export function key(value: unknown, label: string, max = 24): string {
  if (typeof value !== 'string' || value.length > max || !/^[A-Z0-9][A-Z0-9-]*$/.test(value)) {
    reject('format', `${label}应使用实际登记的字母数字编号`);
  }
  return value;
}

export function paperText(value: unknown, label: string, max = 120): string {
  if (typeof value !== 'string' || !value.length || value !== value.trim()
      || /[\p{Cc}\p{Cs}\p{Cf}]/u.test(value) || Buffer.byteLength(value) > max) {
    reject('format', `${label}不是可用的印件文字`);
  }
  return value;
}

export function hex(value: unknown, label: string): string {
  if (typeof value !== 'string' || !/^[a-f0-9]{64}$/.test(value)) {
    reject('format', `${label}不是完整的摘要`);
  }
  return value;
}
