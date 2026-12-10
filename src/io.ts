import { constants } from 'node:fs';
import { lstat, open, realpath, rename, unlink } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { basename, dirname, join, resolve } from 'node:path';

export async function readLocal(path: string, maximum: number): Promise<Buffer> {
  const before = await lstat(path);
  if (!before.isFile() || before.size > maximum) {
    throw new RangeError('文件类型或字节数无效');
  }
  const file = await open(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  try {
    const now = await file.stat();
    if (!now.isFile() || now.dev!==before.dev || now.ino!==before.ino || now.size!==before.size) {
      throw new RangeError('文件在读取前已更换');
    }
    const output = Buffer.alloc(now.size);
    let offset = 0;
    while (offset<output.length) {
      const progress = await file.read(output,offset,output.length-offset,offset);
      if (!progress.bytesRead) {
        throw new RangeError('文件未完整读取');
      }
      offset += progress.bytesRead;
    }
    const final = await file.stat();
    if (final.mtimeMs!==now.mtimeMs || final.size!==now.size) {
      throw new RangeError('文件在读取过程中变化');
    }
    return output;
  } finally {
    await file.close();
  }
}

export async function readJSON(path: string) {
  return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(await readLocal(path,180*1024)));
}

export async function installResult(path: string, value: Buffer) {
  const parent = await realpath(dirname(resolve(path)));
  const scratch = join(parent,'.kit-'+randomUUID());
  const stream = await open(scratch,'wx',0o600);
  try {
    try {
      await stream.writeFile(value);
      await stream.sync();
    } finally {
      await stream.close();
    }
    await rename(scratch,join(parent,basename(path)));
  } finally {
    await unlink(scratch).catch((error: NodeJS.ErrnoException) => {
      if (error.code!=='ENOENT') {
        throw error;
      }
    });
  }
}
