import assert from 'node:assert/strict';
import { alignment, shelf, task } from './sample.js';
import { Depot } from '../src/desk/depot.js';
import { produce } from '../src/desk/impression.js';
import { reconcile } from '../src/desk/inventory.js';
import { finger } from '../src/plate/binary.js';
import { scanPlate } from '../src/plate/format.js';
import { regionOf } from '../src/plate/region.js';
import { checkRelease, release } from '../src/receipt/archive.js';
import { checkSlip, makeSlip } from '../src/receipt/register-slip.js';

const { a, b, depot, work } = shelf();
const expected = work.layers.map(layer => {
  const { header } = depot.scan(layer.plate, layer.digest);
  return { ref: layer.plate, digest: layer.digest, ink: layer.ink, width: header.width, height: header.height };
});
const damage = Buffer.from(b);
const bad = scanPlate(b).lines[1];
damage[bad.offset + 3] ^= 1;
const inspected = regionOf(damage, { x: 0, y: 0, w: 3, h: 3 });
assert.deepEqual(inspected.missing, [1]);
const arrival = reconcile(expected, [{ name: 'WEST', bytes: a }, { name: 'EAST', bytes: damage }]);
assert.equal(arrival.rows[1].status, 'damaged');
const incomplete = new Depot();
incomplete.add(a);
incomplete.add(damage);
assert.equal(produce(incomplete, task(a, damage)).supported, false);
assert.throws(() => release(incomplete, task(a, damage)), /尚不能领取/);
const finished = release(depot, work);
const reread = checkRelease(finished);
assert.equal(reread.impression.supported, true);
assert.equal(reread.impression.evidence[0].plateDigest, finger(a));
assert.deepEqual(reread.impression, produce(depot, work));
assert.equal(checkSlip(makeSlip(alignment, a)).proposal.rotate, 90);
console.log(JSON.stringify({
  missing: inspected.missing, quarantined: arrival.rows[1].status, released: reread.impression.supported,
  marked: reread.impression.marked, peak: reread.impression.peak,
}));
