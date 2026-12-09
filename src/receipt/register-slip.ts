import { integer, key, paperText, reject } from '../errors.js';
import { BufferSink, finger, hashBytes, plateCap, unwrap, wrap } from '../plate/binary.js';
import { scanPlate } from '../plate/format.js';
import { register, type Fiducial, type Point, type Proposal } from '../desk/registration.js';

const tag = 'ALGN';
export const slipCap = plateCap + 2048;

export interface SlipRequest {
  readonly workbench: string;
  readonly paper: Point;
  readonly tolerance: number;
  readonly marks: readonly Fiducial[];
}
export interface Calibrated {
  readonly fingerprint: string;
  readonly plate: string;
  readonly request: SlipRequest;
  readonly proposal: Proposal;
}

function locate(bench: SlipRequest, plate: Buffer): Proposal {
  paperText(bench.workbench, '校准场地');
  const scan = scanPlate(plate);
  if (scan.lines.some(line => line.status !== 'ok')) {
    reject('incomplete', '校准留档需要行状材料完整的印版');
  }
  const fit = register(scan.header, bench.marks, bench.paper, bench.tolerance);
  if (!fit.selected) {
    reject('proof', fit.status === 'ambiguous' ? '试印存在多个等价的套准位置' : '试印标记超出允许偏差');
  }
  return fit.selected;
}

export function makeSlip(bench: SlipRequest, plate: Buffer): Buffer {
  const fit = locate(bench, plate);
  const { x, y } = fit.offset;
  const out = new BufferSink(slipCap - 37);
  out.text(bench.workbench, 120).short(bench.paper.x).short(bench.paper.y)
    .byte(bench.tolerance).byte(bench.marks.length)
    .short(fit.rotate).short(x + 512).short(y + 512);
  for (const mark of bench.marks) {
    out.text(mark.id, 24).short(mark.plate.x).short(mark.plate.y).short(mark.print.x).short(mark.print.y);
  }
  out.bytes(Buffer.from(finger(plate), 'hex')).word(plate.length).bytes(plate);
  return wrap(tag, out.finish(), slipCap);
}

export function checkSlip(input: Buffer): Calibrated {
  const reader = unwrap(tag, input, slipCap);
  const workbench = paperText(reader.text(120), '校准场地');
  const paper = { x: reader.short(), y: reader.short() };
  const tolerance = reader.byte();
  const count = integer(reader.byte(), 2, 12, '标记数');
  const rotate = reader.short();
  const offset = { x: reader.short() - 512, y: reader.short() - 512 };
  const marks: Fiducial[] = [];
  for (let i = 0; i < count; i += 1) {
    marks.push({
      id: key(reader.text(24), '校准标记'),
      plate: { x: reader.short(), y: reader.short() },
      print: { x: reader.short(), y: reader.short() },
    });
  }
  const digest = reader.bytes(hashBytes).toString('hex');
  const plate = reader.bytes(integer(reader.word(), 1, plateCap, '印版字节'));
  reader.end();
  if (digest !== finger(plate)) {
    reject('digest', '校准单中的印版已改变');
  }
  const request = { workbench, paper, tolerance, marks };
  const proposal = locate(request, plate);
  if (proposal.rotate !== rotate || proposal.offset.x !== offset.x || proposal.offset.y !== offset.y) {
    reject('proof', '从校准标记重新测量时套准位置无法重现');
  }
  return { fingerprint: finger(input), plate: digest, request, proposal };
}
