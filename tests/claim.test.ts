import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { black, gold, shelf } from '../examples/sample.js';
import { Depot } from '../src/desk/depot.js';
import { produce } from '../src/desk/impression.js';
import { Cursor, finger, sha } from '../src/plate/binary.js';
import { encodePlate, scanPlate } from '../src/plate/format.js';
import { release } from '../src/receipt/archive.js';
import {
  buildClaim, catalogPrefix, checkClaim, issueClaim, merkleRoot, parseCatalog,
  type RegisteredPlate,
} from '../src/receipt/claim.js';
import type { Work } from '../src/desk/layout.js';

const trimScope = { x: 1, y: 1, w: 5, h: 4 };

function registryFor(depot: Depot, work: Work, chosen?: readonly string[]): RegisteredPlate[] {
  const names = chosen ?? work.layers.map(layer => layer.name);
  return work.layers.filter(layer => names.includes(layer.name)).map(layer => {
    const bytes = depot.bytes(layer.plate, layer.digest);
    const scan = depot.scan(layer.plate, layer.digest);
    return {
      ref: { ...layer.plate }, digest: layer.digest,
      catalogDigest: parseCatalog(catalogPrefix(bytes)).directoryDigest.toString('hex'),
      ink: scan.header.ink, width: scan.header.width, height: scan.header.height,
    };
  });
}

function bigShelf(): { depot: Depot; work: Work; a: Buffer; b: Buffer } {
  const frame = encodePlate({
    studio: 'WEST', id: 'FRAME', revision: 1, ink: 'black', width: 64, height: 64,
    rows: Array.from({ length: 64 }, (_, r) =>
      Array.from({ length: 64 }, (_, c) => ((r + c) % 7 === 0 ? 0 : 3))),
  });
  const letter = encodePlate({
    studio: 'EAST', id: 'LETTER', revision: 1, ink: 'gold', width: 64, height: 64,
    rows: Array.from({ length: 64 }, (_, r) =>
      Array.from({ length: 64 }, (_, c) => ((r * c) % 5 === 0 ? 0 : 5))),
  });
  const depot = new Depot();
  depot.add(frame);
  depot.add(letter);
  const work: Work = {
    name: '南厅大展签', station: 'BENCH-2', width: 72, height: 70,
    trim: { x: 2, y: 2, width: 66, height: 64 }, pointBudget: 40,
    inkBudget: { black: 40000, gold: 40000 },
    layers: [
      { name: 'FRAME', plate: { studio: 'WEST', id: 'FRAME', revision: 1 },
        digest: finger(frame), ink: 'black', x: 2, y: 2, rotate: 0 },
      { name: 'TEXT', plate: { studio: 'EAST', id: 'LETTER', revision: 1 },
        digest: finger(letter), ink: 'gold', x: 3, y: 3, rotate: 90 },
    ],
  };
  return { depot, work, a: frame, b: letter };
}

test('范围领取件按片段逐层出证，异地仅凭登记识别信息独立复算', () => {
  const { depot, work } = shelf();
  const packet = buildClaim(depot, work, trimScope).packet;
  const result = checkClaim(packet, registryFor(depot, work));
  assert.equal(result.scope.x, trimScope.x);
  assert.deepEqual(result.trim, work.trim);
  assert.equal(result.layers.length, 2);
  assert.deepEqual(result.layers.map(layer => layer.label), ['FRAME', 'TEXT']);
  for (const layer of result.layers) {
    assert.equal(layer.rows, layer.window.h);
    assert.ok(layer.active > 0);
    assert.match(layer.catalogDigest, /^[a-f0-9]{64}$/);
    assert.match(layer.merkleRoot, /^[a-f0-9]{64}$/);
  }
  const full = produce(depot, work);
  assert.equal(result.composite.peak, full.peak);
  assert.ok(result.composite.marked > 0);
  assert.equal(result.receipt, finger(packet));
});

test('领取材料严格小于携带完整印版的旧交接件，且不含任何原版像素文件', () => {
  const { depot, work, a, b } = bigShelf();
  const packet = issueClaim(depot, work, { x: 2, y: 2, w: 40, h: 40 });
  const old = release(depot, work);
  assert.ok(packet.length < old.length, `领取件 ${packet.length} 应小于旧交接件 ${old.length}`);
  assert.ok(packet.length < old.length * 0.7);
  for (const source of [a, b]) {
    assert.equal(packet.includes(source), false);
  }
});

test('当许可区不能缩小材料时拒绝出件，引导继续使用整版工作流', () => {
  const { depot, work } = shelf();
  assert.throws(() => issueClaim(depot, work, trimScope), /应继续使用整版交接工作流/);
});

test('许可区外的非空白画面不会随领取件传走', () => {
  const { depot, work, b } = shelf();
  const packet = buildClaim(depot, work, trimScope).packet;
  const textLayer = work.layers[1]!;
  const scan = scanPlate(b);
  const result = checkClaim(packet, registryFor(depot, work));
  const win = result.layers.find(layer => layer.label === textLayer.name)!.window;
  for (const row of scan.lines) {
    if (row.status !== 'ok' || row.line < win.y || row.line >= win.y + win.h) continue;
    const outside = Buffer.from(row.values.subarray(0, win.x));
    if (outside.some(tone => tone !== 0)) {
      assert.equal(packet.includes(outside), false);
    }
  }
});

test('片段默克尔树采用域分隔，调换叶子顺序会被识破', () => {
  const leafA = Buffer.alloc(32, 1);
  const leafB = Buffer.alloc(32, 2);
  assert.notEqual(merkleRoot([leafA, leafB]).toString('hex'),
    merkleRoot([leafB, leafA]).toString('hex'));
  assert.equal(merkleRoot([leafA, leafB]).toString('hex'),
    merkleRoot([leafA, leafB]).toString('hex'));
});

test('改动片段、默克尔根或合成承诺都无法通过核验', () => {
  const { depot, work } = shelf();
  const packet = buildClaim(depot, work, trimScope).packet;
  const registry = registryFor(depot, work);

  const damaged = Buffer.from(packet);
  damaged[damaged.length - 40] ^= 1;
  assert.throws(() => checkClaim(damaged, registry), /内容和摘要/);

  function tamper(mutate: (copy: Buffer) => void, pattern: RegExp): void {
    const copy = Buffer.from(packet);
    mutate(copy);
    createHash('sha256').update(copy.subarray(37)).digest().copy(copy, 5);
    assert.throws(() => checkClaim(copy, registry), pattern);
  }
  tamper(copy => { copy[copy.length - 50] ^= 3; }, /片段核对未通过|重新合成|色量|不一致/);
  tamper(copy => copy.writeUInt32BE(7, copy.length - 8), /重新合成|不一致/);
});

test('自造片段并自造默克尔根无法冒充登记目录所代表的原件', () => {
  const { depot, work } = shelf();
  const packet = buildClaim(depot, work, trimScope).packet;
  const registry = registryFor(depot, work);

  function firstLayerLayout(buf: Buffer): { rootAt: number; firstToneAt: number } {
    const cursor = new Cursor(buf.subarray(37), 37);
    cursor.bytes(cursor.short()); // 作业规则
    cursor.short(); cursor.short(); cursor.short(); cursor.short(); // 许可区
    cursor.byte(); // 层数
    cursor.byte(); // 第一层序号
    cursor.bytes(cursor.word()); // 目录前缀
    cursor.bytes(32); // 原版摘要
    cursor.short(); cursor.short(); cursor.short(); cursor.short(); // 窗口
    const rows = cursor.byte();
    let firstToneAt = -1;
    for (let f = 0; f < rows; f += 1) {
      cursor.short(); cursor.short();
      const length = cursor.short();
      if (f === 0) firstToneAt = cursor.offset;
      cursor.bytes(length);
    }
    return { rootAt: cursor.offset, firstToneAt };
  }

  // 攻击一：只翻转默克尔根的一个字节（不动片段、不破坏后续结构），修复外层摘要
  const layout = firstLayerLayout(packet);
  const replaced = Buffer.from(packet);
  replaced[layout.rootAt] ^= 1;
  createHash('sha256').update(replaced.subarray(37)).digest().copy(replaced, 5);
  assert.throws(() => checkClaim(replaced, registry), /片段核对未通过/);

  // 攻击二：改第一个片段的真实 tone，再翻转该层默克尔根——过不了行摘要锚定
  const copy = Buffer.from(packet);
  copy[layout.firstToneAt] = copy[layout.firstToneAt] === 0 ? 5
    : (copy[layout.firstToneAt]! + 1) % 16;
  copy[layout.rootAt] ^= 1;
  createHash('sha256').update(copy.subarray(37)).digest().copy(copy, 5);
  assert.throws(() => checkClaim(copy, registry), /片段核对未通过/);
});

test('登记的原版摘要或目录摘要不一致时明确拒绝', () => {
  const { depot, work } = shelf();
  const packet = buildClaim(depot, work, trimScope).packet;
  const registry = registryFor(depot, work);

  const wrongFull = registry.map((row, i) =>
    i === 0 ? { ...row, digest: 'ab'.repeat(32) } : row);
  assert.throws(() => checkClaim(packet, wrongFull), /与登记的原版摘要不一致/);

  const wrongCatalog = registry.map((row, i) =>
    i === 1 ? { ...row, catalogDigest: 'cd'.repeat(32) } : row);
  assert.throws(() => checkClaim(packet, wrongCatalog), /目录与登记的目录摘要不一致/);

  const wrongSpec = registry.map((row, i) =>
    i === 0 ? { ...row, ink: 'gold' as const } : row);
  assert.throws(() => checkClaim(packet, wrongSpec), /登记规格/);

  assert.throws(() => checkClaim(packet, registry.slice(1)), /未在收件方登记/);
});

test('只公开指定版层：子集领取件不携带其他层的印版内容与目录', () => {
  const { depot, work, a } = shelf();
  const only = [work.layers[1]!.name];
  const packet = buildClaim(depot, work, trimScope, only).packet;
  const result = checkClaim(packet, registryFor(depot, work, only));
  assert.deepEqual(result.layers.map(layer => layer.label), only);
  assert.equal(packet.includes(a), false);
  assert.equal(packet.includes(catalogPrefix(a)), false);
  const fullRegistry = registryFor(depot, work);
  const overComplete = checkClaim(packet, fullRegistry);
  assert.deepEqual(overComplete.layers.map(layer => layer.label), only);
  assert.throws(() => checkClaim(packet, []), /登记原件数/);
  assert.throws(() => buildClaim(depot, work, trimScope, ['GHOST']), /未在作业中唯一登记/);
});

test('许可区必须落在裁切范围内，且每层在区内要有实际参与色点', () => {
  const { depot, work } = shelf();
  assert.throws(() => buildClaim(depot, work, { x: 0, y: 0, w: 2, h: 2 }), /裁切范围/);

  const corner = encodePlate({
    studio: 'NORTH', id: 'CORNER', revision: 1, ink: 'red', width: 2, height: 2,
    rows: [[9, 0], [0, 0]],
  });
  const local = new Depot();
  local.add(corner);
  const order: Work = {
    name: '角落测试作业', station: 'BENCH-9', width: 7, height: 6,
    trim: { x: 1, y: 1, width: 5, height: 4 }, pointBudget: 10,
    inkBudget: { red: 20 },
    layers: [{
      name: 'CORNER', plate: { studio: 'NORTH', id: 'CORNER', revision: 1 },
      digest: finger(corner), ink: 'red', x: 0, y: 0, rotate: 0,
    }],
  };
  assert.equal(produce(local, order).supported, true);
  assert.throws(() => buildClaim(local, order, { x: 1, y: 1, w: 1, h: 1 }), /没有实际参与/);
});

test('不合格样张不能出具领取件，且旧整版工作流保持可用', () => {
  const { depot, work } = bigShelf();
  const blocked = { ...work, pointBudget: 1 };
  assert.throws(() => issueClaim(depot, blocked, { x: 2, y: 2, w: 40, h: 40 }), /尚不能领取/);
  const old = release(depot, work);
  assert.ok(old.length > issueClaim(depot, work, { x: 2, y: 2, w: 40, h: 40 }).length);
});

test('四个旋转方向都能把纸面许可区映回印版窗口并逐行重建', () => {
  const depot = new Depot();
  const frame = encodePlate(black);
  const letter = encodePlate(gold);
  depot.add(frame);
  depot.add(letter);
  const base = shelf().work;
  for (const rotate of [0, 90, 180, 270] as const) {
    const order: Work = {
      ...base,
      layers: [
        { ...base.layers[0]!, rotate, digest: finger(frame) },
        { ...base.layers[1]!, rotate, digest: finger(letter) },
      ],
    };
    if (!produce(depot, order).supported) continue;
    const packet = buildClaim(depot, order, trimScope).packet;
    const result = checkClaim(packet, registryFor(depot, order));
    assert.equal(result.layers.length, 2);
    assert.ok(result.composite.marked > 0);
  }
});
