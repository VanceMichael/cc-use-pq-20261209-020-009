import assert from 'node:assert/strict';
import { test } from 'node:test';
import { black, gold } from '../examples/sample.js';
import { ProofFault } from '../src/errors.js';
import { BufferSink, Cursor, finger, plateCap, sha, unwrap, wrap } from '../src/plate/binary.js';
import { encodePlate, scanPlate } from '../src/plate/format.js';
import { annotatedRun, decodeRow, encodeRow } from '../src/plate/runs.js';
import { equivalentRegion, regionOf } from '../src/plate/region.js';

const base = () => encodePlate(black);
const start = 39;

test('变长色段保留实际空白、零色量和最大色量', () => {
  const samples = [0, 0, 0, 1, 1, 0, 15, 15];
  assert.deepEqual(annotatedRun(samples), [
    { run: 3, tone: 0 },
    { run: 2, tone: 1 },
    { run: 1, tone: 0 },
    { run: 2, tone: 15 },
  ]);
  const bytes = encodeRow(samples);
  assert.equal(bytes.readUInt16BE(), 4);
  assert.equal(bytes.length, 14);
  assert.deepEqual([...decodeRow(bytes, 8)], samples);
  assert.throws(() => encodeRow([...samples, 16]), /色量/);
  assert.throws(() => encodeRow([]), /笔数/);
});

test('色段计数、色量、位置与通读的余量分别检查', () => {
  const input = encodeRow([0, 1, 1, 1]);
  assert.throws(() => decodeRow(input, 3), /色段超出/);
  assert.throws(() => decodeRow(input, 5), /没有填满/);
  assert.throws(() => decodeRow(input.subarray(0, -1), 4), /实际字节/);
  assert.throws(() => decodeRow(Buffer.concat([input, Buffer.from([0])]), 4), /实际字节/);
  const zero = Buffer.from(input);
  zero.writeUInt16BE(0, 2);
  assert.throws(() => decodeRow(zero, 4, 17), (e: unknown) =>
    e instanceof ProofFault && e.code === 'range' && e.offset === 19);
  const same = Buffer.from(input);
  same[7] = 0;
  assert.throws(() => decodeRow(same, 4), /相邻色段/);
});

test('独立印版的位置和摘要逐行绑定', () => {
  const bytes = base();
  const read = scanPlate(bytes);
  assert.equal(read.header.studio, black.studio);
  assert.equal(read.header.ink, 'black');
  assert.equal(read.header.width, 4);
  assert.equal(read.header.height, 3);
  assert.equal(read.fingerprint, finger(bytes));
  assert.equal(read.lines.length, 3);
  read.lines.forEach((row, i) => {
    assert.equal(row.status, 'ok');
    assert.equal(row.line, i);
    assert.equal(row.digest, finger(bytes.subarray(row.offset, row.offset + row.count)));
    if (row.status === 'ok') assert.deepEqual(Array.from(row.values), black.rows[i]);
  });
  assert.equal(read.lines[0].offset, read.lines[1].offset - read.lines[0].count);
  assert.equal(read.lines[2].offset + read.lines[2].count, bytes.length);
});

test('坏行不使其他行改位置或变成有效空白', () => {
  const bytes = base();
  const [top, middle, low] = scanPlate(bytes).lines;
  bytes[middle.offset + 3] ^= 1;
  const found = scanPlate(bytes);
  assert.equal(found.lines[0].digest, top.digest);
  assert.equal(found.lines[2].offset, low.offset);
  assert.equal(found.lines[1].status, 'bad');
  assert.equal(found.lines[2].status, 'ok');
  if (found.lines[1].status === 'bad') {
    assert.equal(found.lines[1].reason, 'digest');
    assert.match(found.lines[1].detail, /未通过/);
  }
  const range = regionOf(bytes, { x: 0, y: 0, w: 4, h: 3 });
  assert.deepEqual(range.missing, [1]);
  assert.equal(range.totals.samples, 8);
  assert.equal(range.totals.knownClear, 4);
  assert.equal(range.totals.amount, 14);
  assert.equal(range.totals.coverage, 2 / 3);
});

test('整份材料的外层约束分离目录损坏和截断', () => {
  const bytes = base();
  const header = Buffer.from(bytes);
  header[start] ^= 1;
  assert.throws(() => scanPlate(header), /目录校验/);
  assert.throws(() => scanPlate(bytes.subarray(0, start - 1)), /区域长度/);
  assert.throws(() => scanPlate(bytes.subarray(0, -2)), /来件长度不符/);
  assert.throws(() => scanPlate(Buffer.concat([bytes, Buffer.from([0])])), /来件长度不符/);
  assert.throws(() => scanPlate(Buffer.alloc(plateCap + 1)), /超过大小/);
  const unknown = Buffer.from(bytes);
  unknown[4] = 2;
  assert.throws(() => scanPlate(unknown), /未知印版版本/);
  const wrong = Buffer.from(bytes);
  wrong[0] ^= 1;
  assert.throws(() => scanPlate(wrong), /识别码/);
});

test('检查布局而内容错误的行可以定位，其邻行仍能送去对照', () => {
  const bytes = base();
  const [row, next] = scanPlate(bytes).lines;
  const directory = bytes.subarray(start, row.offset);
  const payload = bytes.subarray(row.offset, row.offset + row.count);
  payload.writeUInt16BE(0, 2);
  const indexBytes = 34 * 3;
  sha(payload).copy(directory, directory.length - indexBytes + 2);
  sha(directory).copy(bytes, 7);
  const read = scanPlate(bytes);
  assert.equal(read.lines[0].offset, row.offset);
  assert.equal(read.lines[0].status, 'bad');
  if (read.lines[0].status === 'bad') assert.equal(read.lines[0].reason, 'range');
  assert.equal(read.lines[1].digest, next.digest);
  assert.equal(read.lines[1].status, 'ok');
  assert.equal(regionOf(bytes, { x: 1, y: 1, w: 2, h: 2 }).complete, true);
});

test('原件有效窗口的相对坐标，和整页绝对位置可并存', () => {
  const bytes = base();
  const one = regionOf(bytes, { x: 1, y: 1, w: 2, h: 2 });
  assert.deepEqual(one.extent, { x0: 1, y0: 2, x1: 2, y1: 2 });
  assert.deepEqual(one.peak, { x: 1, y: 2, tone: 4 });
  assert.deepEqual(one.bands, [
    { row: 1, count: 2, nonblank: 0, total: 0 },
    { row: 2, count: 2, nonblank: 2, total: 8 },
  ]);
  assert.deepEqual(one.evidence.map(x => x.line), [1, 2]);
  const two = regionOf(bytes, { x: 0, y: 0, w: 2, h: 2 });
  assert.equal(equivalentRegion(one, two), false);
  assert.equal(equivalentRegion(one, one), true);
  const foreign = regionOf(encodePlate(gold), { x: 0, y: 0, w: 2, h: 2 });
  assert.throws(() => equivalentRegion(one, foreign), /尺寸与印色/);
  assert.throws(() => regionOf(bytes, { x: 3, y: 1, w: 2, h: 1 }), /窗口宽/);
});

test('画幅和物理尺寸限额在编码而非申请打样时检验', () => {
  assert.throws(() => encodePlate({ ...black, width: 0 }), /版宽/);
  assert.throws(() => encodePlate({ ...black, height: 513 }), /版高/);
  assert.throws(() => encodePlate({ ...black, rows: [[0]] }), /行数/);
  assert.throws(() => encodePlate({ ...black, rows: [[0], ...black.rows.slice(1)] }), /宽度/);
  assert.throws(() => encodePlate({ ...black, revision: 0 }), /版号/);
  assert.throws(() => encodePlate({ ...black, studio: 'Unknown studio' }), /制版室/);
  const varied = Array.from({ length: 512 }, (_, i) => i % 4);
  const rows = Array.from({ length: 512 }, () => varied);
  assert.throws(() => encodePlate({ ...black, width: 512, height: 512, rows }), /允许的大小/);
});

test('通用交接头拒绝多余值、非法 UTF-8 和超额请求', () => {
  const b = new BufferSink(18).word(400).short(15).byte(7).text('颜色', 6).finish();
  const ready = wrap('TEST', b, 256);
  const reader = unwrap('TEST', ready, 256);
  assert.equal(reader.offset, 37);
  assert.equal(reader.word(), 400);
  assert.equal(reader.short(), 15);
  assert.equal(reader.byte(), 7);
  assert.equal(reader.text(6), '颜色');
  reader.end();
  assert.throws(() => reader.bytes(1), /剩余字节/);
  assert.throws(() => new Cursor(Buffer.from([1, 255])).text(3), /UTF-8/);
  assert.throws(() => new Cursor(Buffer.from([0, 0])).end(), /未登记字节/);
  assert.throws(() => unwrap('TEST', ready, 4), /支持上限/);
  const changed = Buffer.from(ready);
  changed[changed.length - 1] ^= 7;
  assert.throws(() => unwrap('TEST', changed, 256), /内容和摘要/);
});

test('用归一化窗口可比较重编码版，但部分资料绝不证实相等', () => {
  const a = base();
  const clone = encodePlate({ ...black, revision: 9 });
  const scope = { x: 0, y: 0, w: 4, h: 3 };
  const left = regionOf(a, scope);
  const right = regionOf(clone, scope);
  assert.notEqual(left.source, right.source);
  assert.equal(equivalentRegion(left, right), true);
  const change = scanPlate(clone).lines[0];
  clone[change.offset + 4] ^= 3;
  const partial = regionOf(clone, scope);
  assert.equal(partial.complete, false);
  assert.equal(equivalentRegion(partial, partial), false);
  assert.equal(equivalentRegion(left, partial), false);
  assert.equal(partial.evidence.length, 2);
  assert.equal(partial.totals.coverage, 2 / 3);
});
