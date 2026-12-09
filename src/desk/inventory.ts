import { hex, integer, key, reject } from '../errors.js';
import type { PlateRef } from './depot.js';
import { refKey } from './depot.js';
import { plateCap } from '../plate/binary.js';
import { scanPlate, type Ink, type PlateScan, readInk } from '../plate/format.js';

export interface ExpectedPlate {
  readonly ref: PlateRef;
  readonly digest: string;
  readonly ink: Ink;
  readonly width: number;
  readonly height: number;
}
export interface Arrival {
  readonly name: string;
  readonly bytes: Buffer;
}
interface Counted {
  readonly name: string;
  readonly scan: PlateScan;
}
type ShelfResult = {
  readonly ref: PlateRef;
  readonly status: 'ready' | 'missing' | 'different' | 'damaged' | 'ambiguous';
  readonly received: readonly string[];
  readonly badRows: readonly number[];
};
export interface Inventory {
  readonly complete: boolean;
  readonly unexpected: readonly string[];
  readonly unreadable: readonly { name: string; reason: string }[];
  readonly rows: readonly ShelfResult[];
  readonly scannedBytes: number;
}

function recordExpected(rows: readonly ExpectedPlate[]): Map<string, ExpectedPlate> {
  integer(rows.length, 1, 64, '预期印版数');
  const result = new Map<string, ExpectedPlate>();
  for (const row of rows) {
    const ref = refKey(row.ref);
    hex(row.digest, '印版摘要');
    readInk(row.ink);
    integer(row.width, 1, 512, '登记宽');
    integer(row.height, 1, 512, '登记高');
    if (result.has(ref)) reject('duplicate', '交接清单尚有重复的印版请求');
    result.set(ref, row);
  }
  return result;
}

function classify(expected: ExpectedPlate, found: readonly Counted[]): ShelfResult {
  const all = [...new Set(found.map(x => x.scan.fingerprint))];
  const received = found.map(x => x.name);
  const exact = found.find(x => x.scan.fingerprint === expected.digest);
  const badRows = [...new Set(found.flatMap(item => item.scan.lines.filter(x => x.status === 'bad').map(x => x.line)))];
  const ref = expected.ref;
  if (!all.length) return { ref, status: 'missing', received, badRows };
  if (all.length > 1) return { ref, status: 'ambiguous', received, badRows };
  if (badRows.length) return { ref, status: 'damaged', received, badRows };
  if (!exact || exact.scan.header.ink !== expected.ink || exact.scan.header.width !== expected.width
      || exact.scan.header.height !== expected.height) {
    return { ref, status: 'different', received, badRows };
  }
  return { ref, status: 'ready', received, badRows };
}

export function reconcile(expected: readonly ExpectedPlate[], arrivals: readonly Arrival[]): Inventory {
  integer(arrivals.length, 0, 100, '到件数');
  const needed = recordExpected(expected);
  const occupied = new Set<string>();
  const unexpected: string[] = [];
  const unreadable: { name: string; reason: string }[] = [];
  const perPlate = new Map<string, Counted[]>();
  let scannedBytes = 0;
  for (const { name, bytes } of arrivals) {
    key(name, '到件编号');
    if (occupied.has(name)) reject('duplicate', '到件编号重复');
    occupied.add(name);
    scannedBytes += bytes.length;
    if (scannedBytes > 12 * plateCap) reject('limit', '交接总材料超过核对预算');
    let scan: PlateScan;
    try {
      scan = scanPlate(bytes);
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      unreadable.push({ name, reason: error.message });
      continue;
    }
    const ref = refKey(scan.header);
    if (!needed.has(ref)) {
      unexpected.push(name);
    } else {
      const bucket = perPlate.get(ref) ?? [];
      bucket.push({ name, scan });
      perPlate.set(ref, bucket);
    }
  }
  const rows = [...needed.entries()].map(([name, item]) => classify(item, perPlate.get(name) ?? []));
  return {
    rows, scannedBytes, unexpected, unreadable,
    complete: rows.every(row => row.status === 'ready') && !unexpected.length && !unreadable.length,
  };
}
