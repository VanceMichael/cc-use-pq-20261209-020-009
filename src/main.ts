import { reconcile } from './desk/inventory.js';
import { regionOf } from './plate/region.js';
import { checkSlip, makeSlip, slipCap } from './receipt/register-slip.js';
import { ProofFault, reject } from './errors.js';
import { finger, plateCap } from './plate/binary.js';
import { encodePlate, scanPlate } from './plate/format.js';
import { Depot } from './desk/depot.js';
import { compare } from './desk/compare.js';
import { produce } from './desk/impression.js';
import { archiveCap, checkRelease, release } from './receipt/archive.js';
import { catalogPrefix, checkClaim, claimCap, issueClaim, parseCatalog } from './receipt/claim.js';
import { readFile, writeComplete } from './cli/files.js';
import { configCap, draft, expected, json, names, registry, scope, slip, window, work } from './cli/input.js';

const help = `离线版画样张交接台
  encode <印版 JSON> <输出印版>
  inspect <印版>
  region <窗口 JSON> <印版>
  inventory <预期 JSON> <印版> [更多印版...]
  calibrate <测量 JSON> <印版> <校准交接件>
  verify-alignment <校准交接件>
  sample <作业 JSON> <印版> [更多印版...]
  compare <旧作业 JSON> <新作业 JSON> <印版> [更多印版...]
  release <作业 JSON> <输出交接件> <印版> [更多印版...]
  verify <交接件>
  catalog <印版>
  claim <许可区 JSON> <作业 JSON> <输出领取件> <印版> [更多印版...] [--layers <名单 JSON>]
  verify-claim <领取件> <登记 JSON>`;

function args(input: string[], min: number, max = min): void {
  if (input.length < min || input.length > max) {
    reject('format', '参数数量错误，请查看 --help');
  }
}

async function j(path: string): Promise<unknown> {
  return json(await readFile(path, configCap));
}

async function load(paths: string[]): Promise<Depot> {
  const depot = new Depot();
  for (const path of paths) depot.add(await readFile(path, plateCap));
  return depot;
}

async function run([command, ...input]: string[]): Promise<unknown> {
  switch (command) {
    case 'encode': {
      args(input, 2);
      const bytes = encodePlate(draft(await j(input[0])));
      await writeComplete(input[1], bytes);
      const { header, fingerprint } = scanPlate(bytes);
      return { header, fingerprint, bytes: bytes.length };
    }
    case 'inspect': {
      args(input, 1);
      const mark = scanPlate(await readFile(input[0], plateCap));
      return { ...mark, lines: mark.lines.map(line => {
        if (line.status === 'bad') return line;
        const { values, ...location } = line;
        return { ...location, samples: Array.from(values) };
      }) };
    }
    case 'region':
      args(input, 2);
      return regionOf(await readFile(input[1], plateCap), window(await j(input[0])));
    case 'inventory': {
      args(input, 2, 65);
      const queue = [];
      for (const [i, file] of input.slice(1).entries()) {
        queue.push({ name: 'ARRIVAL-' + (i + 1), bytes: await readFile(file, plateCap) });
      }
      return reconcile(expected(await j(input[0])), queue);
    }
    case 'calibrate': {
      args(input, 3);
      const bytes = makeSlip(slip(await j(input[0])), await readFile(input[1], plateCap));
      const info = checkSlip(bytes);
      await writeComplete(input[2], bytes);
      return info;
    }
    case 'verify-alignment':
      args(input, 1);
      return checkSlip(await readFile(input[0], slipCap));
    case 'sample': {
      args(input, 2, 9);
      return produce(await load(input.slice(1)), work(await j(input[0])));
    }
    case 'compare': {
      args(input, 3, 18);
      return compare(await load(input.slice(2)), work(await j(input[0])), work(await j(input[1])));
    }
    case 'release': {
      args(input, 3, 10);
      const bytes = release(await load(input.slice(2)), work(await j(input[0])));
      const result = checkRelease(bytes);
      await writeComplete(input[1], bytes);
      return result;
    }
    case 'verify':
      args(input, 1);
      return checkRelease(await readFile(input[0], archiveCap));
    case 'catalog': {
      args(input, 1);
      const bytes = await readFile(input[0], plateCap);
      const prefix = catalogPrefix(bytes);
      const catalog = parseCatalog(prefix);
      return {
        ref: { studio: catalog.header.studio, id: catalog.header.id, revision: catalog.header.revision },
        digest: finger(bytes), catalogDigest: catalog.directoryDigest.toString('hex'),
        ink: catalog.header.ink, width: catalog.header.width, height: catalog.header.height,
        catalogBytes: prefix.length,
      };
    }
    case 'claim': {
      if (input.length < 4) reject('format', '参数数量错误，请查看 --help');
      const flagAt = input.findIndex(part => part === '--layers');
      const positional = flagAt === -1 ? input : input.slice(0, flagAt);
      if (positional.length < 4 || positional.length > 11
          || (flagAt !== -1 && (flagAt !== input.length - 2 || positional.includes('--layers')))) {
        reject('format', '参数数量错误，请查看 --help');
      }
      const [scopePath, orderPath, output, ...platePaths] = positional;
      const chosen = flagAt === -1 ? undefined
        : names(await j(input[flagAt + 1]!));
      const order = work(await j(orderPath));
      const bytes = issueClaim(await load(platePaths), order, scope(await j(scopePath)), chosen);
      const result = checkClaim(bytes, await buildRegistry(order, platePaths, chosen));
      await writeComplete(output, bytes);
      return { ...result, bytes: bytes.length };
    }
    case 'verify-claim': {
      args(input, 2);
      return checkClaim(await readFile(input[0], claimCap), registry(await j(input[1])));
    }
    default:
      reject('format', '未知命令，请查看 --help');
  }
}

async function buildRegistry(order: ReturnType<typeof work>, platePaths: string[],
    chosen: readonly string[] | undefined): Promise<ReturnType<typeof registry>> {
  const wanted = new Set(chosen ?? order.layers.map(layer => layer.name));
  const rows: ReturnType<typeof registry> = [];
  for (const path of platePaths) {
    const bytes = await readFile(path, plateCap);
    const added = new Depot().add(bytes);
    const layer = order.layers.find(item => item.plate.studio === added.header.studio
      && item.plate.id === added.header.id && item.plate.revision === added.header.revision);
    if (!layer || !wanted.has(layer.name)) continue;
    rows.push({
      ref: { studio: added.header.studio, id: added.header.id, revision: added.header.revision },
      digest: added.digest,
      catalogDigest: parseCatalog(catalogPrefix(bytes)).directoryDigest.toString('hex'),
      ink: added.header.ink, width: added.header.width, height: added.header.height,
    });
  }
  return rows;
}

const input = process.argv.slice(2);
if (!input.length || input[0] === '--help') {
  console.log(help);
} else {
  try {
    console.log(JSON.stringify(await run(input), null, 2));
  } catch (err) {
    const known = err instanceof ProofFault;
    console.error(JSON.stringify({
      code: known ? err.code : 'io', message: err instanceof Error ? err.message : String(err),
      ...(known && err.offset !== undefined ? { offset: err.offset } : {}),
    }));
    process.exitCode = 1;
  }
}
