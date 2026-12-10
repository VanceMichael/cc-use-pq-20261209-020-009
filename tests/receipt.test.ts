import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { alignment, black, gold, shelf } from '../examples/sample.js';
import { readFile as boundedFile, writeComplete } from '../src/cli/files.js';
import { draft, json, slip, work } from '../src/cli/input.js';
import { produce } from '../src/desk/impression.js';
import { Cursor, finger, sha } from '../src/plate/binary.js';
import { checkRelease, release } from '../src/receipt/archive.js';
import { checkSlip, makeSlip } from '../src/receipt/register-slip.js';
import { decodeWork, encodeWork } from '../src/receipt/work-wire.js';

const cli = fileURLToPath(new URL('../src/main.js', import.meta.url));
function invoke(...args: string[]) {
  return spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8', timeout: 5000 });
}

test('样张交接件只在合格时出具，复算严格对应原件顺序', () => {
  const { a, b, depot, work } = shelf();
  const result = produce(depot, work);
  const receipt = release(depot, work);
  const actual = checkRelease(receipt);
  assert.deepEqual(actual.impression, result);
  assert.deepEqual(actual.sourceSizes, [a.length, b.length]);
  assert.equal(actual.receipt, finger(receipt));
  assert.equal(actual.workDigest, finger(encodeWork(work)));
  assert.equal(release(depot, work).equals(receipt), true);
  assert.throws(() => release(depot, { ...work, pointBudget: 1 }), /尚不能领取/);
});

test('即使外摘要重算过也不接受改变的打样数字和原始印版', () => {
  const { depot, work } = shelf();
  const bytes = release(depot, work);
  const changed = Buffer.from(bytes);
  const reader = new Cursor(changed.subarray(37), 37);
  reader.bytes(reader.short());
  reader.byte();
  reader.bytes(32);
  changed.writeUInt32BE(1, reader.offset);
  sha(changed.subarray(37)).copy(changed, 5);
  assert.throws(() => checkRelease(changed), /重新打样/);
  const damage = Buffer.from(bytes);
  damage[damage.length - 2] ^= 7;
  sha(damage.subarray(37)).copy(damage, 5);
  assert.throws(() => checkRelease(damage), /实际版号或原始摘要/);
  assert.throws(() => checkRelease(bytes.subarray(0, -1)), /内容和摘要/);
});

test('样张规则确定地保存预算、顺序和负位置', () => {
  const { work } = shelf();
  const moved = { ...work, layers: [{ ...work.layers[1], x: -5, rotate: 270 as const }, work.layers[0]] };
  const bytes = encodeWork(moved);
  assert.deepEqual(decodeWork(bytes), moved);
  const extra = Buffer.concat([bytes, Buffer.from([0])]);
  assert.throws(() => decodeWork(extra), /未登记字节/);
  assert.throws(() => decodeWork(bytes.subarray(0, 6)), /剩余字节/);
  const sorted = { ...moved, inkBudget: { gold: 12, black: 20 } };
  assert.deepEqual(encodeWork(sorted), bytes);
});

test('套准交接件采用源印版与实际标记，可独立回读', () => {
  const { a } = shelf();
  const answer = makeSlip(alignment, a);
  const actual = checkSlip(answer);
  assert.deepEqual(actual.request, alignment);
  assert.equal(actual.plate, finger(a));
  assert.equal(actual.proposal.rotate, 90);
  assert.deepEqual(actual.proposal.offset, { x: 3, y: 4 });
  assert.ok(actual.proposal.readings.every(mark => mark.dx === 0 && mark.dy === 0));
  const tweaked = Buffer.from(answer);
  const reader = new Cursor(tweaked.subarray(37), 37);
  reader.text(120);
  reader.short();
  reader.short();
  reader.byte();
  reader.byte();
  tweaked.writeUInt16BE(180, reader.offset);
  sha(tweaked.subarray(37)).copy(tweaked, 5);
  assert.throws(() => checkSlip(tweaked), /无法重现/);
});

test('输入参数错误不会由解码器默认为允许的工位和画幅', () => {
  const { work: order } = shelf();
  assert.deepEqual(draft(json(Buffer.from(JSON.stringify(black)))), black);
  assert.deepEqual(work(order), order);
  assert.deepEqual(slip(alignment), alignment);
  assert.throws(() => json(Buffer.from([0xff])), /UTF-8 JSON/);
  assert.throws(() => draft({ ...gold, height: 4 }), /行数/);
  assert.throws(() => draft({ ...gold, x: 2 }), /未登记/);
  assert.throws(() => work({ ...order, layers: [{ ...order.layers[0], rotate: '90' }] }), /直角方向/);
  assert.throws(() => slip({ ...alignment, marks: [{ id: 'X' }] }), /校准标记/);
});

test('原子输出失败时不遗留部分交接件，且限制文件大小和链接', async context => {
  const folder = await mkdtemp(join(tmpdir(), 'proof-fs-'));
  context.after(() => rm(folder, { force: true, recursive: true }));
  const first = join(folder, 'first');
  await writeComplete(first, Buffer.from('旧单据'));
  await writeComplete(first, Buffer.from('新单据'));
  assert.equal((await boundedFile(first, 9)).toString(), '新单据');
  await assert.rejects(boundedFile(first, 8), /读取上限/);
  await assert.rejects(boundedFile(folder, 100), /普通文件/);
  await symlink(first, join(folder, 'link'));
  await assert.rejects(boundedFile(join(folder, 'link'), 100), /普通文件/);
  assert.deepEqual((await readdir(folder)).sort(), ['first', 'link']);
});

test('范围领取件经正式 CLI 出件、独立登记回读，并拦截超范围与错登记', async context => {
  const dir = await mkdtemp(join(tmpdir(), 'proof-claim-'));
  context.after(() => rm(dir, { force: true, recursive: true }));
  const grid = (n: number, fn: (r: number, c: number) => number) =>
    Array.from({ length: n }, (_, r) => Array.from({ length: n }, (_, c) => fn(r, c)));
  const frameDraft = {
    studio: 'WEST', id: 'FRAME', revision: 1, ink: 'black' as const, width: 64, height: 64,
    rows: grid(64, (r, c) => ((r + c) % 7 === 0 ? 0 : 3)),
  };
  const letterDraft = {
    studio: 'EAST', id: 'LETTER', revision: 1, ink: 'gold' as const, width: 64, height: 64,
    rows: grid(64, (r, c) => (r * c % 5 === 0 ? 0 : 5)),
  };
  const [frameJson, letterJson, frameBin, letterBin, orderJson, scopeJson, claimBin, registryJson] =
    ['frame-json', 'letter-json', 'frame', 'letter', 'order', 'scope', 'claim', 'registry']
      .map(f => join(dir, f));
  await writeFile(frameJson, JSON.stringify(frameDraft));
  await writeFile(letterJson, JSON.stringify(letterDraft));
  assert.equal(invoke('encode', frameJson, frameBin).status, 0);
  assert.equal(invoke('encode', letterJson, letterBin).status, 0);
  const frameMeta = JSON.parse(invoke('catalog', frameBin).stdout);
  const letterMeta = JSON.parse(invoke('catalog', letterBin).stdout);
  const order = {
    name: '南厅大展签', station: 'BENCH-2', width: 72, height: 70,
    trim: { x: 2, y: 2, width: 66, height: 64 }, pointBudget: 40,
    inkBudget: { black: 40000, gold: 40000 },
    layers: [
      { name: 'FRAME', plate: frameMeta.ref, digest: frameMeta.digest, ink: 'black', x: 2, y: 2, rotate: 0 },
      { name: 'TEXT', plate: letterMeta.ref, digest: letterMeta.digest, ink: 'gold', x: 3, y: 3, rotate: 90 },
    ],
  };
  await writeFile(orderJson, JSON.stringify(order));
  await writeFile(scopeJson, JSON.stringify({ x: 2, y: 2, w: 40, h: 40 }));
  await writeFile(registryJson, JSON.stringify([
    (({ catalogBytes, ...rest }) => rest)(frameMeta),
    (({ catalogBytes, ...rest }) => rest)(letterMeta),
  ]));
  const issued = invoke('claim', scopeJson, orderJson, claimBin, frameBin, letterBin);
  assert.equal(issued.status, 0, issued.stderr);
  const verified = invoke('verify-claim', claimBin, registryJson);
  assert.equal(verified.status, 0, verified.stderr);
  const parsed = JSON.parse(verified.stdout);
  assert.equal(parsed.layers.length, 2);
  assert.deepEqual(parsed.scope, { x: 2, y: 2, w: 40, h: 40 });
  const handover = join(dir, 'handover');
  const oldFlow = invoke('release', orderJson, handover, frameBin, letterBin);
  assert.equal(oldFlow.status, 0, oldFlow.stderr);
  const claimSize = (await readFile(claimBin)).length;
  const handoverSize = (await readFile(handover)).length;
  assert.ok(claimSize < handoverSize);
  const badRegistry = join(dir, 'bad-registry');
  await writeFile(badRegistry, JSON.stringify([
    { ...frameMeta, digest: 'ab'.repeat(32) }, letterMeta,
  ].map(({ catalogBytes, ...rest }) => rest)));
  const refused = invoke('verify-claim', claimBin, badRegistry);
  assert.equal(refused.status, 1);
  assert.equal(JSON.parse(refused.stderr).code, 'digest');
});

test('正式 CLI 读取双印版、生成样张与回读交接件', async context => {
  const dir = await mkdtemp(join(tmpdir(), 'proof-cli-'));
  context.after(() => rm(dir, { force: true, recursive: true }));
  const { work } = shelf();
  const [goldJson, blackJson, order, low, left, right, packet, align, aligned] =
    ['gold', 'black', 'order', 'low', 'a', 'b', 'paper', 'measure', 'alignment'].map(f => join(dir, f));
  await writeFile(goldJson, JSON.stringify(gold));
  await writeFile(blackJson, JSON.stringify(black));
  await writeFile(order, JSON.stringify(work));
  await writeFile(low, JSON.stringify({ ...work, pointBudget: 1 }));
  await writeFile(align, JSON.stringify(alignment));
  assert.equal(invoke('encode', blackJson, left).status, 0);
  assert.equal(invoke('encode', goldJson, right).status, 0);
  const sample = invoke('sample', order, right, left);
  assert.equal(sample.status, 0, sample.stderr);
  assert.equal(JSON.parse(sample.stdout).supported, true);
  const ready = invoke('release', order, packet, left, right);
  assert.equal(ready.status, 0, ready.stderr);
  const old = await readFile(packet);
  const refused = invoke('release', low, packet, left, right);
  assert.equal(refused.status, 1);
  assert.equal(JSON.parse(refused.stderr).code, 'incomplete');
  assert.deepEqual(await readFile(packet), old);
  const check = invoke('verify', packet);
  assert.equal(check.status, 0);
  assert.deepEqual(JSON.parse(check.stdout), JSON.parse(ready.stdout));
  const calibration = invoke('calibrate', align, left, aligned);
  assert.equal(calibration.status, 0, calibration.stderr);
  assert.deepEqual(JSON.parse(invoke('verify-alignment', aligned).stdout), JSON.parse(calibration.stdout));
});

test('两个来源分别受到自己的标签、位置与金额核验', () => {
  const { a, b, work } = shelf();
  const names = work.layers.map(layer => layer.name);
  const actual = decodeWork(encodeWork(work));
  assert.deepEqual(actual.layers.map(layer => layer.name), names);
  assert.equal(actual.layers[0].digest, finger(a));
  assert.equal(actual.layers[1].digest, finger(b));
  assert.ok(actual.layers.every((layer, i) => layer.ink === work.layers[i].ink));
  assert.throws(() => encodeWork({ ...work, name: '   ' }), /印件文字/);
  assert.throws(() => encodeWork({ ...work, station: '游动' }), /工位编号/);
});
