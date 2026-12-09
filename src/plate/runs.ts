import { integer, reject } from '../errors.js';
import { BufferSink, Cursor, rasterCap } from './binary.js';

export const maxTone = 15;

export interface Span {
  readonly run: number;
  readonly tone: number;
}

export function annotatedRun(values: readonly number[]): Span[] {
  integer(values.length, 1, rasterCap, '笔数');
  const result: { run: number; tone: number }[] = [];
  for (const value of values) {
    const tone = integer(value, 0, maxTone, '色量');
    const last = result.at(-1);
    if (last && last.tone === tone) {
      last.run += 1;
    } else {
      result.push({ run: 1, tone });
    }
  }
  return result;
}

export function encodeRow(values: readonly number[]): Buffer {
  const spans = annotatedRun(values);
  const stream = new BufferSink(3 * rasterCap + 2).short(spans.length);
  for (const span of spans) {
    stream.short(span.run).byte(span.tone);
  }
  return stream.finish();
}

export function decodeRow(input: Buffer, width: number, start = 0): Uint8Array {
  const reader = new Cursor(input, start);
  integer(width, 1, rasterCap, '行宽');
  const spans = integer(reader.short(), 1, width, '色段数量');
  if (reader.remaining !== spans * 3) {
    reject('length', '色段数和实际字节长度不一致', reader.offset);
  }
  const pixels = new Uint8Array(width);
  let end = 0;
  let previous = -1;
  for (let i = 0; i < spans; i += 1) {
    const runAt = reader.offset;
    const count = reader.short();
    const tone = reader.byte();
    if (count === 0 || count > width - end) {
      reject('range', '色段超出本行剩余位置', runAt);
    }
    if (tone > maxTone || tone === previous) {
      reject('format', '色量超限或相邻色段未正规合并', runAt + 2);
    }
    pixels.fill(tone, end, end + count);
    previous = tone;
    end += count;
  }
  reader.end();
  if (end !== width) {
    reject('range', '有效色段没有填满本行', reader.offset);
  }
  return pixels;
}
