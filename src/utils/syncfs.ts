import { open, mkdir, realpath, lstat, stat, copyFile, access, link, rename, unlink, readdir } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { constants as fsc } from "node:fs";
import { join, resolve, dirname, basename, relative, isAbsolute, sep } from "node:path";
import { assertSyncPathAllowed, assertWriteTargetAllowed, foldName } from "./localguard.js";

const READ_LIMIT = 1 * 1024 * 1024; // 1 MB — prevent context overflow
const WRITE_LIMIT = 5 * 1024 * 1024; // 5 MB — cap content written via MCP
const NOFOLLOW = fsc.O_NOFOLLOW ?? 0; // 0 on platforms without it (Windows)

export function getSyncRoot(): string | null {
  return process.env["PROTON_DRIVE_SYNC_PATH"] ?? null;
}

function isInside(root: string, target: string): boolean {
  const rel = relative(root, target);
  if (rel === "") return true;
  if (isAbsolute(rel)) return false;
  return rel !== ".." && !rel.startsWith(".." + sep);
}

// Drive roots other than /my-files are not part of the desktop sync folder.
const UNSYNCED_ROOTS = ["photos", "albums", "trash", "photos-trash", "shared-with-me", "shared-by-me", "devices"];

/**
 * Map a remote Drive path to an absolute local path inside syncRoot. Lexical only; rejects traversal.
 * The sync folder's top level is Drive's /my-files, so `/my-files/<rest>` maps to `<syncRoot>/<rest>`.
 * Paths not under a known Drive root are (legacy) relative to the sync root.
 */
export function resolveSyncPath(syncRoot: string, remotePath: string): string {
  const trimmed = remotePath.replace(/^\//, "");
  const first = trimmed.split("/", 1)[0];
  if (UNSYNCED_ROOTS.includes(first)) {
    throw new Error(`only /my-files is synced to the local folder; /${first} is not: ${remotePath}`);
  }
  const rel = first === "my-files" ? trimmed.slice("my-files".length).replace(/^\//, "") : trimmed;
  const resolved = resolve(join(syncRoot, rel));
  const root = resolve(syncRoot);
  if (!isInside(root, resolved)) {
    throw new Error(`path resolves outside sync root: ${remotePath}`);
  }
  return resolved;
}

/**
 * realpath of the deepest existing ancestor of p, with the not-yet-existing
 * remainder appended. A dangling symlink is refused (its target is unknowable).
 */
async function realResolve(p: string, remotePath: string): Promise<string> {
  const rest: string[] = [];
  let cur = p;
  for (;;) {
    try {
      const real = await realpath(cur);
      return rest.length ? join(real, ...rest.reverse()) : real;
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") throw e;
      let isLink = false;
      try {
        isLink = (await lstat(cur)).isSymbolicLink();
      } catch {
        /* does not exist at all */
      }
      if (isLink) throw new Error(`path resolves outside sync root: ${remotePath}`);
      const parent = dirname(cur);
      if (parent === cur) throw e;
      rest.push(basename(cur));
      cur = parent;
    }
  }
}

async function realRootOf(syncRoot: string, remotePath: string): Promise<string> {
  return realResolve(resolve(syncRoot), remotePath);
}

function assertInside(realRoot: string, real: string, remotePath: string): void {
  if (!isInside(realRoot, real)) {
    throw new Error(`path resolves outside sync root: ${remotePath}`);
  }
}

/** Lexical + realpath containment. Returns { realRoot, real } for the target. */
async function containedReal(
  syncRoot: string,
  remotePath: string
): Promise<{ realRoot: string; real: string }> {
  const full = resolveSyncPath(syncRoot, remotePath);
  const realRoot = await realRootOf(syncRoot, remotePath);
  const real = await realResolve(full, remotePath);
  assertInside(realRoot, real, remotePath);
  return { realRoot, real };
}

export async function syncFileExists(syncRoot: string, remotePath: string): Promise<boolean> {
  const { real } = await containedReal(syncRoot, remotePath);
  try {
    await stat(real);
    return true;
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return false;
    throw e;
  }
}

/**
 * Copies the regular file at `fromRemotePath` to `toRemotePath` (both inside the sync folder, parent folders created).
 * Never replaces an existing destination (the copy fails instead).
 */
export async function copySyncFile(syncRoot: string, fromRemotePath: string, toRemotePath: string): Promise<void> {
  const { real: src } = await containedReal(syncRoot, fromRemotePath);
  assertSyncPathAllowed(syncRoot, src);
  if (!(await stat(src)).isFile()) throw new Error(`${fromRemotePath} is not a regular file.`);
  const { realRoot, real: dst } = await containedReal(syncRoot, toRemotePath);
  assertSyncPathAllowed(syncRoot, dst);
  await mkdir(dirname(dst), { recursive: true });
  const dstDir = await realpath(dirname(dst));
  assertInside(realRoot, dstDir, toRemotePath);
  await copyFile(src, join(dstDir, basename(dst)), fsc.COPYFILE_EXCL);
}

export async function readSyncFile(syncRoot: string, remotePath: string): Promise<string> {
  const { real } = await containedReal(syncRoot, remotePath);
  assertSyncPathAllowed(syncRoot, real);
  // `real` has no symlinks; O_NOFOLLOW closes the swap-after-check window on the last component.
  const fh = await open(real, fsc.O_RDONLY | NOFOLLOW);
  try {
    const st = await fh.stat();
    if (!st.isFile()) {
      throw new Error(`${remotePath} is not a regular file.`);
    }
    if (st.size > READ_LIMIT) {
      throw new Error(
        `file is ${st.size} bytes — too large to read into context (limit 1 MB). Use drive_download instead.`
      );
    }
    // Bounded read: never load more than limit+1 even if the file grows after fstat.
    const buf = Buffer.alloc(READ_LIMIT + 1);
    let total = 0;
    while (total < buf.length) {
      const { bytesRead } = await fh.read(buf, total, buf.length - total, total);
      if (bytesRead === 0) break;
      total += bytesRead;
    }
    if (total > READ_LIMIT) {
      throw new Error(
        `file is over ${READ_LIMIT} bytes — too large to read into context (limit 1 MB). Use drive_download instead.`
      );
    }
    const data = buf.subarray(0, total);
    // Reject binary files (contain null bytes)
    if (data.includes(0)) {
      throw new Error(`${remotePath} appears to be a binary file. Use drive_download instead.`);
    }
    try {
      return new TextDecoder("utf-8", { fatal: true }).decode(data);
    } catch {
      throw new Error(`${remotePath} is not valid UTF-8 text. Use drive_download instead.`);
    }
  } finally {
    await fh.close();
  }
}

/** writeSyncFile with `exclusive` found the file already there; nothing was written. */
export class SyncFileExistsError extends Error {
  constructor(remotePath: string) {
    super(`${remotePath} already exists`);
    this.name = "SyncFileExistsError";
  }
}

/** `exclusive`: create only; throws SyncFileExistsError instead of overwriting a file that appeared meanwhile. */
export async function writeSyncFile(
  syncRoot: string,
  remotePath: string,
  content: string,
  opts: { exclusive?: boolean } = {}
): Promise<void> {
  const bytes = Buffer.byteLength(content, "utf8");
  if (bytes > WRITE_LIMIT) {
    throw new Error(
      `content is ${bytes} bytes — too large to write (limit 5 MB). Use drive_upload instead.`
    );
  }
  const full = resolveSyncPath(syncRoot, remotePath);
  // .versions holds the pre-overwrite snapshots; a write tool must not be able to rewrite them.
  if (relative(resolve(syncRoot), full).split(sep).map(foldName).includes(".versions")) {
    throw new Error(`refusing to write inside a .versions snapshot folder: ${remotePath}`);
  }
  assertWriteTargetAllowed(full); // before anything is created: not the audit log, the approvals folder or the undo journal folder
  assertSyncPathAllowed(syncRoot, full);
  const realRoot = await realRootOf(syncRoot, remotePath);
  const name = basename(full);
  const parent = dirname(full);

  // Check before creating anything so mkdir cannot create directories outside the root.
  assertInside(realRoot, await realResolve(parent, remotePath), remotePath);
  await mkdir(parent, { recursive: true });
  const realParent = await realpath(parent);
  assertInside(realRoot, realParent, remotePath);

  const target = join(realParent, name);
  assertWriteTargetAllowed(target); // the same check on the resolved location (a symlinked folder)
  assertSyncPathAllowed(syncRoot, target);
  try {
    if ((await lstat(target)).isSymbolicLink()) {
      throw new Error(`refusing to write through a symlink: ${remotePath}`);
    }
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }

  await serialized(target, () => replaceAtomically(target, remotePath, content, opts.exclusive === true));
}

const pending = new Map<string, Promise<unknown>>();

/** Writes to one target run one after another. */
async function serialized(key: string, fn: () => Promise<void>): Promise<void> {
  const run = (pending.get(key) ?? Promise.resolve()).then(fn, fn);
  pending.set(key, run);
  try { await run; } finally { if (pending.get(key) === run) pending.delete(key); }
}

async function writeNew(path: string, content: string, mode: number | undefined): Promise<void> {
  const fh = await open(path, fsc.O_WRONLY | fsc.O_CREAT | fsc.O_EXCL | NOFOLLOW, mode ?? 0o644);
  try {
    if (mode !== undefined) await fh.chmod(mode); // the umask does not apply to a mode that is being preserved
    await fh.writeFile(content, "utf8");
    await fh.sync();
  } finally {
    await fh.close();
  }
}

const run = promisify(execFile);
const STAGE = /^\.pdmcp-tmp-[0-9a-f]{16}$/;
const STAGE_STALE_MS = 3600_000;

/** Best effort: stage files a killed process left beside earlier targets. Only old, own, regular files with our exact name. */
async function removeStaleStages(dir: string): Promise<void> {
  for (const n of await readdir(dir).catch(() => [])) {
    if (!STAGE.test(n)) continue;
    const p = join(dir, n);
    const st = await lstat(p).catch(() => undefined);
    const uid = process.getuid?.();
    if (st?.isFile() && (uid === undefined || st.uid === uid) && Date.now() - st.mtimeMs >= STAGE_STALE_MS) await unlink(p).catch(() => undefined);
  }
}

/**
 * macOS: the stage file starts as `cp -p` of the old one, which carries the extended attributes (Finder tags) that Node
 * cannot copy, and then gets the new content. Returns false (nothing left behind) when that is not possible.
 */
async function writeOverCopy(target: string, tmp: string, content: string): Promise<boolean> {
  if (process.platform !== "darwin") return false;
  try {
    await run("/bin/cp", ["-p", target, tmp]);
    const fh = await open(tmp, fsc.O_WRONLY | fsc.O_TRUNC | NOFOLLOW);
    try {
      await fh.writeFile(content, "utf8");
      await fh.sync();
    } finally {
      await fh.close();
    }
    return true;
  } catch {
    await removeStage(tmp);
    return false;
  }
}

async function removeStage(tmp: string): Promise<void> {
  try {
    await unlink(tmp);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EPERM" || process.platform !== "darwin") return;
    await run("/usr/bin/chflags", ["nouchg", tmp]).then(() => unlink(tmp)).catch(() => undefined); // cp -p copied a Finder lock
  }
}

/** The content goes to a sibling temp file first: a full disk or a killed process leaves the old file whole. */
async function replaceAtomically(target: string, remotePath: string, content: string, exclusive: boolean): Promise<void> {
  await removeStaleStages(dirname(target));
  let mode: number | undefined;
  let existing = false;
  try {
    const st = await lstat(target);
    if (exclusive) throw new SyncFileExistsError(remotePath);
    if (!st.isFile()) throw new Error(`${remotePath} is not a regular file.`);
    await access(target, fsc.W_OK); // a rename would otherwise replace a read-only file
    mode = st.mode & 0o777;
    existing = true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
  const tmp = join(dirname(target), `.pdmcp-tmp-${randomBytes(8).toString("hex")}`);
  try {
    if (!existing || !(await writeOverCopy(target, tmp, content))) await writeNew(tmp, content, mode);
    if (!exclusive) {
      await rename(tmp, target);
      return;
    }
    try {
      await link(tmp, target); // fails on an existing target, which rename would replace
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "EEXIST") throw e;
      await writeNew(target, content, undefined); // no hard links on this file system: still create-only
    }
  } catch (e) {
    if (exclusive && (e as NodeJS.ErrnoException).code === "EEXIST") throw new SyncFileExistsError(remotePath);
    throw e;
  } finally {
    await removeStage(tmp); // already gone after a successful rename
  }
}
