import { Depot } from '../src/desk/depot.js';
import type { Work } from '../src/desk/layout.js';
import { finger } from '../src/plate/binary.js';
import { encodePlate, type PlateDraft } from '../src/plate/format.js';
import type { SlipRequest } from '../src/receipt/register-slip.js';

export const black: PlateDraft = {
  studio: 'WEST', id: 'FRAME', revision: 1, ink: 'black', width: 4, height: 3,
  rows: [[0, 3, 3, 0], [2, 0, 0, 2], [0, 4, 4, 0]],
};
export const gold: PlateDraft = {
  studio: 'EAST', id: 'LETTER', revision: 1, ink: 'gold', width: 3, height: 3,
  rows: [[0, 5, 0], [1, 2, 1], [0, 0, 0]],
};
export function task(a = encodePlate(black), b = encodePlate(gold)): Work {
  return {
    name: '南厅版画展签', station: 'BENCH-2', width: 7, height: 6,
    trim: { x: 1, y: 1, width: 5, height: 4 }, pointBudget: 10,
    inkBudget: { black: 20, gold: 12 },
    layers: [
      { name: 'FRAME', plate: { studio: 'WEST', id: 'FRAME', revision: 1 }, digest: finger(a),
        ink: 'black', x: 0, y: 1, rotate: 0 },
      { name: 'TEXT', plate: { studio: 'EAST', id: 'LETTER', revision: 1 }, digest: finger(b),
        ink: 'gold', x: 1, y: 1, rotate: 90 },
    ],
  };
}
export function shelf() {
  const a = encodePlate(black);
  const b = encodePlate(gold);
  const depot = new Depot();
  depot.add(a);
  depot.add(b);
  return { a, b, depot, work: task(a, b) };
}
export const alignment: SlipRequest = {
  workbench: '复核台', paper: { x: 10, y: 11 }, tolerance: 0,
  marks: [
    { id: 'TOP', plate: { x: 0, y: 0 }, print: { x: 5, y: 4 } },
    { id: 'EDGE', plate: { x: 3, y: 0 }, print: { x: 5, y: 7 } },
    { id: 'LOW', plate: { x: 1, y: 2 }, print: { x: 3, y: 5 } },
  ],
};
