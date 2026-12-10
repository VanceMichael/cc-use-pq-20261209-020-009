import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { Depot } from '../src/desk/depot.js';
import { Cursor, finger } from '../src/plate/binary.js';
import { encodePlate, type PlateDraft } from '../src/plate/format.js';
import type { Work } from '../src/desk/layout.js';
import { release } from '../src/receipt/archive.js';
import {
  buildClaim, catalogPrefix, checkClaim, issueClaim, parseCatalog,
  type RegisteredPlate,
} from '../src/receipt/claim.js';

const rows = (n: number, fn: (r: number, c: number) => number) =>
  Array.from({ length: n }, (_, r) => Array.from({ length: n }, (_, c) => fn(r, c)));

const frameDraft: PlateDraft = {
  studio: 'WEST', id: 'FRAME', revision: 1, ink: 'black', width: 64, height: 64,
  rows: rows(64, (r, c) => ((r + c) % 7 === 0 ? 0 : 3)),
};
const letterDraft: PlateDraft = {
  studio: 'EAST', id: 'LETTER', revision: 1, ink: 'gold', width: 64, height: 64,
  rows: rows(64, (r, c) => (r * c % 5 === 0 ? 0 : 5)),
};

const frame = encodePlate(frameDraft);
const letter = encodePlate(letterDraft);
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

const scope = { x: 2, y: 2, w: 40, h: 40 };

const registry: RegisteredPlate[] = work.layers.map(layer => {
  const bytes = depot.bytes(layer.plate, layer.digest);
  const scan = depot.scan(layer.plate, layer.digest);
  return {
    ref: { ...layer.plate }, digest: layer.digest,
    catalogDigest: parseCatalog(catalogPrefix(bytes)).directoryDigest.toString('hex'),
    ink: scan.header.ink, width: scan.header.width, height: scan.header.height,
  };
});

function reseal(buf: Buffer): Buffer {
  createHash('sha256').update(buf.subarray(37)).digest().copy(buf, 5);
  return buf;
}

const summary: Record<string, unknown> = {};

// 1. 旧整版交接件携带完整印版；新领取件显著更小，且不含任何完整原版
const oldHandover = release(depot, work);
const claim = issueClaim(depot, work, scope);
assert.ok(claim.length < oldHandover.length);
assert.equal(claim.includes(frame), false);
assert.equal(claim.includes(letter), false);
summary.size = {
  claim: claim.length, handover: oldHandover.length,
  ratio: Number((claim.length / oldHandover.length).toFixed(3)),
};
summary.noFullPlateLeak = !claim.includes(frame) && !claim.includes(letter);

// 2. 异地收件人仅凭独立登记的识别信息独立复算，每层各有独立证据，不靠合成结果顶替
const checked = checkClaim(claim, registry);
assert.equal(checked.layers.length, 2);
assert.ok(checked.layers.every(layer => layer.active > 0 && /^[a-f0-9]{64}$/.test(layer.merkleRoot)));
summary.independentCheck = {
  scope: checked.scope,
  layers: checked.layers.map(layer => ({
    label: layer.label, window: layer.window, rows: layer.rows,
    active: layer.active, merkleRoot: layer.merkleRoot,
  })),
  composite: checked.composite,
  budgets: checked.budgets,
};

// 3. 合成资料一：许可区内同时含空白（零色点）与非空白——正常通过
const mixed = issueClaim(depot, work, { x: 2, y: 2, w: 4, h: 4 });
const mixedCheck = checkClaim(mixed, registry);
assert.ok(mixedCheck.composite.marked > 0 && mixedCheck.composite.marked < 16);
summary.blankAndNonBlankInsideScopeAccepted = { marked: mixedCheck.composite.marked };

// 4. 合成资料二：夹带许可区外的非空白列——几何检查明确指出超范围
{
  const honest = buildClaim(depot, work, scope).packet;
  const widened = Buffer.from(honest);
  const probe = new Cursor(widened.subarray(37), 37);
  probe.bytes(probe.short()); // 作业规则
  probe.short(); probe.short(); probe.short(); probe.short(); // 许可区
  assert.equal(probe.byte(), 2);
  probe.byte(); // 第一层序号
  const prefixLength = probe.word();
  probe.bytes(prefixLength);
  probe.bytes(32); // 原版摘要
  const widthAt = probe.offset + 4; // 跳过窗口 x、y
  const originalWidth = widened.readUInt16BE(widthAt);
  widened.writeUInt16BE(originalWidth + 1, widthAt);
  reseal(widened);
  assert.throws(() => checkClaim(widened, registry), /片段超出许可区窗口/);
  summary.nonBlankOutsideScopeRejected = true;
}

// 5. 原件不一致：改一个 tone 并修复外层摘要，逐片段默克尔核对失败
{
  const copy = Buffer.from(claim);
  let at = -1;
  for (let i = Math.floor(copy.length * 0.4); i < copy.length - 120; i += 1) {
    if (copy[i]! > 0 && copy[i]! < 15) { at = i; break; }
  }
  copy[at] = copy[at] === 3 ? 4 : 3;
  reseal(copy);
  assert.throws(() => checkClaim(copy, registry), /片段核对未通过|原件不一致/);
  summary.originalMismatchRejected = true;
}

// 6. 登记摘要被换：收件人明确指出与登记的原版不一致
const wrongRegistry = registry.map((row, i) => i === 0 ? { ...row, digest: 'ab'.repeat(32) } : row);
assert.throws(() => checkClaim(claim, wrongRegistry), /与登记的原版摘要不一致/);
summary.registryMismatchRejected = true;

// 7. 单层公开：只开放一块纸面，另一层的完整印版与目录均不随件传走
const single = buildClaim(depot, work, scope, [work.layers[1]!.name]).packet;
assert.equal(single.includes(frame), false);
assert.equal(single.includes(catalogPrefix(frame)), false);
const singleCheck = checkClaim(single, registry.filter(row => row.ref.id === 'LETTER'));
assert.deepEqual(singleCheck.layers.map(layer => layer.label), ['TEXT']);
summary.singleLayerRelease = singleCheck.layers.map(layer => layer.label);

// 8. 旧整版工作流不受影响
assert.ok(release(depot, work).length > claim.length);
summary.legacyWorkflowUnchanged = true;

console.log(JSON.stringify(summary, null, 2));
