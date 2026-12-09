import assert from 'node:assert/strict';
import { test } from 'node:test';
import { alignment, black, gold, shelf, task } from '../examples/sample.js';
import { compare } from '../src/desk/compare.js';
import { Depot } from '../src/desk/depot.js';
import { produce } from '../src/desk/impression.js';
import { reconcile } from '../src/desk/inventory.js';
import { transformed, validateWork } from '../src/desk/layout.js';
import { register } from '../src/desk/registration.js';
import { finger } from '../src/plate/binary.js';
import { encodePlate, scanPlate } from '../src/plate/format.js';

test('打样按登记版号、旋转及套准位置形成合成结果', () => {
  const { depot, work, a, b } = shelf();
  const result = produce(depot, work);
  assert.equal(result.supported, true);
  assert.equal(result.issueCount, 0);
  assert.deepEqual(result.inkUse, { black: 18, gold: 9 });
  assert.equal(result.inkOutsideTrim, 2);
  assert.equal(result.evidence.length, 2);
  assert.equal(result.evidence[0].plateDigest, finger(a));
  assert.equal(result.evidence[1].plateDigest, finger(b));
  assert.equal(result.evidence[1].lines[1].line, 1);
  assert.ok(result.marked > 0);
  assert.ok(result.peak >= 5);
});

test('工位同时核对同点与整色额度，界限相等可以出件', () => {
  const { depot, work } = shelf();
  const base = produce(depot, work);
  const ready = produce(depot, { ...work, pointBudget: base.peak, inkBudget: { black: 18, gold: 9 } });
  assert.equal(ready.supported, true);
  const bad = produce(depot, { ...work, pointBudget: base.peak - 1, inkBudget: { black: 17, gold: 9 } });
  assert.equal(bad.supported, false);
  assert.ok(bad.issues.some(v => v.kind === 'budget' && Number.isInteger(v.x)));
  assert.ok(bad.issues.some(v => v.text.includes('black 总色量')));
  assert.equal(bad.bitmapDigest, ready.bitmapDigest);
  assert.equal(bad.marked, ready.marked);
});

test('同套原件移动版层会改变交叠，同数值摘要不冒充合格', () => {
  const { depot, work } = shelf();
  const moved = { ...work, layers: [work.layers[0], { ...work.layers[1], x: 3, rotate: 180 as const }] };
  const output = compare(depot, work, moved);
  assert.equal(output.okBefore, true);
  assert.equal(output.okAfter, true);
  assert.equal(output.sameRaster, false);
  assert.deepEqual(output.inkChanges, []);
  assert.deepEqual(output.replaced, []);
  assert.notEqual(produce(depot, work).bitmapDigest, produce(depot, moved).bitmapDigest);
  const same = compare(depot, work, work);
  assert.equal(same.sameRaster, true);
  assert.equal(same.changedPeak, 0);
  assert.throws(() => compare(depot, work, { ...work, height: 5 }), /尺寸/);
});

test('透明边在纸外无色时可以用，实色位置越界会阻塞', () => {
  const layer = { ...task().layers[0], x: -1 };
  const zeroOutside = { ...black, rows: [[0, 4, 0, 0], [0, 0, 0, 0], [0, 0, 0, 0]] };
  const a = encodePlate(zeroOutside);
  const depot = new Depot();
  depot.add(a);
  const work = { ...task(), layers: [{ ...layer, digest: finger(a) }] };
  const proof = produce(depot, work);
  assert.ok(proof.supported);
  assert.equal(proof.marked, 1);
  const original = encodePlate({ ...black, revision: 2 });
  depot.add(original);
  const moved = produce(depot, { ...work, layers: [{
    ...layer, digest: finger(original), plate: { ...layer.plate, revision: 2 },
  }] });
  assert.equal(moved.supported, false);
  assert.deepEqual(moved.issues[0], {
    kind: 'outside', layer: 'FRAME', x: -1, y: 2, text: '有色像素伸出样张边界',
  });
});

test('来件损坏和错用另一原件可区分，不能按名字补上', () => {
  const { depot, work, a, b } = shelf();
  assert.equal(depot.add(a).repeated, true);
  const altered = Buffer.from(b);
  const row = scanPlate(b).lines[1];
  altered[row.offset + 2] ^= 2;
  assert.throws(() => depot.add(altered), /不同资料/);
  const landing = new Depot();
  landing.add(a);
  landing.add(altered);
  const hashMismatch = produce(landing, work);
  assert.equal(hashMismatch.issues[0].kind, 'source');
  const newDescription = produce(landing, task(a, altered));
  assert.equal(newDescription.issues[0].kind, 'damaged');
  assert.equal(newDescription.issues[0].row, 1);
  assert.equal(newDescription.evidence[1].lines.length, 2);
});

test('外部代码只取得原件及扫描的独立副本', () => {
  const { a, depot, work } = shelf();
  const ref = work.layers[0].plate;
  const first = depot.bytes(ref, finger(a));
  const scan = depot.scan(ref, finger(a));
  const row = scan.lines[0];
  if (row.status === 'ok') row.values.fill(15);
  first.fill(0);
  assert.deepEqual(depot.bytes(ref, finger(a)), a);
  assert.equal(produce(depot, work).supported, true);
  assert.equal(depot.list('WEST').length, 1);
  assert.equal(depot.list().length, 2);
  assert.equal(depot.list('MISSING').length, 0);
});

test('超额时只保存有限问题细节，仍如实统计全部', () => {
  const solid = encodePlate({ ...black, width: 8, height: 8, rows: Array.from({ length: 8 }, () => Array(8).fill(15)) });
  const depot = new Depot();
  depot.add(solid);
  const base = task();
  const proof = produce(depot, {
    ...base, width: 8, height: 8, pointBudget: 4, inkBudget: { black: 400 },
    layers: [{ ...base.layers[0], x: 0, y: 0, digest: finger(solid) }],
  });
  assert.equal(proof.issueCount, 65);
  assert.equal(proof.issues.length, 16);
  assert.equal(proof.inkUse.black, 960);
  assert.equal(proof.supported, false);
});

test('登记清单将损坏、重复重传和异版分别交还值守台', () => {
  const { a, b, work } = shelf();
  const expected = [
    { ref: work.layers[0].plate, digest: finger(a), ink: black.ink, width: black.width, height: black.height },
    { ref: work.layers[1].plate, digest: finger(b), ink: gold.ink, width: gold.width, height: gold.height },
  ];
  const good = reconcile(expected, [{ name: 'ONE', bytes: a }, { name: 'TWO', bytes: b }, { name: 'REPEAT', bytes: a }]);
  assert.equal(good.complete, true);
  assert.deepEqual(good.rows[0].received, ['ONE', 'REPEAT']);
  const damaged = Buffer.from(b);
  damaged[damaged.length - 1] ^= 5;
  const unreadable = b.subarray(0, 17);
  const broken = reconcile(expected, [{ name: 'BAD', bytes: damaged }, { name: 'HEADER', bytes: unreadable }]);
  assert.equal(broken.complete, false);
  assert.deepEqual(broken.rows.map(x => x.status), ['missing', 'damaged']);
  assert.deepEqual(broken.rows[1].badRows, [2]);
  assert.equal(broken.unreadable[0].name, 'HEADER');
  const conflict = reconcile(expected, [{ name: 'ORIG', bytes: b }, { name: 'ALTERNATE', bytes: damaged }]);
  assert.equal(conflict.rows[1].status, 'ambiguous');
});

test('不同旋转下非方形印版的两个角按实际宽高进行套准', () => {
  const layer = task().layers[0];
  const transforms = [
    { rotate: 0 as const, origin: [10, 20], opposite: [13, 22] },
    { rotate: 90 as const, origin: [12, 20], opposite: [10, 23] },
    { rotate: 180 as const, origin: [13, 22], opposite: [10, 20] },
    { rotate: 270 as const, origin: [10, 23], opposite: [12, 20] },
  ];
  for (const item of transforms) {
    const used = { ...layer, rotate: item.rotate, x: 10, y: 20 };
    assert.deepEqual(transformed(0, 0, black, used), item.origin);
    assert.deepEqual(transformed(3, 2, black, used), item.opposite);
  }
  const made = register(black, alignment.marks, alignment.paper, 0);
  assert.equal(made.status, 'ready');
  assert.deepEqual(made.selected?.offset, { x: 3, y: 4 });
  assert.equal(made.selected?.rotate, 90);
  assert.equal(made.selected?.maxError, 0);
});

test('校准选择合格建议而且明确拒绝重复和无法达到额度的标记', () => {
  const marks = alignment.marks.map((row, i) => i === 2 ? { ...row, print: { x: 4, y: 5 } } : row);
  const exact = register(black, marks, alignment.paper, 0);
  const allowed = register(black, marks, alignment.paper, 1);
  assert.equal(exact.status, 'out-of-range');
  assert.equal(exact.selected, null);
  assert.equal(allowed.status, 'ready');
  assert.equal(allowed.selected?.maxError, 1);
  assert.throws(() => register(black, [marks[0], marks[0]], alignment.paper, 1), /不能重复/);
  assert.throws(() => register(black, [marks[0]], alignment.paper, 1), /标记数量/);
  assert.throws(() => register(black, marks, alignment.paper, 9), /允许偏差/);
});

test('打样清单拒绝缺少工位额度、重复原件和越界裁切', () => {
  const base = task();
  assert.throws(() => validateWork({ ...base, inkBudget: {} }), /没有登记/);
  assert.throws(() => validateWork({ ...base, inkBudget: { black: 100 } }), /未登记 gold/);
  assert.throws(() => validateWork({ ...base, layers: [base.layers[0], { ...base.layers[0], name: 'OTHER' }] }), /唯一/);
  assert.throws(() => validateWork({ ...base, trim: { ...base.trim, width: 7 } }), /裁切宽度/);
  assert.throws(() => validateWork({ ...base, pointBudget: 0 }), /同点最大/);
});

test('现场清单让换版和同名制版室文件保持不同', () => {
  const { a, b, work } = shelf();
  const old = { ref: work.layers[0].plate, digest: finger(a), ink: black.ink, width: black.width, height: black.height };
  const nextBytes = encodePlate({ ...black, revision: 2 });
  const next = { ...old, ref: { ...old.ref, revision: 2 }, digest: finger(nextBytes) };
  const held = reconcile([old, next], [{ name: 'NEW', bytes: nextBytes }, { name: 'WRONG', bytes: b }]);
  assert.equal(held.complete, false);
  assert.equal(held.scannedBytes, nextBytes.length + b.length);
  assert.deepEqual(held.unexpected, ['WRONG']);
  assert.deepEqual(held.rows.map(x => x.status), ['missing', 'ready']);
  assert.deepEqual(held.rows[1].received, ['NEW']);
  assert.throws(() => reconcile([old, old], []), /重复/);
  assert.throws(() => reconcile([old], [{ name: 'DUP', bytes: a }, { name: 'DUP', bytes: nextBytes }]), /编号重复/);
});

test('错色材料不能用其他工位配方补证', () => {
  const { depot, work } = shelf();
  const wrong = { ...work.layers[1], ink: 'black' as const };
  const run = produce(depot, { ...work, layers: [work.layers[0], wrong] });
  assert.equal(run.supported, false);
  assert.equal(run.issueCount, 1);
  assert.match(run.issues[0].text, /实际|原件/);
  assert.equal(run.issues[0].kind, 'ink');
  assert.equal(run.issues[0].layer, 'TEXT');
  assert.deepEqual(run.inkUse, { black: 18, gold: 0 });
  assert.equal(run.evidence.length, 1);
});
