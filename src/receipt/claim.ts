import { hex, integer, reject } from '../errors.js';
import { BufferSink, Cursor, hashBytes, plateCap, rasterCap, sha, unwrap, wrap } from '../plate/binary.js';
import { inks, readInk, type Ink, type PlateHeader } from '../plate/format.js';
import { Depot, refKey, type PlateRef } from '../desk/depot.js';
import { inBox, layerCap, transformed, type Layer, type Work } from '../desk/layout.js';
import { decodeWork, encodeWork } from './work-wire.js';
import { produce } from '../desk/impression.js';
import { archiveCap } from './archive.js';
import type { Window } from '../plate/region.js';

export const claimTag = 'PRFC';
export const claimCap = archiveCap - 8192;
const prefixOverhead = 4 + 1 + 2 + hashBytes;
const inkSignature = 'INKB';
const inkVersion = 1;

export type ScopeBox = Window;

export interface RegisteredPlate {
  readonly ref: PlateRef;
  readonly digest: string;
  readonly catalogDigest: string;
  readonly ink: Ink;
  readonly width: number;
  readonly height: number;
}

export interface ClaimLayerResult {
  readonly label: string;
  readonly plate: PlateRef;
  readonly digest: string;
  readonly catalogDigest: string;
  readonly window: { readonly x: number; readonly y: number; readonly w: number; readonly h: number };
  readonly rows: number;
  readonly active: number;
  readonly merkleRoot: string;
}

export interface ClaimCheck {
  readonly receipt: string;
  readonly workDigest: string;
  readonly scope: ScopeBox;
  readonly trim: Work['trim'];
  readonly layers: readonly ClaimLayerResult[];
  readonly composite: {
    readonly bitmapDigest: string;
    readonly peak: number;
    readonly marked: number;
    readonly inkUse: Readonly<Record<string, number>>;
  };
  readonly budgets: {
    readonly pointBudget: number;
    readonly inkBudget: Readonly<Partial<Record<Ink, number>>>;
  };
}

interface Fragment {
  readonly line: number;
  readonly col0: number;
  readonly tones: Buffer;
}

interface Catalog {
  readonly header: PlateHeader;
  readonly rowHashes: readonly Buffer[];
  readonly directoryDigest: Buffer;
  readonly directoryLength: number;
}

function u16(value: number): Buffer {
  const out = Buffer.alloc(2);
  out.writeUInt16BE(value);
  return out;
}

function fragmentLeaf(line: number, col0: number, tones: Buffer, rowHash: Buffer): Buffer {
  return sha(Buffer.concat([
    Buffer.from([0]), u16(line), u16(col0), u16(tones.length), rowHash, tones,
  ]));
}

export function merkleRoot(leaves: readonly Buffer[]): Buffer {
  if (!leaves.length) {
    reject('length', '片段默克尔树至少需要一个叶子');
  }
  let level = leaves.map(leaf => Buffer.from(leaf));
  while (level.length > 1) {
    const next: Buffer[] = [];
    for (let i = 0; i < level.length; i += 2) {
      const right = level[i + 1] ?? level[i]!;
      next.push(sha(Buffer.concat([Buffer.from([1]), level[i]!, right])));
    }
    level = next;
  }
  return level[0]!;
}

export function catalogPrefix(bytes: Buffer): Buffer {
  const reader = new Cursor(bytes);
  reader.tag(inkSignature);
  if (reader.byte() !== inkVersion) {
    reject('format', '当前工具无法读取该印版版本');
  }
  const directoryLength = reader.short();
  reader.bytes(hashBytes);
  const end = reader.offset + directoryLength;
  if (end > bytes.length) {
    reject('length', '目录前缀声明长度超出印版文件');
  }
  return bytes.subarray(0, end);
}

export function parseCatalog(prefix: Buffer): Catalog {
  const reader = new Cursor(prefix);
  reader.tag(inkSignature);
  if (reader.byte() !== inkVersion) {
    reject('format', '当前工具无法读取该印版版本');
  }
  const directoryLength = reader.short();
  if (directoryLength !== prefix.length - prefixOverhead) {
    reject('length', '目录前缀长度与目录声明不符');
  }
  const directoryDigest = reader.bytes(hashBytes);
  const directoryStart = reader.offset;
  const directory = reader.bytes(directoryLength);
  reader.end();
  if (!sha(directory).equals(directoryDigest)) {
    reject('digest', '目录摘要核验失败，无法识别行边界', directoryStart);
  }
  const body = new Cursor(directory, directoryStart);
  const header: PlateHeader = {
    studio: body.text(24), id: body.text(24), revision: body.short(),
    ink: inks[body.byte()]!, width: body.short(), height: body.short(),
  };
  const rowHashes: Buffer[] = [];
  for (let row = 0; row < header.height; row += 1) {
    body.short();
    rowHashes.push(Buffer.from(body.bytes(hashBytes)));
  }
  body.end();
  return { header, rowHashes, directoryDigest: Buffer.from(directoryDigest), directoryLength };
}

function assertHeader(header: PlateHeader, layer: Layer): void {
  if (refKey(header) !== refKey(layer.plate)) {
    reject('proof', `版层 ${layer.name} 的目录版号与作业登记不一致`);
  }
  if (header.ink !== layer.ink) {
    reject('proof', `版层 ${layer.name} 的目录印色与作业指定印色不同`);
  }
}

function validateScope(work: Work, scope: ScopeBox): void {
  integer(scope.x, 0, work.width - 1, '许可区横坐标');
  integer(scope.y, 0, work.height - 1, '许可区纵坐标');
  integer(scope.w, 1, work.width - scope.x, '许可区宽度');
  integer(scope.h, 1, work.height - scope.y, '许可区高度');
  const { trim } = work;
  if (scope.x < trim.x || scope.y < trim.y
      || scope.x + scope.w > trim.x + trim.width || scope.y + scope.h > trim.y + trim.height) {
    reject('range', '许可区必须落在批准成品裁切范围之内');
  }
}

function plateWindow(scope: ScopeBox, layer: Layer, header: PlateHeader): Window {
  const { rotate, x, y } = layer;
  const w = header.width;
  const h = header.height;
  let px: number;
  let py: number;
  let pw: number;
  let ph: number;
  switch (rotate) {
    case 0:
      px = scope.x - x; py = scope.y - y; pw = scope.w; ph = scope.h;
      break;
    case 90:
      px = scope.y - y; py = x + h - scope.x - scope.w; pw = scope.h; ph = scope.w;
      break;
    case 180:
      px = x + w - scope.x - scope.w; py = y + h - scope.y - scope.h; pw = scope.w; ph = scope.h;
      break;
    case 270:
      px = y + w - scope.y - scope.h; py = scope.x - x; pw = scope.h; ph = scope.w;
      break;
  }
  const x0 = Math.max(0, px);
  const y0 = Math.max(0, py);
  const x1 = Math.min(w, px + pw);
  const y1 = Math.min(h, py + ph);
  if (x1 <= x0 || y1 <= y0) {
    reject('range', `版层 ${layer.name} 与许可区没有交集`);
  }
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}

function pickLayers(work: Work, names: readonly string[] | undefined): Layer[] {
  if (!names) {
    return [...work.layers];
  }
  integer(names.length, 1, work.layers.length, '公开版层数');
  const seen = new Set<string>();
  return names.map(name => {
    const layer = work.layers.find(candidate => candidate.name === name);
    if (!layer || seen.has(name)) {
      reject('range', `许可版层 ${name} 未在作业中唯一登记`);
    }
    seen.add(name);
    return layer;
  });
}

function emptyInkUse(): Record<string, number> {
  return Object.fromEntries(inks.map(ink => [ink, 0]));
}

function inScope(x: number, y: number, scope: ScopeBox): boolean {
  return inBox(x, y, { x: scope.x, y: scope.y, width: scope.w, height: scope.h });
}

export interface BuiltClaim {
  readonly packet: Buffer;
  readonly handoverSize: number;
}

export function buildClaim(depot: Depot, work: Work, scope: ScopeBox,
    chosenNames?: readonly string[]): BuiltClaim {
  const full = produce(depot, work);
  if (!full.supported) {
    reject('incomplete', `工位尚不能领取样张。共 ${full.issueCount} 项问题，首项：${full.issues[0].text}`);
  }
  validateScope(work, scope);
  const chosen = pickLayers(work, chosenNames);
  const order = encodeWork(work);
  const handoverSize = 37 + 2 + order.length + 1 + hashBytes + 12 + work.layers.length * 4
    + work.layers.reduce((sum, layer) => sum + depot.bytes(layer.plate, layer.digest).length, 0);

  const body = new BufferSink(claimCap - 37);
  body.short(order.length).bytes(order);
  body.short(scope.x).short(scope.y).short(scope.w).short(scope.h);
  body.byte(chosen.length);

  const composite = new Uint16Array(scope.w * scope.h);
  const inkUse = emptyInkUse();
  for (const layer of chosen) {
    const source = depot.bytes(layer.plate, layer.digest);
    const scan = depot.scan(layer.plate, layer.digest);
    const prefix = catalogPrefix(source);
    const catalog = parseCatalog(prefix);
    assertHeader(catalog.header, layer);
    const win = plateWindow(scope, layer, catalog.header);
    const fragments: Fragment[] = [];
    let active = 0;
    for (let line = win.y; line < win.y + win.h; line += 1) {
      const row = scan.lines[line];
      if (!row || row.status !== 'ok') {
        reject('incomplete', `版层 ${layer.name} 第 ${line} 行无法提供许可区内材料`);
      }
      const tones = Buffer.from(row.values.subarray(win.x, win.x + win.w));
      for (const tone of tones) {
        if (tone) active += 1;
      }
      fragments.push({ line, col0: win.x, tones });
    }
    if (!active) {
      reject('incomplete', `版层 ${layer.name} 在许可区内没有实际参与的色点`);
    }
    const root = merkleRoot(fragments.map(fragment =>
      fragmentLeaf(fragment.line, fragment.col0, fragment.tones, catalog.rowHashes[fragment.line]!)));

    body.byte(work.layers.indexOf(layer));
    body.word(prefix.length).bytes(prefix).bytes(Buffer.from(layer.digest, 'hex'));
    body.short(win.x).short(win.y).short(win.w).short(win.h);
    body.byte(fragments.length);
    for (const fragment of fragments) {
      body.short(fragment.line).short(fragment.col0).short(fragment.tones.length).bytes(fragment.tones);
    }
    body.bytes(root);

    for (let k = 0; k < fragments.length; k += 1) {
      for (let c = 0; c < win.w; c += 1) {
        const tone = fragments[k]!.tones[c]!;
        if (!tone) continue;
        const [paperX, paperY] = transformed(win.x + c, win.y + k, catalog.header, layer);
        if (!inScope(paperX, paperY, scope)) {
          reject('range', `版层 ${layer.name} 存在落在许可区外的色点`);
        }
        composite[(paperY - scope.y) * scope.w + (paperX - scope.x)] += tone;
        inkUse[layer.ink] += tone;
      }
    }
  }

  let peak = 0;
  let marked = 0;
  const bitmap = Buffer.alloc(composite.length * 2);
  for (const [index, tone] of composite.entries()) {
    peak = Math.max(peak, tone);
    if (tone) marked += 1;
    if (tone > work.pointBudget) {
      reject('proof', '许可区内同点合成色量超过批准额度');
    }
    bitmap.writeUInt16BE(tone, index * 2);
  }
  if (!marked) {
    reject('incomplete', '许可区合成结果没有可见内容');
  }
  const usedInks = inks.filter(ink => inkUse[ink] > 0);
  for (const ink of usedInks) {
    if (inkUse[ink]! > (work.inkBudget[ink] ?? 0)) {
      reject('proof', `许可区内 ${ink} 色量超过工位额度`);
    }
  }
  body.bytes(sha(bitmap)).word(peak).word(marked);
  body.byte(usedInks.length);
  for (const ink of usedInks) {
    body.byte(inks.indexOf(ink)).word(inkUse[ink]!);
  }

  return { packet: wrap(claimTag, body.finish(), claimCap), handoverSize };
}

export function issueClaim(depot: Depot, work: Work, scope: ScopeBox,
    chosenNames?: readonly string[]): Buffer {
  const { packet, handoverSize } = buildClaim(depot, work, scope, chosenNames);
  if (packet.length >= handoverSize) {
    reject('limit', '许可区未缩小交接材料，应继续使用整版交接工作流');
  }
  return packet;
}

function validateRegistry(registry: readonly RegisteredPlate[]): Map<string, RegisteredPlate> {
  integer(registry.length, 1, layerCap, '登记原件数');
  const index = new Map<string, RegisteredPlate>();
  for (const item of registry) {
    hex(item.digest, '登记原版摘要');
    hex(item.catalogDigest, '登记目录摘要');
    readInk(item.ink);
    integer(item.width, 1, rasterCap, '登记宽');
    integer(item.height, 1, rasterCap, '登记高');
    const key = refKey(item.ref);
    if (index.has(key)) {
      reject('duplicate', '收件方登记清单存在重复版号');
    }
    index.set(key, item);
  }
  return index;
}

export function checkClaim(source: Buffer, registry: readonly RegisteredPlate[]): ClaimCheck {
  const input = unwrap(claimTag, source, claimCap);
  const order = decodeWork(input.bytes(integer(input.short(), 1, 4096, '样张规则长度')));
  const scope: ScopeBox = { x: input.short(), y: input.short(), w: input.short(), h: input.short() };
  validateScope(order, scope);
  const count = integer(input.byte(), 1, layerCap, '许可版层数');
  const registered = validateRegistry(registry);

  const composite = new Uint16Array(scope.w * scope.h);
  const inkUse = emptyInkUse();
  const layers: ClaimLayerResult[] = [];
  const usedIndices = new Set<number>();

  for (let i = 0; i < count; i += 1) {
    const layerIndex = integer(input.byte(), 0, order.layers.length - 1, '版层序号');
    if (usedIndices.has(layerIndex)) {
      reject('duplicate', '领取件中的许可版层重复');
    }
    usedIndices.add(layerIndex);
    const layer = order.layers[layerIndex]!;

    const catalogLength = integer(input.word(), prefixOverhead, plateCap, '目录前缀长度');
    const prefix = input.bytes(catalogLength);
    const digest = input.bytes(hashBytes).toString('hex');
    const win = { x: input.short(), y: input.short(), w: input.short(), h: input.short() };
    const fragmentCount = integer(input.byte(), 1, rasterCap, '片段数');
    const fragments: Fragment[] = [];
    for (let f = 0; f < fragmentCount; f += 1) {
      const line = input.short();
      const col0 = input.short();
      const length = integer(input.short(), 1, rasterCap, '片段宽度');
      fragments.push({ line, col0, tones: input.bytes(length) });
    }
    const claimedRoot = input.bytes(hashBytes);

    const entry = registered.get(refKey(layer.plate));
    if (!entry) {
      reject('unknown', `版层 ${layer.name} 的原件识别信息未在收件方登记`);
    }
    if (digest !== entry.digest || digest !== layer.digest) {
      reject('digest', `版层 ${layer.name} 与登记的原版摘要不一致`);
    }
    const catalog = parseCatalog(prefix);
    if (catalog.directoryDigest.toString('hex') !== entry.catalogDigest) {
      reject('digest', `版层 ${layer.name} 的目录与登记的目录摘要不一致`);
    }
    assertHeader(catalog.header, layer);
    if (catalog.header.ink !== entry.ink || catalog.header.width !== entry.width
        || catalog.header.height !== entry.height) {
      reject('digest', `版层 ${layer.name} 的登记规格与目录记载不同`);
    }

    integer(win.x, 0, catalog.header.width - 1, '窗口横坐标');
    integer(win.w, 1, catalog.header.width - win.x, '窗口宽度');
    integer(win.y, 0, catalog.header.height - 1, '窗口纵坐标');
    integer(win.h, 1, catalog.header.height - win.y, '窗口高度');
    if (win.h !== fragmentCount) {
      reject('length', `版层 ${layer.name} 的片段行数未覆盖许可区窗口`);
    }
    const leaves: Buffer[] = [];
    let active = 0;
    let expectedLine = win.y;
    for (const fragment of fragments) {
      if (fragment.line !== expectedLine) {
        reject('range', `版层 ${layer.name} 的片段未按许可区行序连续覆盖`);
      }
      expectedLine += 1;
      if (fragment.col0 !== win.x || fragment.tones.length !== win.w) {
        reject('range', `版层 ${layer.name} 的片段超出许可区窗口`);
      }
      if (fragment.line >= catalog.rowHashes.length) {
        reject('range', `版层 ${layer.name} 的片段行号超出原件画幅`);
      }
      for (const tone of fragment.tones) {
        if (tone) active += 1;
        if (tone > 15) {
          reject('format', '片段色量超出 0 至 15');
        }
      }
      leaves.push(fragmentLeaf(fragment.line, fragment.col0, fragment.tones,
        catalog.rowHashes[fragment.line]!));
    }
    if (!merkleRoot(leaves).equals(claimedRoot)) {
      reject('proof', `版层 ${layer.name} 的片段核对未通过，与登记目录所代表的原件不一致`);
    }
    if (!active) {
      reject('incomplete', `版层 ${layer.name} 在许可区内没有实际参与的色点`);
    }

    for (let k = 0; k < fragmentCount; k += 1) {
      for (let c = 0; c < win.w; c += 1) {
        const tone = fragments[k]!.tones[c]!;
        if (!tone) continue;
        const [paperX, paperY] = transformed(win.x + c, win.y + k, catalog.header, layer);
        if (!inScope(paperX, paperY, scope)) {
          reject('range', `版层 ${layer.name} 有色点落在许可区之外`);
        }
        composite[(paperY - scope.y) * scope.w + (paperX - scope.x)] += tone;
        inkUse[layer.ink] += tone;
      }
    }
    layers.push({
      label: layer.name, plate: { ...layer.plate }, digest,
      catalogDigest: catalog.directoryDigest.toString('hex'),
      window: { ...win }, rows: fragmentCount, active,
      merkleRoot: claimedRoot.toString('hex'),
    });
  }

  const claimedBitmap = input.bytes(hashBytes).toString('hex');
  const claimedPeak = input.word();
  const claimedMarked = input.word();
  const inkCount = integer(input.byte(), 1, inks.length, '许可印色数');
  const claimedInk: Record<string, number> = {};
  let previous = -1;
  for (let i = 0; i < inkCount; i += 1) {
    const inkIndex = input.byte();
    if (inkIndex <= previous) {
      reject('format', '许可印色重复或顺序不正确');
    }
    previous = inkIndex;
    claimedInk[inks[inkIndex]!] = input.word();
  }
  input.end();

  let peak = 0;
  let marked = 0;
  const bitmap = Buffer.alloc(composite.length * 2);
  for (const [index, tone] of composite.entries()) {
    peak = Math.max(peak, tone);
    if (tone) marked += 1;
    if (tone > order.pointBudget) {
      reject('proof', '许可区内同点合成色量超过批准额度');
    }
    bitmap.writeUInt16BE(tone, index * 2);
  }
  if (!marked) {
    reject('incomplete', '许可区合成结果没有可见内容');
  }
  const bitmapDigest = sha(bitmap).toString('hex');
  if (bitmapDigest !== claimedBitmap || peak !== claimedPeak || marked !== claimedMarked) {
    reject('proof', '从各层片段重新合成的许可区结果与领取件记录不一致');
  }
  const usedInks = inks.filter(ink => inkUse[ink] > 0);
  if (usedInks.length !== inkCount
      || usedInks.some(ink => claimedInk[ink] !== inkUse[ink])) {
    reject('proof', '许可区各色用量与领取件记录不一致');
  }
  for (const ink of usedInks) {
    if (inkUse[ink]! > (order.inkBudget[ink] ?? 0)) {
      reject('proof', `许可区内 ${ink} 色量超过工位额度`);
    }
  }

  const inkBudget: Partial<Record<Ink, number>> = {};
  for (const ink of usedInks) {
    inkBudget[ink] = order.inkBudget[ink]!;
  }
  return {
    receipt: sha(source).toString('hex'),
    workDigest: sha(encodeWork(order)).toString('hex'),
    scope: { ...scope }, trim: { ...order.trim }, layers,
    composite: { bitmapDigest, peak, marked, inkUse: { ...inkUse } },
    budgets: { pointBudget: order.pointBudget, inkBudget },
  };
}
