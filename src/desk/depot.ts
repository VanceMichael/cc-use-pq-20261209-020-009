import { hex, integer, key, reject } from '../errors.js';
import { plateCap } from '../plate/binary.js';
import { scanPlate, type PlateHeader, type PlateScan } from '../plate/format.js';

const maxPlates = 64;
const totalLimit = 8 * plateCap;

export interface PlateRef {
  readonly studio: string;
  readonly id: string;
  readonly revision: number;
}

export interface AddedPlate {
  readonly header: PlateHeader;
  readonly digest: string;
  readonly usableLines: number;
  readonly badLines: number;
  readonly repeated: boolean;
}

interface Stored {
  readonly input: Buffer;
  readonly scan: PlateScan;
  readonly summary: AddedPlate;
}

export function refKey(ref: PlateRef): string {
  return [key(ref.studio, '制版室'), key(ref.id, '印版号码'),
    integer(ref.revision, 1, 65535, '版号')].join('/');
}

export class Depot {
  private readonly entries = new Map<string, Stored>();
  private count = 0;

  add(bytes: Buffer): AddedPlate {
    const privateCopy = Buffer.from(bytes);
    const scan = scanPlate(privateCopy);
    const ref = refKey(scan.header);
    const prior = this.entries.get(ref);
    if (prior) {
      if (scan.fingerprint !== prior.scan.fingerprint) {
        reject('duplicate', '同一制版室和版号已有不同资料');
      }
      return { ...structuredClone(prior.summary), repeated: true };
    }
    if (this.entries.size >= maxPlates || this.count + bytes.length > totalLimit) {
      reject('limit', '制版台持有的原件超出总额度');
    }
    const usableLines = scan.lines.filter(line => line.status === 'ok').length;
    const summary = {
      header: scan.header, digest: scan.fingerprint, usableLines,
      badLines: scan.lines.length - usableLines, repeated: false,
    };
    this.entries.set(ref, { input: privateCopy, scan, summary });
    this.count += bytes.length;
    return structuredClone(summary);
  }

  list(studio?: string): AddedPlate[] {
    if (studio !== undefined) key(studio, '制版室');
    return [...this.entries.values()]
      .filter(entry => studio === undefined || entry.scan.header.studio === studio)
      .map(entry => structuredClone(entry.summary))
      .sort((a, b) => refKey(a.header).localeCompare(refKey(b.header), 'en'));
  }

  private locate(ref: PlateRef, waitFor: string): Stored {
    const expected = hex(waitFor, '登记的印版摘要');
    const selected = this.entries.get(refKey(ref));
    if (!selected) {
      reject('unknown', '未收到所登记的印版');
    }
    if (selected.scan.fingerprint !== expected) {
      reject('digest', '所取原件与打样指定的摘要不符');
    }
    return selected;
  }

  scan(ref: PlateRef, expect: string): PlateScan {
    return structuredClone(this.locate(ref, expect).scan);
  }

  bytes(ref: PlateRef, expect: string): Buffer {
    return Buffer.from(this.locate(ref, expect).input);
  }
}
