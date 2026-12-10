import { hex, integer, key, paperText, reject } from '../errors.js';
import { type Box, layerCap, rotation, validateWork, type Layer, type Work } from '../desk/layout.js';
import { rasterCap } from '../plate/binary.js';
import { readInk, type Ink, type PlateDraft } from '../plate/format.js';
import type { RegisteredPlate, ScopeBox } from '../receipt/claim.js';

const decoder = new TextDecoder('utf8', { fatal: true });
export const configCap = 1_200_000;

export function json(bytes: Buffer): unknown {
  try {
    return JSON.parse(decoder.decode(bytes)) as unknown;
  } catch {
    reject('format', '需要 UTF-8 JSON 文件');
  }
}

function object(value: unknown, fields?: readonly string[]): Record<string, unknown> {
  if (typeof value !== 'object' || !value || Array.isArray(value)) {
    reject('format', '需要对象');
  }
  const record = value as Record<string, unknown>;
  if (fields) {
    for (const field of fields) {
      if (!Object.hasOwn(record, field)) reject('format', `缺少 ${field}`);
    }
    if (Object.keys(record).some(k => !fields.includes(k))) {
      reject('format', '包含未登记输入字段');
    }
  }
  return record;
}

function list(value: unknown, min: number, max: number, name: string): unknown[] {
  if (!Array.isArray(value)) {
    reject('format', `${name}需要数组`);
  }
  integer(value.length, min, max, name);
  return value;
}

function dimensions(value: Record<string, unknown>): { width: number; height: number } {
  return { width: integer(value.width, 1, rasterCap, '宽'), height: integer(value.height, 1, rasterCap, '高') };
}

export function draft(value: unknown): PlateDraft {
  const obj = object(value, ['studio', 'id', 'revision', 'ink', 'width', 'height', 'rows']);
  const { width, height } = dimensions(obj);
  return {
    width, height, studio: key(obj.studio, '制版室'), id: key(obj.id, '印版号'),
    revision: integer(obj.revision, 1, 65535, '版号'), ink: readInk(obj.ink),
    rows: list(obj.rows, height, height, '行数')
      .map(row => list(row, width, width, '行宽').map(tone => integer(tone, 0, 15, '色量'))),
  };
}

function trim(value: unknown): Box {
  const obj = object(value, ['x', 'y', 'width', 'height']);
  return { ...dimensions(obj), x: integer(obj.x, 0, rasterCap, '横坐标'),
    y: integer(obj.y, 0, rasterCap, '纵坐标') };
}

function layer(value: unknown): Layer {
  const obj = object(value, ['name', 'plate', 'digest', 'ink', 'x', 'y', 'rotate']);
  const ref = object(obj.plate, ['studio', 'id', 'revision']);
  return {
    name: key(obj.name, '版层名'), ink: readInk(obj.ink), digest: hex(obj.digest, '原件摘要'),
    x: integer(obj.x, -rasterCap, rasterCap, '横坐标'), y: integer(obj.y, -rasterCap, rasterCap, '纵坐标'),
    rotate: rotation(obj.rotate),
    plate: { studio: key(ref.studio, '制版室'), id: key(ref.id, '印版号'),
      revision: integer(ref.revision, 1, 65535, '版号') },
  };
}

export function work(value: unknown): Work {
  const obj = object(value, ['name', 'station', 'width', 'height', 'trim', 'pointBudget', 'inkBudget', 'layers']);
  const budget: Partial<Record<Ink, number>> = {};
  for (const [color, value] of Object.entries(object(obj.inkBudget))) {
    budget[readInk(color)] = integer(value, 0, 0xffffffff, '颜色总额度');
  }
  const job = {
    name: paperText(obj.name, '作业名'), station: key(obj.station, '工位'),
    ...dimensions(obj), trim: trim(obj.trim), inkBudget: budget,
    pointBudget: integer(obj.pointBudget, 1, 120, '单点额度'),
    layers: list(obj.layers, 1, layerCap, '版层数').map(layer),
  };
  validateWork(job);
  return job;
}

export function window(value: unknown): import('../plate/region.js').Window {
  const obj = object(value, ['x', 'y', 'w', 'h']);
  return {
    x: integer(obj.x, 0, rasterCap - 1, '窗口起始横轴'),
    y: integer(obj.y, 0, rasterCap - 1, '窗口起始纵轴'),
    w: integer(obj.w, 1, rasterCap, '窗口宽'),
    h: integer(obj.h, 1, rasterCap, '窗口高'),
  };
}

function point(value: unknown) {
  const obj = object(value, ['x', 'y']);
  return { x: integer(obj.x, 0, rasterCap, '横坐标'), y: integer(obj.y, 0, rasterCap, '纵坐标') };
}

export function slip(value: unknown): import('../receipt/register-slip.js').SlipRequest {
  const obj = object(value, ['workbench', 'paper', 'tolerance', 'marks']);
  return {
    workbench: paperText(obj.workbench, '校准场地'), paper: point(obj.paper),
    tolerance: integer(obj.tolerance, 0, 8, '校准允许偏差'),
    marks: list(obj.marks, 2, 12, '校准标记').map(item => {
      const mark = object(item, ['id', 'plate', 'print']);
      return { id: key(mark.id, '标记号'), plate: point(mark.plate), print: point(mark.print) };
    }),
  };
}

export function expected(value: unknown): import('../desk/inventory.js').ExpectedPlate[] {
  return list(value, 1, 64, '预期印版').map(item => {
    const row = object(item, ['ref', 'digest', 'width', 'height', 'ink']);
    const r = object(row.ref, ['studio', 'id', 'revision']);
    return { ...dimensions(row), digest: hex(row.digest, '原件摘要'), ink: readInk(row.ink),
      ref: { studio: key(r.studio, '制版室'), id: key(r.id, '印版号'), revision: integer(r.revision, 1, 65535, '版号') } };
  });
}

export function scope(value: unknown): ScopeBox {
  const obj = object(value, ['x', 'y', 'w', 'h']);
  return {
    x: integer(obj.x, 0, rasterCap - 1, '许可区起始横轴'),
    y: integer(obj.y, 0, rasterCap - 1, '许可区起始纵轴'),
    w: integer(obj.w, 1, rasterCap, '许可区宽'),
    h: integer(obj.h, 1, rasterCap, '许可区高'),
  };
}

export function registry(value: unknown): RegisteredPlate[] {
  return list(value, 1, layerCap, '登记原件').map(item => {
    const row = object(item, ['ref', 'digest', 'catalogDigest', 'width', 'height', 'ink']);
    const r = object(row.ref, ['studio', 'id', 'revision']);
    return {
      ...dimensions(row),
      digest: hex(row.digest, '原版摘要'),
      catalogDigest: hex(row.catalogDigest, '目录摘要'),
      ink: readInk(row.ink),
      ref: { studio: key(r.studio, '制版室'), id: key(r.id, '印版号'),
        revision: integer(r.revision, 1, 65535, '版号') },
    };
  });
}

export function names(value: unknown): string[] {
  return list(value, 1, layerCap, '公开版层名').map(item => key(item, '版层名'));
}
