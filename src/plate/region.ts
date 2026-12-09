import { integer, reject } from '../errors.js';
import { finger, rasterCap } from './binary.js';
import { scanPlate, type Ink, type LineIdentity } from './format.js';

export interface Window {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
}
interface Sample {
  readonly x: number;
  readonly y: number;
  readonly tone: number;
}
interface Band {
  readonly row: number;
  readonly count: number;
  readonly nonblank: number;
  readonly total: number;
}

export interface RegionReport {
  readonly source: string;
  readonly ink: Ink;
  readonly window: Window;
  readonly complete: boolean;
  readonly missing: readonly number[];
  readonly extent: { x0: number; y0: number; x1: number; y1: number } | null;
  readonly totals: { samples: number; active: number; knownClear: number; coverage: number; amount: number };
  readonly bands: readonly Band[];
  readonly evidence: readonly LineIdentity[];
  readonly peak: Sample | null;
  readonly fingerprint: string;
}

function validateWindow(region: Window, width: number, height: number): void {
  integer(region.x, 0, width - 1, '窗口左边');
  integer(region.y, 0, height - 1, '窗口上边');
  integer(region.w, 1, width - region.x, '窗口宽');
  integer(region.h, 1, height - region.y, '窗口高');
}

class Region {
  readonly evidence: LineIdentity[] = [];
  readonly missing: number[] = [];
  readonly bands: Band[] = [];
  readonly canonical: Buffer;
  peak: Sample | null = null;
  amount = 0;
  samples = 0;
  active = 0;
  private left = rasterCap;
  private top = rasterCap;
  private right = -1;
  private bottom = -1;

  constructor(readonly window: Window) {
    this.canonical = Buffer.alloc(window.w * window.h, 255);
  }

  add(entry: LineIdentity, row: Uint8Array): void {
    const { x, y, w } = this.window;
    this.evidence.push(entry);
    const offset = (entry.line - y) * w;
    let nonblank = 0;
    let total = 0;
    for (let col = 0; col < row.length; col += 1) {
      const tone = row[col];
      this.canonical[offset + col] = tone;
      total += tone;
      if (tone === 0) continue;
      const actualX = col + x;
      this.left = Math.min(this.left, actualX);
      this.top = Math.min(this.top, entry.line);
      this.right = Math.max(this.right, actualX);
      this.bottom = Math.max(this.bottom, entry.line);
      nonblank += 1;
      if (!this.peak || tone > this.peak.tone) this.peak = { x: actualX, y: entry.line, tone };
    }
    this.samples += row.length;
    this.amount += total;
    this.active += nonblank;
    this.bands.push({ row: entry.line, count: row.length, nonblank, total });
  }

  summarize(source: string, ink: Ink): RegionReport {
    const extent = this.right < 0 ? null : { x0: this.left, y0: this.top, x1: this.right, y1: this.bottom };
    const { w, h } = this.window;
    return {
      source, ink, window: this.window, complete: this.missing.length === 0,
      missing: this.missing, extent,
      totals: { samples: this.samples, active: this.active, knownClear: this.samples - this.active,
        coverage: this.samples / (w * h), amount: this.amount },
      bands: this.bands, evidence: this.evidence, peak: this.peak, fingerprint: finger(this.canonical),
    };
  }
}

export function regionOf(bytes: Buffer, window: Window): RegionReport {
  const scan = scanPlate(bytes);
  validateWindow(window, scan.header.width, scan.header.height);
  const report = new Region(window);
  for (const row of scan.lines.slice(window.y, window.y + window.h)) {
    if (row.status !== 'ok') {
      report.missing.push(row.line);
      continue;
    }
    const { offset, count, digest, line } = row;
    report.add({ offset, count, digest, line }, row.values.subarray(window.x, window.x + window.w));
  }
  return report.summarize(scan.fingerprint, scan.header.ink);
}

export function equivalentRegion(left: RegionReport, right: RegionReport): boolean {
  if (left.window.w !== right.window.w || left.window.h !== right.window.h || left.ink !== right.ink) {
    reject('range', '对照窗口的尺寸与印色必须相同');
  }
  return left.complete && right.complete && left.fingerprint === right.fingerprint;
}
