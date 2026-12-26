// Host writes into, and reads out of, a folder that an agent can change. The
// agent can plant a symlink at the folder or at a file name, and can swap
// either one while the host is busy, so every step here refuses links and
// works through one open handle on the folder. Linux only: it needs
// /proc/self/fd.

import { constants } from "node:fs";
import { mkdir, open, readdir, readlink, realpath, unlink, type FileHandle } from "node:fs/promises";
import path from "node:path";

const FILE_NAME = /^[\w-][\w.-]{0,120}$/;

const codeOf = (err: unknown) => (err as NodeJS.ErrnoException | null)?.code;

/**
 * Opens `dir` without following a link at its last part, and gives back a
 * path that goes through the open handle: swapping the folder for a link
 * after this point changes nothing. `dir` must be a direct child of a folder
 * the host trusts (the worktree root). Null when it is not a real folder
 * there. The caller closes `handle`.
 */
async function holdAgentDir(dir: string): Promise<{ handle: FileHandle; held: string } | null> {
  const want = path.join(await realpath(path.dirname(dir)), path.basename(dir));
  const handle = await open(want, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW).catch(() => null);
  if (!handle) return null;
  const held = `/proc/self/fd/${handle.fd}`;
  // The folder that was opened is the one that was asked for, not something
  // a parent swapped in.
  if ((await readlink(held).catch(() => "")) !== want) {
    await handle.close();
    return null;
  }
  return { handle, held };
}

/**
 * Writes `dir/name`. `dir` must be a direct child of a folder the host
 * trusts (the worktree root): only its last part is checked for links.
 */
export async function writeIntoAgentDir(dir: string, name: string, data: Buffer): Promise<void> {
  if (!FILE_NAME.test(name)) throw new Error("bad_file_name");
  // Not recursive: a recursive mkdir walks through links on the way.
  await mkdir(path.join(await realpath(path.dirname(dir)), path.basename(dir))).catch((err) => {
    if (codeOf(err) !== "EEXIST") throw err;
  });
  const folder = await holdAgentDir(dir);
  if (!folder) throw new Error("bad_report_dir");
  try {
    const target = `${folder.held}/${name}`;
    // An old shot or a planted link goes first; unlink removes the link, not
    // what it points at. O_EXCL then refuses anything put back in between.
    await unlink(target).catch((err) => {
      if (codeOf(err) !== "ENOENT") throw err;
    });
    const file = await open(target, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o644);
    try {
      await file.writeFile(data);
    } finally {
      await file.close();
    }
  } finally {
    await folder.handle.close();
  }
}

/**
 * Reads the plain files of `dir` whose names match `pattern`, `first` before
 * the others, until `maxBytes` is used up (a file that no longer fits is left
 * out). Links, pipes, devices and folders are never read. Null when `dir` is
 * not a real folder. Same rule for `dir` as above.
 */
export async function readFromAgentDir(dir: string, o: { pattern: RegExp; maxBytes: number; first?: string }): Promise<{ name: string; data: Buffer }[] | null> {
  const folder = await holdAgentDir(dir).catch(() => null);
  if (!folder) return null;
  try {
    const names = (await readdir(folder.held))
      .filter((name) => o.pattern.test(name))
      .sort((a, b) => Number(b === o.first) - Number(a === o.first));
    const out: { name: string; data: Buffer }[] = [];
    let total = 0;
    for (const name of names) {
      // O_NONBLOCK: opening a pipe nobody writes to would wait forever.
      const file = await open(`${folder.held}/${name}`, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(() => null);
      if (!file) continue;
      try {
        // Asked of the open file, so it is about what will be read.
        const info = await file.stat();
        if (!info.isFile() || total + info.size > o.maxBytes) continue;
        // No more than the size just checked, even if the file grows meanwhile.
        const data = Buffer.alloc(info.size);
        let got = 0;
        while (got < data.length) {
          const { bytesRead } = await file.read(data, got, data.length - got, got);
          if (!bytesRead) break;
          got += bytesRead;
        }
        total += got;
        out.push({ name, data: data.subarray(0, got) });
      } finally {
        await file.close();
      }
    }
    return out;
  } finally {
    await folder.handle.close();
  }
}
