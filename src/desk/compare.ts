import { reject } from '../errors.js';
import { Depot } from './depot.js';
import { produce, type Impression } from './impression.js';
import type { Work } from './layout.js';

export interface Difference {
  readonly sameRaster: boolean;
  readonly okBefore: boolean;
  readonly okAfter: boolean;
  readonly inkChanges: readonly { ink: string; before: number; after: number }[];
  readonly replaced: readonly { layer: string; from: string | null; to: string | null }[];
  readonly changedPeak: number;
  readonly changedTrim: number;
  readonly changedCount: number;
}

function compareEvidence(before: Impression, after: Impression): Difference['replaced'] {
  const a = new Map(before.evidence.map(layer => [layer.label, layer.plateDigest]));
  const b = new Map(after.evidence.map(layer => [layer.label, layer.plateDigest]));
  const all = [...new Set([...a.keys(), ...b.keys()])].sort();
  return all.flatMap(layer => {
    const from = a.get(layer) ?? null;
    const to = b.get(layer) ?? null;
    return from === to ? [] : [{ layer, from, to }];
  });
}

export function compare(depot: Depot, left: Work, right: Work): Difference {
  if (left.width !== right.width || left.height !== right.height) {
    reject('range', '比较两份成品时样张尺寸须相同');
  }
  const a = produce(depot, left);
  const b = produce(depot, right);
  const inks = [...new Set([...Object.keys(a.inkUse), ...Object.keys(b.inkUse)])].sort();
  const inkChanges = inks.flatMap(ink => {
    const before = a.inkUse[ink] ?? 0;
    const after = b.inkUse[ink] ?? 0;
    return before === after ? [] : [{ ink, before, after }];
  });
  return {
    sameRaster: a.supported && b.supported && a.bitmapDigest === b.bitmapDigest,
    okBefore: a.supported,
    okAfter: b.supported,
    inkChanges, replaced: compareEvidence(a, b),
    changedPeak: b.peak - a.peak,
    changedTrim: b.inkOutsideTrim - a.inkOutsideTrim,
    changedCount: b.marked - a.marked,
  };
}
