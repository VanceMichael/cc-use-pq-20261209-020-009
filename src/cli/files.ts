import { constants } from 'node:fs';
import { open, lstat, rename, unlink } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { basename, dirname, join } from 'node:path';
import { reject } from '../errors.js';

export async function readFile(path: string, max: number): Promise<Buffer> {
  if (!(await lstat(path)).isFile()) {
    reject('io', '只接受本机普通文件');
  }
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0));
  try {
    const stat = await file.stat();
    if (!stat.isFile()) {
      reject('io', '只接受本机普通文件');
    }
    if (stat.size > max) {
      reject('limit', '文件超过本命令的读取上限');
    }
    const result = Buffer.alloc(stat.size);
    let filled = 0;
    while (filled !== result.length) {
      const { bytesRead } = await file.read(result, filled, result.length - filled, filled);
      if (!bytesRead) reject('length', '文件在读取途中缩短');
      filled += bytesRead;
    }
    const extra = await file.read(Buffer.alloc(1), 0, 1, filled);
    const after = await file.stat();
    if (extra.bytesRead || after.mtimeMs !== stat.mtimeMs || after.size !== stat.size) {
      reject('io', '文件在读取途中改变');
    }
    return result;
  } finally {
    await file.close();
  }
}

export async function writeComplete(output: string, bytes: Buffer): Promise<void> {
  const part = join(dirname(output), `.${basename(output)}.${randomUUID()}.part`);
  const f = await open(part, 'wx', 0o600);
  try {
    try {
      await f.writeFile(bytes);
      await f.sync();
    } finally {
      await f.close();
    }
    await rename(part, output);
  } catch (err) {
    await unlink(part).catch(() => {});
    throw err;
  }
}
