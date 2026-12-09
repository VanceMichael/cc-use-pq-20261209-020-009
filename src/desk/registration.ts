import { integer, key, reject } from '../errors.js';
import { rasterCap } from '../plate/binary.js';
import type { PlateHeader } from '../plate/format.js';
import { rotations, transformed, type Layer, type Rotation } from './layout.js';

export interface Point {
  readonly x: number;
  readonly y: number;
}
export interface Fiducial {
  readonly id: string;
  readonly print: Point;
  readonly plate: Point;
}
export interface Proposal {
  readonly rotate: Rotation;
  readonly offset: Point;
  readonly readings: readonly Residual[];
  readonly maxError: number;
  readonly totalError: number;
}
interface Residual {
  readonly id: string;
  readonly expected: Point;
  readonly observed: Point;
  readonly dx: number;
  readonly dy: number;
}

export interface Registration {
  readonly status: 'ready' | 'ambiguous' | 'out-of-range';
  readonly proposals: readonly Proposal[];
  readonly selected: Proposal | null;
}

function limitPoint(point: Point, xMax: number, yMax: number, label: string): void {
  integer(point.x, 0, xMax - 1, label + '横坐标');
  integer(point.y, 0, yMax - 1, label + '纵坐标');
}

function checkedMarks(marks: readonly Fiducial[], header: PlateHeader, frame: Point): void {
  integer(frame.x, 1, rasterCap, '样张宽度');
  integer(frame.y, 1, rasterCap, '样张高度');
  integer(marks.length, 2, 12, '标记数量');
  const ids = new Set<string>();
  const plateLocations = new Set<string>();
  const printLocations = new Set<string>();
  for (const mark of marks) {
    const id = key(mark.id, '标记编号');
    limitPoint(mark.print, frame.x, frame.y, '样张标记');
    limitPoint(mark.plate, header.width, header.height, '印版标记');
    const a = mark.plate.x + ',' + mark.plate.y;
    const b = mark.print.x + ',' + mark.print.y;
    if (ids.has(id) || plateLocations.has(a) || printLocations.has(b)) {
      reject('duplicate', '校准标记不能重复使用标记号或位置');
    }
    ids.add(id);
    plateLocations.add(a);
    printLocations.add(b);
  }
}

function fittedDose(values: readonly number[]): number[] {
  const ordered = [...values].sort((a, b) => a - b);
  const middle = ordered.length >>> 1;
  if (ordered.length % 2) {
    return [ordered[middle]];
  }
  const left = ordered[middle - 1];
  const right = ordered[middle];
  if (left === right) return [left];
  return [left, right];
}

function translated(mark: Fiducial, value: Point, offset: Point): Residual {
  const x = value.x + offset.x;
  const y = value.y + offset.y;
  return {
    id: mark.id, expected: mark.print, observed: { x, y },
    dx: x - mark.print.x, dy: y - mark.print.y,
  };
}

function candidates(header: PlateHeader, marks: readonly Fiducial[], rotate: Rotation, tolerance: number): Proposal[] {
  const origin = {
    x: 0, y: 0, rotate, name: 'ALIGN',
    plate: { studio: header.studio, id: header.id, revision: header.revision },
    digest: '', ink: header.ink,
  } satisfies Layer;
  const positions = marks.map(({ plate }) => {
    const [x, y] = transformed(plate.x, plate.y, header, origin);
    return { x, y };
  });
  const observed = positions[0];
  const expected = marks[0].print;
  const xs = fittedDose(positions.map((p, i) => marks[i].print.x - p.x));
  const ys = fittedDose(positions.map((p, i) => marks[i].print.y - p.y));
  const proposals: Proposal[] = [];
  const considered = new Set<string>();
  function add(x: number, y: number, eligible: boolean): void {
    const id = x + ',' + y;
    if (considered.has(id)) return;
    considered.add(id);
    const offset = { x, y };
    const readings = marks.map((mark, i) => translated(mark, positions[i], offset));
    const errors = readings.map(row => Math.abs(row.dx) + Math.abs(row.dy));
    const maxError = Math.max(...errors);
    if (eligible && maxError > tolerance) return;
    proposals.push({ rotate, offset, readings, maxError,
      totalError: errors.reduce((sum, item) => sum + item, 0) });
  }
  const centerX = expected.x - observed.x;
  const centerY = expected.y - observed.y;
  for (let dx = -tolerance; dx <= tolerance; dx += 1) {
    const room = tolerance - Math.abs(dx);
    for (let dy = -room; dy <= room; dy += 1) add(centerX + dx, centerY + dy, true);
  }
  if (proposals.length === 0) add(xs[0], ys[0], false);
  return proposals;
}

export function register(
  header: PlateHeader, marks: readonly Fiducial[], frame: Point, tolerance: number,
): Registration {
  integer(tolerance, 0, 8, '标记的允许偏差');
  checkedMarks(marks, header, frame);
  const sorted = rotations.flatMap(turn => candidates(header, marks, turn, tolerance)).sort((a, b) =>
    Number(a.maxError > tolerance) - Number(b.maxError > tolerance) || a.totalError - b.totalError || a.maxError - b.maxError || a.rotate - b.rotate
      || a.offset.x - b.offset.x || a.offset.y - b.offset.y);
  const best = sorted[0];
  const equallyGood = sorted.filter(x => x.totalError === best.totalError && x.maxError === best.maxError);
  const proposals = sorted.slice(0, 12);
  if (best.maxError > tolerance) {
    return { status: 'out-of-range', proposals, selected: null };
  }
  if (equallyGood.length !== 1) {
    return { status: 'ambiguous', proposals, selected: null };
  }
  return { status: 'ready', proposals, selected: best };
}
