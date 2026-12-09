import { hex, integer, key, paperText, reject } from '../errors.js';
import { rasterCap } from '../plate/binary.js';
import { inks, readInk, type Ink, type PlateHeader } from '../plate/format.js';
import { maxTone } from '../plate/runs.js';
import { refKey, type PlateRef } from './depot.js';

export const rotations = [0, 90, 180, 270] as const;
export type Rotation = typeof rotations[number];
export const layerCap = 8;

export interface Box {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface Layer {
  readonly name: string;
  readonly plate: PlateRef;
  readonly digest: string;
  readonly ink: Ink;
  readonly x: number;
  readonly y: number;
  readonly rotate: Rotation;
}

export interface Work {
  readonly name: string;
  readonly station: string;
  readonly width: number;
  readonly height: number;
  readonly trim: Box;
  readonly pointBudget: number;
  readonly inkBudget: Readonly<Partial<Record<Ink, number>>>;
  readonly layers: readonly Layer[];
}

export function rotation(input: unknown): Rotation {
  if (!rotations.some(x => x === input)) {
    reject('format', '当前只接受四种直角方向');
  }
  return input as Rotation;
}

export function validateTrim(value: Box, width: number, height: number): void {
  integer(value.x, 0, width - 1, '裁切横坐标');
  integer(value.y, 0, height - 1, '裁切纵坐标');
  integer(value.width, 1, width - value.x, '裁切宽度');
  integer(value.height, 1, height - value.y, '裁切高度');
}

export function validateWork(work: Work): void {
  paperText(work.name, '打样作业名');
  key(work.station, '工位编号');
  integer(work.width, 1, rasterCap, '样张宽度');
  integer(work.height, 1, rasterCap, '样张高度');
  validateTrim(work.trim, work.width, work.height);
  integer(work.pointBudget, 1, maxTone * layerCap, '同点最大色量');
  const budget = Object.entries(work.inkBudget);
  if (!budget.length) {
    reject('format', '工位没有登记任何印色额度');
  }
  for (const [ink, total] of budget) {
    readInk(ink);
    integer(total, 0, work.width * work.height * maxTone * layerCap, '工位颜色总额度');
  }
  integer(work.layers.length, 1, layerCap, '印色层数');
  const names = new Set<string>();
  const refs = new Set<string>();
  for (const layer of work.layers) {
    key(layer.name, '版层名');
    const ref = refKey(layer.plate);
    if (names.has(layer.name) || refs.has(ref)) {
      reject('duplicate', '同一作业中版层名和原件版号必须各自唯一');
    }
    names.add(layer.name);
    refs.add(ref);
    hex(layer.digest, '制版摘要');
    readInk(layer.ink);
    if (!Object.hasOwn(work.inkBudget, layer.ink)) {
      reject('format', `工位未登记 ${layer.ink} 印色额度`);
    }
    rotation(layer.rotate);
    integer(layer.x, -rasterCap, rasterCap, '套准横坐标');
    integer(layer.y, -rasterCap, rasterCap, '套准纵坐标');
  }
}

export function orderedTotals(budget: Work['inkBudget']): Record<string, number> {
  const totals: Record<string, number> = {};
  for (const ink of inks) {
    if (Object.hasOwn(budget, ink)) totals[ink] = 0;
  }
  return totals;
}

export function transformed(x: number, y: number, plate: PlateHeader, turn: Layer): [number, number] {
  const { rotate, x: dx, y: dy } = turn;
  switch (rotate) {
    case 0: return [dx + x, dy + y];
    case 90: return [dx + plate.height - 1 - y, dy + x];
    case 180: return [dx + plate.width - 1 - x, dy + plate.height - 1 - y];
    case 270: return [dx + y, dy + plate.width - 1 - x];
  }
}

export function placed(plate: PlateHeader, layer: Layer): Box {
  const quarter = layer.rotate === 90 || layer.rotate === 270;
  return {
    x: layer.x, y: layer.y,
    width: quarter ? plate.height : plate.width,
    height: quarter ? plate.width : plate.height,
  };
}

export function inBox(x: number, y: number, box: Box): boolean {
  return x >= box.x && x < box.x + box.width && y >= box.y && y < box.y + box.height;
}
