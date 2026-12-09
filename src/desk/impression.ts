import { finger } from '../plate/binary.js';
import { ProofFault } from '../errors.js';
import type { LineIdentity, PlateScan } from '../plate/format.js';
import { Depot } from './depot.js';
import { inBox, orderedTotals, placed, transformed, validateWork, type Layer, type Work } from './layout.js';

const issueLimit = 16;

export interface Obstruction {
  readonly kind: 'source' | 'ink' | 'damaged' | 'outside' | 'budget' | 'trim';
  readonly text: string;
  readonly layer?: string;
  readonly x?: number;
  readonly y?: number;
  readonly row?: number;
}

export interface LayerEvidence {
  readonly label: string;
  readonly plateDigest: string;
  readonly lines: readonly LineIdentity[];
}

export interface Impression {
  readonly name: string;
  readonly station: string;
  readonly supported: boolean;
  readonly issueCount: number;
  readonly issues: readonly Obstruction[];
  readonly inkUse: Readonly<Record<string, number>>;
  readonly inkOutsideTrim: number;
  readonly marked: number;
  readonly peak: number;
  readonly bitmapDigest: string;
  readonly evidence: readonly LayerEvidence[];
}

class Obstructions {
  readonly values: Obstruction[] = [];
  total = 0;

  add(issue: Obstruction): void {
    this.total += 1;
    if (this.values.length < issueLimit) {
      this.values.push(issue);
    }
  }
}

class Sheet {
  readonly pixels: Uint16Array;
  readonly body: Buffer;
  readonly inkUse: Record<string, number>;
  readonly blockers = new Obstructions();
  readonly evidence: LayerEvidence[] = [];
  outsideTrim = 0;

  constructor(readonly work: Work) {
    this.pixels = new Uint16Array(work.width * work.height);
    this.body = Buffer.alloc(this.pixels.length * 2);
    this.inkUse = orderedTotals(work.inkBudget);
  }

  private addPoint(ink: Layer, tone: number, x: number, y: number): void {
    if (!tone) {
      return;
    }
    if (!inBox(x, y, { x: 0, y: 0, width: this.work.width, height: this.work.height })) {
      this.blockers.add({ kind: 'outside', layer: ink.name, x, y, text: '有色像素伸出样张边界' });
      return;
    }
    const index = y * this.work.width + x;
    this.pixels[index] += tone;
    this.inkUse[ink.ink] += tone;
    if (!inBox(x, y, this.work.trim)) {
      this.outsideTrim += tone;
    }
  }

  addLayer(layer: Layer, plate: PlateScan): void {
    if (plate.header.ink !== layer.ink) {
      this.blockers.add({ kind: 'ink', layer: layer.name, text: '原件印色与打样指定印色不同' });
      return;
    }
    const evidence: LineIdentity[] = [];
    const extent = placed(plate.header, layer);
    if (extent.x >= this.work.width || extent.y >= this.work.height
        || extent.x + extent.width <= 0 || extent.y + extent.height <= 0) {
      this.blockers.add({ kind: 'outside', layer: layer.name, text: '版层位置与样张没有交集' });
      return;
    }
    for (const row of plate.lines) {
      if (row.status !== 'ok') {
        this.blockers.add({ kind: 'damaged', layer: layer.name, row: row.line, text: row.detail });
        continue;
      }
      const { line, offset, count, digest } = row;
      evidence.push({ line, offset, count, digest });
      for (const [col, value] of row.values.entries()) {
        const [x, y] = transformed(col, line, plate.header, layer);
        this.addPoint(layer, value, x, y);
      }
    }
    this.evidence.push({ label: layer.name, plateDigest: plate.fingerprint, lines: evidence });
  }

  result(): Impression {
    let peak = 0;
    let marked = 0;
    const { width, inkBudget, pointBudget, name, station } = this.work;
    for (const [index, tone] of this.pixels.entries()) {
      peak = Math.max(peak, tone);
      if (tone) marked += 1;
      if (tone > pointBudget) {
        this.blockers.add({
          kind: 'budget', x: index % width, y: Math.floor(index / width), text: '合成色量超过同点额度',
        });
      }
      this.body.writeUInt16BE(tone, index * 2);
    }
    for (const [ink, cap] of Object.entries(inkBudget)) {
      if (this.inkUse[ink] > cap) {
        this.blockers.add({ kind: 'budget', text: `${ink} 总色量超过工位额度` });
      }
    }
    if (marked === 0) {
      this.blockers.add({ kind: 'trim', text: '样张无可见内容' });
    }
    return {
      name, station, supported: this.blockers.total === 0, issueCount: this.blockers.total,
      issues: this.blockers.values, inkUse: this.inkUse, inkOutsideTrim: this.outsideTrim,
      marked, peak, bitmapDigest: finger(this.body), evidence: this.evidence,
    };
  }
}

export function produce(depot: Depot, work: Work): Impression {
  validateWork(work);
  const sheet = new Sheet(work);
  for (const layer of work.layers) {
    let source: PlateScan;
    try {
      source = depot.scan(layer.plate, layer.digest);
    } catch (err) {
      if (!(err instanceof ProofFault)) throw err;
      sheet.blockers.add({ kind: 'source', layer: layer.name, text: err.message });
      continue;
    }
    sheet.addLayer(layer, source);
  }
  return sheet.result();
}
