import { hex, integer, key, paperText, reject } from '../errors.js';
import { BufferSink, Cursor, hashBytes, rasterCap } from '../plate/binary.js';
import { inks, readInk, type Ink } from '../plate/format.js';
import { layerCap, rotation, validateWork, type Box, type Layer, type Work } from '../desk/layout.js';

const maxWork = 4096;

function writeBox(writer: BufferSink, trim: Box): void {
  writer.short(trim.x).short(trim.y).short(trim.width).short(trim.height);
}

function readBox(reader: Cursor): Box {
  return { x: reader.short(), y: reader.short(), width: reader.short(), height: reader.short() };
}

function writeLayer(writer: BufferSink, layer: Layer): void {
  writer.text(layer.name, 24).text(layer.plate.studio, 24).text(layer.plate.id, 24)
    .short(layer.plate.revision).bytes(Buffer.from(layer.digest, 'hex')).byte(inks.indexOf(layer.ink))
    .short(layer.x + rasterCap).short(layer.y + rasterCap).short(layer.rotate);
}

function readLayer(reader: Cursor): Layer {
  return {
    name: key(reader.text(24), '版层名'),
    plate: { studio: reader.text(24), id: reader.text(24), revision: reader.short() },
    digest: hex(reader.bytes(hashBytes).toString('hex'), '制版摘要'),
    ink: readInk(inks[reader.byte()]),
    x: reader.short() - rasterCap,
    y: reader.short() - rasterCap,
    rotate: rotation(reader.short()),
  };
}

export function encodeWork(value: Work): Buffer {
  validateWork(value);
  const output = new BufferSink(maxWork);
  output.text(value.name, 120).text(value.station, 24)
    .short(value.width).short(value.height);
  writeBox(output, value.trim);
  output.byte(value.pointBudget);
  const budgets = inks.filter(ink => Object.hasOwn(value.inkBudget, ink));
  output.byte(budgets.length);
  for (const ink of budgets) {
    output.byte(inks.indexOf(ink)).word(value.inkBudget[ink]!);
  }
  output.byte(value.layers.length);
  for (const layer of value.layers) writeLayer(output, layer);
  return output.finish();
}

export function decodeWork(input: Buffer): Work {
  if (input.length > maxWork) reject('limit', '交接单所附的样张规则过大');
  const reader = new Cursor(input);
  const name = paperText(reader.text(120), '作业');
  const station = key(reader.text(24), '工位');
  const width = reader.short();
  const height = reader.short();
  const trim = readBox(reader);
  const pointBudget = reader.byte();
  const count = integer(reader.byte(), 1, inks.length, '工位颜色数');
  const inkBudget: Partial<Record<Ink, number>> = {};
  let previous = -1;
  for (let i = 0; i < count; i += 1) {
    const value = reader.byte();
    if (value <= previous) {
      reject('format', '工位颜色重复或顺序不正确');
    }
    previous = value;
    inkBudget[readInk(inks[value])] = reader.word();
  }
  const layers = Array.from({ length: integer(reader.byte(), 1, layerCap, '版层数') }, () => readLayer(reader));
  reader.end();
  const value = { name, station, width, height, trim, pointBudget, inkBudget, layers };
  validateWork(value);
  return value;
}
