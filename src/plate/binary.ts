import { createHash } from 'node:crypto';
import { integer, reject } from '../errors.js';

export const hashBytes = 32;
export const plateCap = 768 * 1024;
export const rasterCap = 512;
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

export function sha(body: Uint8Array): Buffer {
  return createHash('sha256').update(body).digest();
}

export function finger(body: Uint8Array): string {
  return sha(body).toString('hex');
}

export class Cursor {
  private consumed = 0;

  constructor(private readonly body: Buffer, private readonly start = 0) {}

  get offset(): number {
    return this.start + this.consumed;
  }

  get remaining(): number {
    return this.body.length - this.consumed;
  }

  bytes(size: number): Buffer {
    if (!Number.isSafeInteger(size) || size < 0 || this.remaining < size) {
      reject('length', '区域长度超过剩余字节', this.offset);
    }
    const begin = this.consumed;
    this.consumed += size;
    return this.body.subarray(begin, this.consumed);
  }

  byte(): number {
    return this.bytes(1)[0];
  }

  short(): number {
    return this.bytes(2).readUInt16BE();
  }

  word(): number {
    return this.bytes(4).readUInt32BE();
  }

  text(maximum: number): string {
    const size = this.byte();
    if (!size || size > maximum) {
      reject('format', '文字长度超出上限', this.offset - 1);
    }
    const input = this.bytes(size);
    try {
      return decoder.decode(input);
    } catch {
      reject('format', '文字编码不是 UTF-8', this.offset - size);
    }
  }

  tag(expected: string): void {
    if (!this.bytes(expected.length).equals(Buffer.from(expected))) {
      reject('format', `识别码应为 ${expected}`, this.offset - expected.length);
    }
  }

  end(): void {
    if (this.remaining !== 0) {
      reject('length', '仍有未登记字节', this.offset);
    }
  }
}

export class BufferSink {
  private readonly chunks: Buffer[] = [];
  private total = 0;

  constructor(private readonly cap: number) {}

  bytes(buffer: Buffer): this {
    if (buffer.length > this.cap - this.total) {
      reject('limit', '输出超过文件字节上限');
    }
    this.chunks.push(buffer);
    this.total += buffer.length;
    return this;
  }

  byte(n: number): this {
    return this.bytes(Buffer.from([integer(n, 0, 255, '计数')]));
  }

  short(n: number): this {
    const b = Buffer.alloc(2);
    b.writeUInt16BE(integer(n, 0, 65535, '计数'));
    return this.bytes(b);
  }

  word(n: number): this {
    const b = Buffer.alloc(4);
    b.writeUInt32BE(integer(n, 0, 0xffffffff, '长度'));
    return this.bytes(b);
  }

  text(text: string, max: number): this {
    const b = Buffer.from(text);
    if (!b.length || b.length > max || decoder.decode(b) !== text) {
      reject('length', '文字不能以约定字节数编码');
    }
    return this.byte(b.length).bytes(b);
  }

  finish(): Buffer {
    return Buffer.concat(this.chunks, this.total);
  }
}

export function wrap(tag: string, body: Buffer, max: number): Buffer {
  return new BufferSink(max).bytes(Buffer.from(tag)).byte(1).bytes(sha(body)).bytes(body).finish();
}

export function unwrap(tag: string, input: Buffer, max: number): Cursor {
  if (input.length > max) {
    reject('limit', '文件大于支持上限');
  }
  const reader = new Cursor(input);
  reader.tag(tag);
  if (reader.byte() !== 1) {
    reject('format', '当前工具无法读取该文件版本', reader.offset - 1);
  }
  const expected = reader.bytes(hashBytes);
  const offset = reader.offset;
  const body = reader.bytes(reader.remaining);
  if (!sha(body).equals(expected)) {
    reject('digest', '文件内容和摘要不符', offset);
  }
  return new Cursor(body, offset);
}
