import { integer, reject } from '../errors.js';
import { BufferSink, finger, hashBytes, plateCap, unwrap, wrap } from '../plate/binary.js';
import { Depot, refKey } from '../desk/depot.js';
import { produce, type Impression } from '../desk/impression.js';
import { layerCap, type Work } from '../desk/layout.js';
import { decodeWork, encodeWork } from './work-wire.js';

export const archiveCap = 3 * plateCap;
const receiptTag = 'PRFK';

export interface Handover {
  readonly receipt: string;
  readonly workDigest: string;
  readonly impression: Impression;
  readonly sourceSizes: readonly number[];
}

export function release(depot: Depot, work: Work): Buffer {
  const actual = produce(depot, work);
  if (!actual.supported) {
    reject('incomplete', `工位尚不能领取样张。共 ${actual.issueCount} 项问题，首项：${actual.issues[0].text}`);
  }
  const order = encodeWork(work);
  const messages = new BufferSink(archiveCap - 37);
  messages.short(order.length).bytes(order).byte(work.layers.length)
    .bytes(Buffer.from(actual.bitmapDigest, 'hex'))
    .word(actual.peak).word(actual.marked).word(actual.inkOutsideTrim);
  for (const layer of work.layers) {
    const source = depot.bytes(layer.plate, layer.digest);
    messages.word(source.length).bytes(source);
  }
  return wrap(receiptTag, messages.finish(), archiveCap);
}

export function checkRelease(source: Buffer): Handover {
  const input = unwrap(receiptTag, source, archiveCap);
  const order = input.bytes(integer(input.short(), 1, 4096, '样张规则长度'));
  const work = decodeWork(order);
  const expectedCount = integer(input.byte(), 1, layerCap, '附带原件数');
  if (expectedCount !== work.layers.length) {
    reject('length', '附带原件数量与样张规则不同');
  }
  const bitmap = input.bytes(hashBytes).toString('hex');
  const peak = input.word();
  const marked = input.word();
  const outsideTrim = input.word();
  const depot = new Depot();
  const sourceSizes: number[] = [];
  for (const layer of work.layers) {
    const size = integer(input.word(), 1, plateCap, '原件大小');
    const added = depot.add(input.bytes(size));
    if (refKey(added.header) !== refKey(layer.plate) || added.digest !== layer.digest) {
      reject('proof', '交接原件顺序、实际版号或原始摘要不同');
    }
    sourceSizes.push(size);
  }
  input.end();
  const impression = produce(depot, work);
  if (!impression.supported || impression.bitmapDigest !== bitmap || impression.peak !== peak
      || impression.marked !== marked || impression.inkOutsideTrim !== outsideTrim) {
    reject('proof', '从原件重新打样与交接记录不一致');
  }
  return { receipt: finger(source), workDigest: finger(order), impression, sourceSizes };
}
