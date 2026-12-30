import type {
  Album,
  AlbumPhoto,
  AuthStatus,
  DownloadResult,
  DriveFile,
  DriveInvitation,
  DriveVersion,
  PublicLink,
  ShareMember,
  ShareRole,
  ShareStatus,
  TransferSummary,
  UnverifiedTransfer,
  UploadResult,
} from "../types/index.js";
import { runDrive as defaultRunDrive, runDriveRaw as defaultRunDriveRaw, type RunOptions } from "../utils/subprocess.js";
import { DriveCliError, DriveNotAuthenticatedError, DriveParseError } from "../utils/errors.js";
import { hasControlChars, validateName, validateTrashPath } from "../utils/validation.js";
import { statSync, type Stats } from "node:fs";
import { basename } from "node:path";
import { invalidatePath, invalidatePaths, resetAccountState } from "./walk.js";

// A trashed item shows up in the trash listings, so cached trash walks go stale too.
function invalidateTrashAnd(...paths: string[]): void {
  invalidatePaths([...paths, "/trash", "/photos-trash"]);
}

// Sharing, invitation and album commands change flags or listings that cached walks and audits hold. (The filesystem commands
// invalidate in their own methods.) Empty = the command only reads.
function staleAfter(args: string[]): string[] {
  const [group, command] = args;
  if (group === "sharing" && command !== "status") return [command === "set-url" ? args[2]! : args[args.length - 1]!, "/shared-by-me"];
  if (group === "invitation" && command !== "list") return ["/shared-with-me"];
  if ((group === "album" && command !== "list" && command !== "photos") || (group === "photo" && command === "upload")) return ["/albums", "/photos"];
  return [];
}

export class LinkStateChangedError extends Error {
  constructor() {
    super("The public link changed, or could not be read, since it was checked.");
    this.name = "LinkStateChangedError";
  }
}

type Runner = (args: string[], opts?: RunOptions) => Promise<unknown>;
type RawRunner = (args: string[]) => Promise<string>;

// CLI v0.8.0 split the old unified --conflict-strategy into separate
// per-target flags for filesystem upload/download, each with its own
// allowed values (files can get a new revision; folders can merge).
export type FileConflictStrategy = "create-new-revision" | "rename" | "replace" | "skip";
export type FolderConflictStrategy = "merge" | "rename" | "replace" | "skip";
export type FileDownloadConflictStrategy = "rename" | "remove" | "skip";
export type FolderDownloadConflictStrategy = "merge" | "rename" | "remove" | "skip";
// Photos upload/download kept a single --conflict-strategy flag (files only,
// no folder distinction) but with the same v0.8.0 value renames.
export type PhotoUploadConflictStrategy = "rename" | "skip";
export type PhotoDownloadConflictStrategy = "rename" | "remove" | "skip";

// The SDK verifies the author of every name (and several other fields)
// cryptographically and returns a `Result<string, Error>`-shaped object —
// {ok:true, value:"name"} on success, {ok:false, error:{...}} if the
// signature couldn't be verified — never a plain string. Confirmed live
// against the CLI's `filesystem list`, `filesystem info`, `album list`,
// `invitation list` output. A naive `String(item.name)` on this object
// produces the literal text "[object Object]".
function unwrapResult(value: unknown, fallback = ""): string {
  if (value && typeof value === "object" && "ok" in value) {
    const r = value as { ok: boolean; value?: unknown };
    if (r.ok && typeof r.value === "string") return r.value;
    return fallback;
  }
  return typeof value === "string" ? value : fallback;
}

// The CLI's own path syntax requires escaping a literal '/' inside a node
// name with a backslash (confirmed in `filesystem info --help`: "Escape /
// in node names with a backslash"). Our own validateName() rejects '/' in
// names WE create, but an item created by any other Proton Drive client
// (web, desktop, mobile) can still have a literal '/' in its name. Confirmed
// live: naively joining such a name into a path ("/parent/raw/slash") makes
// every path-based tool (info, download, move, rename, delete, ...) fail
// with "Node not found", while the correctly escaped form ("/parent/raw\/slash")
// resolves. list() must escape names before building the path it returns.
//
// Backslashes are deliberately not escaped: the CLI's splitPathSegments treats
// only "\/" as an escape, so a doubled backslash would name a different node.
function escapeNameForPath(name: string): string {
  return name.replace(/\//g, "\\/");
}

export function unescapeName(name: string): string {
  return name.replace(/\\\//g, "/");
}

// dirname/basename that respect the "\/" escape: node's posix.basename would
// split "/a/raw\/slash" into "slash", corrupting mkdir/move on such items.
export function splitRemotePath(p: string): { parent: string; name: string } {
  for (let i = p.length - 1; i >= 0; i--) {
    if (p[i] === "/" && p[i - 1] !== "\\") {
      return { parent: i === 0 ? "/" : p.slice(0, i), name: p.slice(i + 1) };
    }
  }
  return { parent: "/", name: p };
}

export function joinRemote(parent: string, escapedName: string): string {
  return `${parent === "/" ? "" : parent}/${escapedName}`;
}

const brief = (err: unknown): string => (err instanceof Error ? err.message : String(err)).slice(0, 300);

// filesystem move/copy/trash/restore/delete all accept multiple paths in one
// call and report per-item success as an array of {uid, ok, error} — NOT via
// a non-zero exit code. Confirmed live: a name collision at the destination
// makes `filesystem move`/`filesystem copy` exit 0 with
// [{ok:false, error:{name:"NodeWithSameNameExistsValidationError", ...}}].
// Every one of these wrappers previously discarded the result outright, so a
// collision was silently reported as success. Worst case was move(): it then
// went on to rename whatever OTHER item happened to already be sitting at the
// computed destination path — silently renaming an unrelated file while the
// real source never moved.
// The API's bare codes are opaque; these meanings were confirmed live
// (2026-09-28) for the action they are keyed by.
const READABLE_ERRORS: Record<string, string> = {
  "Copy|InvalidRequirementsAPIError|2000": "Proton cannot copy this item: big folders cannot be copied yet (CLI limitation)",
  "Move|InvalidRequirementsAPIError|2000": "the destination is inside the source, or the source no longer exists",
  "Restore|APICodeError|2511": "its original parent folder is still in the trash — restore the parent first",
  "Add to album|APICodeError|2500": "that photo is already in the album",
};

function mapAlbum(item: Record<string, unknown>): Album {
  const albumInfo = (item.album ?? {}) as Record<string, unknown>;
  return {
    uid: typeof item.uid === "string" ? item.uid : undefined,
    name: unwrapResult(item.name, "[unnamed]"),
    photoCount: typeof albumInfo.photoCount === "number" ? albumInfo.photoCount : undefined, // unknown is not zero
    isShared: Boolean(item.isShared ?? false),
    creationTime: typeof item.creationTime === "string" ? item.creationTime : undefined,
  };
}

// `filesystem move|copy|trash|delete|restore` answer with one {uid, ok, error} per item. Anything else (no output, a short
// array, entries without ok:true) does not say what happened to the items, so it is never success.
function assertItemsConfirmed(result: unknown, action: string, expected: number): void {
  assertItemsOk(result, action);
  if (Array.isArray(result) && result.length === expected && result.every((i) => (i as { ok?: unknown } | null)?.ok === true)) return;
  throw new DriveParseError(
    `${action}: the CLI did not confirm the outcome (expected ${expected} per-item result(s)). ` +
    "What was applied is unknown; check with drive_list before retrying.",
  );
}

function assertNoFailedCount(result: unknown, action: string): void {
  const r = result as { failed?: unknown; failedItems?: unknown } | null | undefined;
  const count = r?.failedItems ?? r?.failed;
  if (typeof count === "number" && count > 0) throw new Error(`${action} failed for ${count} item(s).`);
}

// For commands whose success shape is not pinned down: only an explicit failure is an error.
function assertItemsOk(result: unknown, action: string): void {
  if (!Array.isArray(result)) {
    if ((result as { ok?: unknown } | null)?.ok === false) assertItemsOk([result], action);
    return;
  }
  for (const item of result as Record<string, unknown>[]) {
    if (item && item.ok === false) {
      const err = (item.error ?? {}) as Record<string, unknown>;
      const name = String(err.name ?? "unknown error");
      const code = typeof err.code !== "undefined" ? ` (code ${err.code})` : "";
      const message = typeof err.message === "string" && err.message ? `: ${err.message}` : "";
      const readable = READABLE_ERRORS[`${action}|${name}|${err.code}`];
      if (readable) throw new Error(`${action} failed: ${readable} (${name}${code}${message})`);
      // Only a real collision deserves the collision hint — the same wrapper also
      // reports move-into-itself, restore-with-trashed-parent, etc.
      const hint = name === "NodeWithSameNameExistsValidationError"
        ? " — an item with that name already exists at the destination."
        : "";
      throw new Error(`${action} failed: ${name}${code}${message}${hint}`);
    }
  }
}

/** Per-item outcome of a batched CLI call that does not throw on `ok:false` (used by the undo engine, which verifies by uid anyway). */
export interface BatchItemResult { uid?: string; ok: boolean; error?: string }

function itemResults(result: unknown, action: string): BatchItemResult[] {
  if (!Array.isArray(result)) return [];
  return (result as Record<string, unknown>[]).map((item) => {
    const uid = typeof item?.uid === "string" ? item.uid : undefined;
    if (!item || item.ok !== false) return { uid, ok: true };
    const err = (item.error ?? {}) as Record<string, unknown>;
    const name = String(err.name ?? "unknown error");
    const readable = READABLE_ERRORS[`${action}|${name}|${err.code}`];
    const message = typeof err.message === "string" && err.message ? `: ${err.message}` : "";
    const hint = name === "NodeWithSameNameExistsValidationError" ? " (an item with that name already exists at the destination)" : "";
    return { uid, ok: false, error: readable ?? `${name}${message}${hint}` };
  });
}

export interface TrashTarget {
  /** The /trash/<name> or /photos-trash/<name> path the CLI is given. */
  target: string;
  uid?: string;
}

// Confirmed live: `sharing status /my-files` fails with "Error decrypting
// session keys" — roots are not shareable nodes.
export const ROOT_PATHS = new Set(["/my-files", "/photos", "/albums", "/trash", "/photos-trash", "/shared-with-me", "/shared-by-me", "/devices"]);

// Strips "<package-name>@" and "+<hash>" from a version token like
// "cli-drive@0.8.0+06e8c605", leaving "0.8.0". Falls back to the raw
// token if it doesn't match, so an unexpected future format still shows
// something rather than silently becoming "unknown".
function extractSemver(token: string | undefined): string {
  if (!token) return "unknown";
  const afterAt = token.includes("@") ? token.slice(token.indexOf("@") + 1) : token;
  const semverMatch = afterAt.match(/^(\d+\.\d+\.\d+)/);
  return semverMatch ? semverMatch[1] : token;
}

// drive_info used to return the raw node: ~40% of it is lossless noise — the
// {ok,value} verification wrappers, uid chains repeated per revision, and
// fields that duplicate others. Unwrap the wrappers and drop the noise; the raw
// node is still available with verbose=true.
const NODE_NOISE = new Set(["treeEventScopeId", "parentUid", "keyAuthor", "nameAuthor", "claimedDigests", "isImported"]);
function trimNode(v: unknown, depth = 0): unknown {
  if (Array.isArray(v)) return v.map((x) => trimNode(x, depth + 1));
  if (v && typeof v === "object") {
    const o = v as Record<string, unknown>;
    if (o.ok === true && "value" in o) return trimNode(o.value, depth + 1);
    const out: Record<string, unknown> = {};
    for (const [k, val] of Object.entries(o)) {
      if (NODE_NOISE.has(k)) continue;
      if (k === "uid" && depth > 0) continue; // nested uids (e.g. a revision's) are noise
      out[k] = trimNode(val, depth + 1);
    }
    return out;
  }
  return v;
}

// Revision metadata the CLI returns but the old shaping dropped. sha1 is what the
// uploader claimed (unverified) and is absent on most files.
function revisionMeta(item: Record<string, unknown>): { mtime?: string; uploadedAt?: string; sha1?: string } {
  const rev = item.activeRevision as Record<string, unknown> | undefined;
  if (!rev || typeof rev !== "object") return {};
  const digests = (rev.claimedDigests ?? {}) as Record<string, unknown>;
  const out: { mtime?: string; uploadedAt?: string; sha1?: string } = {};
  if (typeof rev.claimedModificationTime === "string") out.mtime = rev.claimedModificationTime;
  if (typeof rev.creationTime === "string") out.uploadedAt = rev.creationTime;
  if (typeof digests.sha1 === "string") out.sha1 = digests.sha1;
  return out;
}

function mapPhoto(item: Record<string, unknown>): AlbumPhoto {
  const photo = (item.photo ?? {}) as Record<string, unknown>;
  const captureTime = item.captureTime ?? photo.captureTime;
  const tags = item.tags ?? photo.tags;
  return {
    nodeUid: String(item.nodeUid ?? item.uid ?? ""),
    name: item.name !== undefined ? unwrapResult(item.name) || undefined : undefined,
    mediaType: typeof item.mediaType === "string" ? item.mediaType : undefined,
    creationTime: typeof item.creationTime === "string" ? item.creationTime : undefined,
    totalStorageSize: typeof item.totalStorageSize === "number" ? item.totalStorageSize : undefined,
    captureTime: typeof captureTime === "string" ? captureTime : undefined,
    tags: Array.isArray(tags) ? tags : undefined,
  };
}

/** The CLI reports counts only: a path is given just when those counts and the strategy leave no doubt about the name. */
function uploadedPaths(
  target: string,
  local: Stats | undefined,
  summary: TransferSummary,
  fileStrategy: FileConflictStrategy,
  folderStrategy: FolderConflictStrategy
): { remotePaths: string[]; remotePathsNote?: string } {
  const unknown = (why: string) => ({ remotePaths: [], remotePathsNote: `Resulting remote path not reported: ${why}. Check the destination with drive_list.` });
  if (summary.failedItems > 0) return unknown("some items failed");
  if (summary.skippedItems > 0) return unknown("some items were skipped");
  if (summary.transferredItems === 0) return unknown("nothing was transferred");
  if (!local) return unknown("the local item could not be read");
  if (fileStrategy === "rename" || folderStrategy === "rename") return unknown("with the 'rename' strategy the resulting names are not known");
  if (local.isDirectory()) {
    return { remotePaths: [target], remotePathsNote: "This is the uploaded folder; the items inside it are not listed." };
  }
  if (summary.transferredItems !== 1) return unknown("the CLI counted more than one item for a single file");
  return { remotePaths: [target] };
}

export class DriveService {
  private readonly run: Runner;
  private readonly runRaw: RawRunner;

  constructor(runner?: Runner, rawRunner?: RawRunner) {
    const run: Runner = runner ?? defaultRunDrive;
    // finally: a call that failed part way may still have changed something.
    this.run = async (...call) => {
      try {
        return await run(...call);
      } finally {
        const stale = staleAfter(call[0]);
        if (stale.length) invalidatePaths(stale);
      }
    };
    this.runRaw = rawRunner ?? defaultRunDriveRaw;
  }

  // Auth
  //
  // The CLI has no `auth status` command (it doesn't exist). We probe by
  // resolving a path every authenticated user has (/my-files) and treating
  // a DriveNotAuthenticatedError as the signal. Any other error propagates —
  // it means something unexpected happened, not that the session is invalid.
  async authStatus(): Promise<AuthStatus> {
    try {
      const info = await this.run(["filesystem", "info", "/my-files"]);
      // A blank or unreadable answer proves nothing about the session.
      if (!info || typeof info !== "object") throw new Error("The CLI gave no readable answer for /my-files, so the sign-in could not be verified.");
      return { authenticated: true };
    } catch (err) {
      if (err instanceof DriveNotAuthenticatedError) return { authenticated: false };
      throw err;
    }
  }

  async authLogout(): Promise<void> {
    // Also after a failed logout: the session may be gone anyway, and dropping caches costs only a re-read.
    try { await this.run(["auth", "logout"]); } finally { resetAccountState(); }
  }

  // `version` ignores --json entirely and always prints plain text:
  //   Proton Drive CLI cli-drive@0.8.0+06e8c605
  //   Proton Drive SDK js@0.21.0+06e8c605
  //   ...update-check line...
  // Confirmed live: the token after "CLI"/"SDK" is <package-name>@<semver>+<hash>,
  // not a bare semver — the CLI's own version.ts extracts semver the same way
  // (slice after '@', match leading \d+.\d+.\d+) before comparing versions.
  async version(): Promise<DriveVersion> {
    const text = await this.runRaw(["version"]);
    const cliMatch = text.match(/Proton Drive CLI\s+(\S+)/);
    const sdkMatch = text.match(/Proton Drive SDK\s+(\S+)/);
    return {
      cli: extractSemver(cliMatch?.[1]),
      sdk: extractSemver(sdkMatch?.[1]),
    };
  }

  // Filesystem
  //
  // The CLI's list output has no `path` field at all — only `uid`/`parentUid`.
  // We compute a usable path by joining the listed folder with each item's
  // (unwrapped) name; confirmed live that /parent/name round-trips correctly
  // through the CLI's own name-based path resolver for every other command.
  // The path is built by concatenation, not posix.join: join() collapses a
  // "." or ".." name (created by another client) into the parent folder's path.
  //
  // Exception: listing "/" returns the roots as [{path:"/my-files"}, ...] with
  // no name at all — previously every root came out as "[unnamed]".
  async list(remotePath: string, opts: { includeUid?: boolean; type?: "file" | "folder" } = {}): Promise<DriveFile[]> {
    return (await this.listEntries(remotePath, opts)).map((e) => e.file);
  }

  // list() plus each item's raw CLI node, for callers (the tree walker) that need
  // fields DriveFile drops: uid chain, revision mtime, claimed sha1, share flags.
  // An empty folder lists as [] (the real CLI does that for empty listings), so no output at all is a failed listing.
  async listEntries(remotePath: string, opts: { includeUid?: boolean; type?: "file" | "folder" } = {}): Promise<{ item: Record<string, unknown>; file: DriveFile }[]> {
    const result = await this.run(opts.type ? ["filesystem", "list", "-t", opts.type, remotePath] : ["filesystem", "list", remotePath]);
    if (result === null) throw new DriveParseError(`The CLI returned no output when listing ${remotePath}.`);
    if (!Array.isArray(result)) throw new DriveParseError(`Expected array from list, got: ${JSON.stringify(result).slice(0, 100)}`);
    // The CLI's order changes between calls and callers page by re-listing, so
    // impose a total order: name, then uid (names are not unique).
    const uidOf = (item: Record<string, unknown>) => (typeof item.uid === "string" ? item.uid : "");
    const entries = result.map((item: Record<string, unknown>) => ({ item, file: this.mapListItem(item, remotePath, opts) }));
    entries.sort((x, y) => x.file.name.localeCompare(y.file.name) || (uidOf(x.item) < uidOf(y.item) ? -1 : uidOf(x.item) > uidOf(y.item) ? 1 : 0));
    return entries;
  }

  private mapListItem(item: Record<string, unknown>, remotePath: string, opts: { includeUid?: boolean }): DriveFile {
    if (item.name === undefined && typeof item.path === "string") {
      return { name: item.path.replace(/^\//, ""), path: item.path, type: "folder" as const };
    }
    const verified = unwrapResult(item.name);
    const name = verified || "[unnamed]";
    const rev = (item.activeRevision ?? {}) as Record<string, unknown>;
    const file: DriveFile = {
      name,
      path: joinRemote(remotePath, escapeNameForPath(name)),
      type: item.type === "folder" || item.type === "album" ? "folder" : "file",
      size: typeof rev.claimedSize === "number" ? rev.claimedSize : undefined,
      storageSize: typeof item.totalStorageSize === "number" ? item.totalStorageSize : undefined,
      modifiedAt: typeof item.modificationTime === "string" ? item.modificationTime : undefined,
      mimeType: typeof item.mediaType === "string" ? item.mediaType : undefined,
      ...revisionMeta(item),
      // The path above is made up then: it must never be handed back to the CLI for a change.
      ...(verified ? {} : { nameUnavailable: true }),
    };
    if (opts.includeUid) {
      file.uid = typeof item.uid === "string" ? item.uid : undefined;
      const trashed = item.trashTime ?? item.trashedTime;
      file.trashedAt = typeof trashed === "string" ? trashed : undefined;
    }
    return file;
  }

  async upload(
    localPath: string,
    remotePath: string,
    fileConflictStrategy: FileConflictStrategy = "skip",
    folderConflictStrategy: FolderConflictStrategy = "skip",
    skipThumbnails = false
  ): Promise<UploadResult> {
    // Looked at before the upload: the local item may be gone or different afterwards.
    const local = statSync(localPath, { throwIfNoEntry: false });
    // finally: a partly completed upload that then fails also changes the tree.
    let result: unknown;
    try {
      result = await this.run([
        "filesystem",
        "upload",
        localPath,
        remotePath,
        "--file-conflict-strategy",
        fileConflictStrategy,
        "--folder-conflict-strategy",
        folderConflictStrategy,
        ...(skipThumbnails ? ["--skip-thumbnails"] : []),
      ]);
    } finally {
      invalidatePath(remotePath);
    }
    // Real shape is TransferSummary: {transferredItems, transferredBytes,
    // skippedItems, failedItems, failures}. Confirmed live — the old
    // {uploaded, skipped, failed} field names never existed, so failures
    // were silently reported as 0 regardless of what actually happened.
    const summary = this.parseTransferSummary(result);
    return {
      path: remotePath,
      uploaded: summary.transferredItems,
      skipped: summary.skippedItems,
      failed: summary.failedItems,
      ...uploadedPaths(joinRemote(remotePath, escapeNameForPath(basename(localPath))), local, summary, fileConflictStrategy, folderConflictStrategy),
    };
  }

  async download(
    remotePath: string,
    localPath: string,
    fileConflictStrategy: FileDownloadConflictStrategy = "skip",
    folderConflictStrategy: FolderDownloadConflictStrategy = "skip"
  ): Promise<DownloadResult> {
    const result = await this.run([
      "filesystem", "download", remotePath, localPath,
      "--file-conflict-strategy", fileConflictStrategy,
      "--folder-conflict-strategy", folderConflictStrategy,
    ]);
    // Same real shape as upload — TransferSummary, not {downloaded}. Previously
    // this dropped skippedItems/failedItems entirely, and the MCP dispatch
    // never checked for partial failure the way drive_upload's does — a
    // download where some files failed silently reported success.
    const summary = this.parseTransferSummary(result);
    return {
      path: remotePath,
      localPath,
      downloaded: summary.transferredItems,
      skipped: summary.skippedItems,
      failed: summary.failedItems,
    };
  }

  // The CLI has no `mkdir` — it's `create-folder <parentPath> <name>`.
  async mkdir(remotePath: string): Promise<void> {
    const { parent, name } = splitRemotePath(remotePath);
    if (!name || parent === remotePath) {
      throw new Error(`path must include a folder name to create: ${remotePath}`);
    }
    if (name.includes("\\/")) {
      throw new Error(`folder name must not contain '/': ${remotePath}`);
    }
    validateName(name);
    try { await this.run(["filesystem", "create-folder", parent, name]); } finally { invalidatePath(remotePath); }
  }

  /**
   * The folders `mkdir -p` would have to create for `remotePath`, outermost first; empty when it is already there.
   * Roots are taken as given. Throws when a level is a file.
   */
  async missingFolders(remotePath: string): Promise<string[]> {
    const chain: { path: string; parent: string; name: string }[] = [];
    for (let path = remotePath; ;) {
      const { parent, name } = splitRemotePath(path);
      if (!name || parent === path || parent === "/") break;
      chain.unshift({ path, parent, name });
      path = parent;
    }
    if (chain.length === 0) throw new Error(`path must include a folder name to create below a root: ${remotePath}`);
    let i = 0;
    for (; i < chain.length; i++) {
      const wanted = unescapeName(chain[i].name);
      const found = (await this.list(chain[i].parent)).filter((f) => !f.nameUnavailable && f.name === wanted);
      if (found.length === 0) break;
      if (!found.some((f) => f.type === "folder")) throw new Error(`${chain[i].path} is a file, not a folder. Nothing was created.`);
    }
    const missing = chain.slice(i);
    // All names are checked before the first folder is created.
    for (const { path, name } of missing) {
      if (name.includes("\\/")) throw new Error(`folder name must not contain '/': ${path}`);
      validateName(name);
    }
    return missing.map((c) => c.path);
  }

  /** Creates the folders from missingFolders in order. A failure part way names the folders already made. */
  async createFolders(paths: string[]): Promise<void> {
    for (const [i, path] of paths.entries()) {
      try {
        await this.mkdir(path);
      } catch (err) {
        if (i === 0) throw err;
        // Same error object, so its class still decides the result code; capped so the note survives truncation.
        const note = ` Creating ${path} failed. Already created: ${paths.slice(0, i).join(", ")}.`;
        if (!(err instanceof Error)) throw new Error(brief(err) + note);
        err.message = brief(err) + note;
        throw err;
      }
    }
  }

  // Returns metadata (including latest revision details) for a single file or
  // folder. Trimmed of lossless noise by default; verbose=true returns the raw
  // CLI/SDK node, whose exact shape is not guaranteed.
  async info(remotePath: string, verbose = false): Promise<unknown> {
    const raw = await this.run(["filesystem", "info", remotePath]);
    if (verbose) return raw;
    const trimmed = trimNode(raw);
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return trimmed;
    return { ...(trimmed as Record<string, unknown>), ...revisionMeta(raw as Record<string, unknown>) };
  }

  // `filesystem size` exists from CLI 0.9.0. Older CLIs print usage or "unknown command"
  // for it; that is mapped to a clear message instead of leaking the usage text.
  async size(remotePath: string): Promise<unknown> {
    try {
      return trimNode(await this.run(["filesystem", "size", remotePath]));
    } catch (err) {
      if (err instanceof DriveCliError && /unknown (sub)?command|command not found|^\s*usage:/im.test(err.message)) {
        throw new Error("drive_size needs Proton Drive CLI 0.9.0 or newer");
      }
      throw err;
    }
  }

  // Renames in place — does not move to a different folder. Returns the
  // renamed node (raw pass-through).
  async rename(remotePath: string, newName: string): Promise<unknown> {
    try {
      const result = await this.run(["filesystem", "rename", remotePath, newName]);
      assertItemsOk(result, "Rename");
      return result;
    } finally { invalidatePath(remotePath); }
  }

  // The CLI has no single "move to any full path" command — `move` only
  // accepts a target *parent folder*, and renaming is a separate `rename`
  // command. We keep the tool's external contract (a full destination path)
  // by translating into the right combination of the two real commands.
  //
  // A cross-folder move that also renames is two mutations, so it is
  // pre-checked to avoid ending up half-done:
  //  - the destination name already taken  -> fail before touching anything
  //  - the source's *own* name taken in the destination folder (the interim
  //    name after `move`) -> rename first, then move, instead
  async move(sourcePath: string, destinationPath: string): Promise<void> {
    // finally: a half-done move (moved, rename failed) also changes the tree.
    try { await this.moveImpl(sourcePath, destinationPath); } finally { invalidatePath(sourcePath); invalidatePath(destinationPath); }
  }

  private async moveImpl(sourcePath: string, destinationPath: string): Promise<void> {
    const src = splitRemotePath(sourcePath);
    const dst = splitRemotePath(destinationPath);
    // Only a *rename* to a slash-containing name is unsupported; moving an item
    // that already has one (same name) is fine.
    if (src.name !== dst.name && dst.name.includes("\\/")) {
      throw new Error(`destination name must not contain '/': ${destinationPath}`);
    }
    // The CLI would read such a name as an option; refused here so a move is never left half-done.
    if (src.name !== dst.name && dst.name.startsWith("-")) {
      throw new Error(`destination name must not start with '-': ${destinationPath}`);
    }

    if (src.parent === dst.parent) {
      if (src.name === dst.name) {
        await this.info(sourcePath); // no-op, but a missing source must still fail
        return;
      }
      await this.rename(sourcePath, dst.name);
      return;
    }

    if (src.name === dst.name) {
      await this.moveOne(sourcePath, dst.parent);
      return;
    }

    const dstItems = await this.list(dst.parent);
    const dstNames = new Set(dstItems.map((f) => f.name));
    if (dstNames.has(dst.name)) {
      // Only checked on this error path (costs a call): a missing source was
      // otherwise misreported as "Destination already exists".
      try {
        await this.info(sourcePath);
      } catch (err) {
        if (err instanceof Error && /not found/i.test(err.message)) {
          throw new Error(`Source not found: ${sourcePath}`);
        }
        throw err;
      }
      // Seen in live testing: passing the target folder itself as destinationPath is an easy mistake.
      const isFolder = dstItems.find((f) => f.name === dst.name)?.type === "folder";
      const hint = isFolder ? ` — it is a folder; to move into it, pass the full new path, e.g. ${joinRemote(destinationPath, src.name)}` : "";
      throw new Error(`Destination already exists: ${destinationPath}${hint}`);
    }

    // Two calls that address the item by path: check before the second (and after it) that the path still names the same item.
    const uid = await this.uidAt(sourcePath);
    if (!uid) throw new Error(`Source not found or listed without a uid: ${sourcePath}. Nothing was moved.`);

    if (!dstNames.has(unescapeName(src.name))) {
      await this.moveOne(sourcePath, dst.parent);
      const movedPath = joinRemote(dst.parent, src.name);
      try {
        await this.assertSameItem(movedPath, uid);
      } catch (err) {
        throw new Error(`Moved to ${dst.parent}, but the item could not be checked there (${brief(err)}), so it was not renamed to '${dst.name}'. Check ${dst.parent} with drive_list.`);
      }
      try {
        await this.rename(movedPath, dst.name);
      } catch (err) {
        throw new Error(`Moved to ${dst.parent} but renaming to '${dst.name}' failed (${brief(err)}). ${await this.whereIs(uid, [movedPath, destinationPath])}`);
      }
    } else {
      // Interim-name collision in the destination folder: rename in place first.
      await this.rename(sourcePath, dst.name);
      const renamedPath = joinRemote(src.parent, escapeNameForPath(dst.name));
      try {
        await this.assertSameItem(renamedPath, uid);
        await this.moveOne(renamedPath, dst.parent);
      } catch (err) {
        try {
          await this.assertSameItem(renamedPath, uid);
          await this.rename(renamedPath, unescapeName(src.name));
        } catch { /* best effort rollback */ }
        throw new Error(`Move to ${destinationPath} failed (${brief(err)}). ${await this.whereIs(uid, [sourcePath, renamedPath, destinationPath])}`);
      }
    }
    if ((await this.uidAt(destinationPath).catch(() => undefined)) !== uid) {
      throw new Error(`Moved, but ${destinationPath} could not be verified as the item that was at ${sourcePath}. Check both folders with drive_list.`);
    }
  }

  private async moveOne(sourcePath: string, parent: string): Promise<void> {
    assertItemsConfirmed(await this.run(["filesystem", "move", sourcePath, parent]), "Move", 1);
  }

  /** uid of the one item listed at `path`; undefined when none, or more than one, is there. */
  private async uidAt(path: string): Promise<string | undefined> {
    const found = (await this.list(splitRemotePath(path).parent, { includeUid: true })).filter((f) => f.path === path && !f.nameUnavailable);
    return found.length === 1 ? found[0].uid : undefined;
  }

  /** Where the item with `uid` is now, looked up among `paths`; claims nothing it cannot see. */
  private async whereIs(uid: string, paths: string[]): Promise<string> {
    for (const p of paths) {
      if ((await this.uidAt(p).catch(() => undefined)) === uid) return `The item is now at ${p}.`;
    }
    return `Where the item is now could not be checked: look at ${paths.join(" and ")} with drive_list.`;
  }

  private async assertSameItem(path: string, uid: string): Promise<void> {
    if ((await this.uidAt(path)) !== uid) throw new Error(`${path} is no longer there or is a different item now; it was left alone`);
  }

  // `filesystem delete` permanently deletes — but only items already inside
  // /trash or /photos-trash (checked here; the CLI rejects live paths too). No
  // --confirm flag exists on the CLI side; our own confirmed-gate lives in the MCP layer.
  async delete(remotePath?: string, uid?: string): Promise<boolean> {
    return this.deleteResolved((await this.resolveDeleteTarget(remotePath, uid)).target);
  }

  /**
   * Every check a permanent delete makes, without deleting: the one listed item it would act on. The MCP server runs this
   * before it asks the user and again after, then passes `target` to deleteResolved.
   */
  async resolveDeleteTarget(remotePath?: string, uid?: string): Promise<TrashTarget> {
    // The normalised path is what gets the duplicate check, so it is the same string the CLI receives.
    const path = remotePath === undefined ? undefined : validateTrashPath(remotePath);
    const found = await this.resolveTrashTarget(path, uid, true);
    // Only reachable by uid: a path argument with such characters was refused above.
    if (hasControlChars(found.target)) {
      // empty-trash leaves /photos-trash alone, so it is no way out for a photo.
      const other = found.target.startsWith("/photos-trash/") ? "" : ", or empty the whole trash (drive_empty_trash), which permanently deletes everything in /trash";
      throw new Error(`The trashed item with uid ${uid} has a tab, line break or other control character in its name, so it cannot be deleted on its own here. Nothing was deleted. Delete it in the Proton Drive web or desktop app${other}.`);
    }
    // The approval is bound to the uid: without one a later item of the same name could not be told apart from this one.
    if (!found.uid) {
      throw new Error(`The trash listing gives no uid for ${found.target}, so this item cannot be told apart from another one with the same name. Nothing was deleted. Delete it in the Proton Drive web or desktop app.`);
    }
    // Checked again after resolving: a uid takes its path from the listed name, which another client may have set to "..".
    return { ...found, target: validateTrashPath(found.target) };
  }

  /** `target` must come from resolveDeleteTarget. False when the CLI did not confirm the delete: it may or may not have happened. */
  async deleteResolved(target: string): Promise<boolean> {
    try {
      const result = await this.runUnpinned(["filesystem", "delete", target], "Delete");
      assertNoFailedCount(result, "Delete");
      return Array.isArray(result) && result.length === 1 && (result[0] as { ok?: unknown } | null)?.ok === true;
    } finally { invalidatePath(target); }
  }

  // For the commands whose output is not confirmed on the real CLI (permanent delete, photo transfers): an explicit failure
  // is an error; output that is missing or not JSON is returned as undefined, for the caller to report as unverified.
  private async runUnpinned(args: string[], action: string): Promise<unknown> {
    let result: unknown;
    try {
      result = await this.run(args);
    } catch (err) {
      if (err instanceof DriveParseError) return undefined;
      throw err;
    }
    assertItemsOk(result, action);
    return result;
  }

  // Sharing
  //
  // Real shape is the SDK's ShareResult: {protonInvitations, nonProtonInvitations,
  // members, urlAccess?, editorsCanShare} — confirmed live. There is no
  // isShared/email/addedAt/shareUrl field; those were all wrong names.
  // When nothing is shared, the CLI prints literal "undefined" (see
  // subprocess.ts) which now resolves to `result === null` here.
  //
  // `members` merges all three sources (accepted members + both invitation
  // kinds), each tagged accepted/pending. Confirmed live: inviting a
  // non-Proton email (e.g. a Gmail address) files it under
  // nonProtonInvitations, not members — reading only `members` made a real,
  // successfully-sent invite completely invisible from this tool.
  async shareStatus(remotePath: string): Promise<ShareStatus> {
    if (ROOT_PATHS.has(remotePath)) {
      throw new Error(`Roots cannot be shared — pass a file or folder inside it: ${remotePath}`);
    }
    const result = await this.run(["sharing", "status", remotePath]);
    const r = (result ?? {}) as Record<string, unknown>;
    const VALID_ROLES = new Set(["viewer", "editor", "admin"]);
    const toShareMember = (m: Record<string, unknown>, status: "accepted" | "pending"): ShareMember => ({
      email: String(m.inviteeEmail ?? ""),
      role: (VALID_ROLES.has(String(m.role)) ? String(m.role) : "viewer") as ShareRole,
      addedAt: typeof m.invitationTime === "string" ? m.invitationTime : undefined,
      status,
    });
    const accepted = Array.isArray(r.members) ? (r.members as Record<string, unknown>[]).map((m) => toShareMember(m, "accepted")) : [];
    const protonPending = Array.isArray(r.protonInvitations) ? (r.protonInvitations as Record<string, unknown>[]).map((m) => toShareMember(m, "pending")) : [];
    const nonProtonPending = Array.isArray(r.nonProtonInvitations) ? (r.nonProtonInvitations as Record<string, unknown>[]).map((m) => toShareMember(m, "pending")) : [];
    const members = [...accepted, ...protonPending, ...nonProtonPending];
    const urlAccess = (r.urlAccess ?? undefined) as Record<string, unknown> | undefined;
    const password = urlAccess?.customPassword;
    const expiresAt = urlAccess?.expirationTime;
    return {
      path: remotePath,
      isShared: members.length > 0 || !!urlAccess,
      members,
      shareUrl: typeof urlAccess?.url === "string" ? urlAccess.url : undefined,
      // Only a boolean — never echo the link password itself.
      sharePasswordProtected: urlAccess ? Boolean(password) : undefined,
      shareUrlExpiresAt: typeof expiresAt === "string" ? expiresAt : undefined,
      shareUrlRole: VALID_ROLES.has(String(urlAccess?.role)) ? (String(urlAccess?.role) as ShareRole) : undefined,
      editorsCanShare: typeof r.editorsCanShare === "boolean" ? r.editorsCanShare : undefined,
    };
  }

  async shareInvite(
    remotePath: string,
    email: string,
    role: ShareRole,
    message?: string
  ): Promise<void> {
    await this.run([
      "sharing", "invite",
      ...(message ? ["--message", message] : []),
      "--user", email,
      "--role", role,
      remotePath,
    ]);
  }

  // `sharing revoke` doesn't exist — it's `sharing remove --email <email>`.
  // Confirmed live: the CLI exits 0 and prints "undefined" whether or not the
  // address is a member, and matches case-sensitively — so a wrong-case address
  // was reported as revoked while the real member kept access. Verify against
  // the current members first and send the canonical address.
  async shareRevoke(remotePath: string, email: string): Promise<{ publicLink: boolean }> {
    const status = await this.shareStatus(remotePath);
    const match = status.members.find((m) => m.email.toLowerCase() === email.toLowerCase());
    if (!match) {
      throw new Error(`${email} is not a member or pending invitee of ${remotePath}`);
    }
    await this.shareRemove(remotePath, [match.email], false);
    return { publicLink: Boolean(status.shareUrl) };
  }

  // Removes every member and pending invitation. `removed` is how many there
  // were — 0 means nothing was sent to the CLI. `--everyone` does not touch the
  // public link, so `publicLink` reports whether one is still active.
  async shareRemoveAll(remotePath: string): Promise<{ removed: number; publicLink: boolean }> {
    const status = await this.shareStatus(remotePath);
    const publicLink = Boolean(status.shareUrl);
    if (status.members.length === 0) return { removed: 0, publicLink };
    await this.shareRemove(remotePath, [], true);
    return { removed: status.members.length, publicLink };
  }

  // General form of remove: specific emails, or --everyone to strip all
  // members and pending invitations (Proton and non-Proton) in one call.
  async shareRemove(remotePath: string, emails: string[], everyone: boolean): Promise<void> {
    const args = ["sharing", "remove"];
    for (const email of emails) args.push("--email", email);
    if (everyone) args.push("--everyone");
    args.push(remotePath);
    await this.run(args);
  }

  // NOTE: set-url REPLACES the link's settings. Confirmed live: re-running it
  // without a password/expiration silently turned a password-protected link
  // into an open one (same URL), and setting only a password cleared an
  // existing expiration. When that is about to happen, say so.
  // `stillAsApproved` gets the link's state read right before the change; a state it rejects, or none, stops the call.
  async shareSetUrl(
    remotePath: string,
    role: Exclude<ShareRole, "admin"> = "viewer",
    password?: string,
    expiration?: string,
    stillAsApproved?: (now: ShareStatus) => boolean
  ): Promise<PublicLink> {
    let droppedProtection = false;
    if (stillAsApproved || !password || !expiration) {
      const before = await this.shareStatus(remotePath).catch(() => undefined);
      if (stillAsApproved && !(before && stillAsApproved(before))) throw new LinkStateChangedError();
      droppedProtection = Boolean((!password && before?.sharePasswordProtected) || (!expiration && before?.shareUrlExpiresAt));
    }
    const args = ["sharing", "set-url", remotePath, "--role", role];
    if (password) args.push("--password", password);
    if (expiration) args.push("--expiration", expiration);
    const result = await this.run(args);
    const link = this.parsePublicLink(result);
    // set-url replaces the link's settings (confirmed live), so the link has a password exactly when one was passed.
    if (link.url) link.passwordProtected = Boolean(password);
    if (droppedProtection) {
      link.warning = "This link previously had a password and/or expiration; set_url replaces link settings, so whichever of them you did not pass again was removed. Pass both password and expiration to keep them.";
    }
    return link;
  }

  async shareRemoveUrl(remotePath: string): Promise<void> {
    await this.run(["sharing", "remove-url", remotePath]);
  }

  private parsePublicLink(result: unknown): PublicLink {
    const r = (result ?? {}) as Record<string, unknown>;
    if (r.ok === false) throw new Error(`The CLI reported that the public link was not set${typeof r.error === "string" ? `: ${r.error}` : "."}`);
    const urlAccess = (r.urlAccess ?? {}) as Record<string, unknown>;
    const url = r.url ?? urlAccess.url;
    const role = r.role ?? urlAccess.role;
    const expirationTime = r.expirationTime ?? urlAccess.expirationTime;
    return {
      ...(result !== null && result !== undefined ? {} : { outcomeUnverified: true as const, note: "The CLI returned no answer, so it is unverified whether the link was set. Check the sharing status before relying on it." }),
      url: typeof url === "string" ? url : undefined,
      role: (["viewer", "editor", "admin"].includes(String(role)) ? role : undefined) as ShareRole | undefined,
      expirationTime: typeof expirationTime === "string" ? expirationTime : undefined,
    };
  }

  // Trash
  //
  // Confirmed live: two trashed items with the same name both list as
  // /trash/<name>, so restore/delete by that path is ambiguous. uid (and the
  // trash time, when the CLI provides it) let the caller tell them apart.
  // Callers rely on it for uniqueness checks and before permanent deletes.
  async listTrash(): Promise<DriveFile[]> {
    return (await this.listEntries("/trash", { includeUid: true })).map((e) => e.file);
  }

  async trash(remotePath: string): Promise<void> {
    try { assertItemsConfirmed(await this.run(["filesystem", "trash", remotePath]), "Trash", 1); } finally { invalidateTrashAnd(remotePath); }
  }

  // One batched CLI call; per-item failures surface through assertItemsOk, with
  // the success count added because earlier items may already have been applied.
  async bulkMove(sources: string[], destinationFolder: string): Promise<void> {
    await this.runBatch(["filesystem", "move", ...sources, destinationFolder], "Move", sources.length);
  }

  async bulkTrash(paths: string[]): Promise<void> {
    try { await this.runBatch(["filesystem", "trash", ...paths], "Trash", paths.length); } finally { invalidateTrashAnd(...paths); }
  }

  private async runBatch(args: string[], action: string, total: number): Promise<void> {
    let result;
    try {
      result = await this.run(args);
    } catch (err) {
      // A failure of the whole call (e.g. a missing source) is rejected by the CLI before anything is applied. An interrupted
      // call is different: its message already says the outcome is unknown.
      if (err instanceof Error && !(err instanceof DriveCliError && err.interrupted)) err.message += " [the batch call failed; the CLI normally rejects a whole batch before applying anything, but list the folders before retrying]";
      throw err;
    }
    try {
      assertItemsConfirmed(result, action, total);
    } catch (err) {
      // Counted only when there is exactly one yes or no per item; anything else says nothing about how many were applied.
      const items = Array.isArray(result) && result.length === total && result.every((i) => typeof (i as { ok?: unknown } | null)?.ok === "boolean")
        ? (result as { ok: boolean }[]) : undefined;
      const tally = items ? `${items.filter((i) => i.ok).length} of ${total} items succeeded` : "how many items were applied is unknown";
      throw new Error(`${(err as Error).message} [${tally}; verify with drive_list]`);
    }
  }

  // One batched `filesystem restore` for already-resolved /trash/<name> paths: returns the per-item results
  // instead of throwing on the first ok:false (the caller verifies by uid). No uid resolution happens here.
  async restoreMany(trashPaths: string[]): Promise<BatchItemResult[]> {
    try { return itemResults(await this.run(["filesystem", "restore", ...trashPaths]), "Restore"); } finally { invalidatePath("/"); }
  }

  // Like bulkMove but returns the per-item results instead of throwing on ok:false.
  async moveMany(sources: string[], destinationFolder: string): Promise<BatchItemResult[]> {
    try {
      return itemResults(await this.run(["filesystem", "move", ...sources, destinationFolder]), "Move");
    } finally { invalidatePaths([...sources, destinationFolder]); }
  }

  async restore(remotePath?: string, uid?: string): Promise<void> {
    await this.restoreResolved((await this.resolveTrashTarget(remotePath, uid)).target);
  }

  /**
   * The one listed item a restore would act on, without restoring. The MCP server runs this before it asks the user and again
   * after, then passes `target` to restoreResolved. Outside the trash, or without a uid, there is nothing to bind an approval to.
   */
  async resolveRestoreTarget(remotePath?: string, uid?: string): Promise<TrashTarget> {
    const path = remotePath === undefined ? undefined : validateTrashPath(remotePath, "restore");
    const found = await this.resolveTrashTarget(path, uid);
    if (!found.uid) {
      throw new Error(`The trash listing gives no uid for ${found.target}, so this item cannot be told apart from another one with the same name. Nothing was restored. Restore it in the Proton Drive web or desktop app.`);
    }
    // A uid takes its path from the listed name, which another client may have set to "..". A name with control characters
    // cannot pass the path check but can be restored by uid.
    if (!hasControlChars(found.target)) validateTrashPath(found.target, "restore");
    return found;
  }

  /** `target` must come from resolveTrashTarget. */
  async restoreResolved(target: string): Promise<void> {
    // finally + "/": the original location is unknown, so drop every cached walk (trash included)
    try { assertItemsConfirmed(await this.run(["filesystem", "restore", target]), "Restore", 1); } finally { invalidatePath("/"); }
  }

  // Confirmed live against CLI v0.8.0: restore/delete accept only /trash
  // paths, and the CLI resolves /trash/<x> by decrypted NAME, taking the
  // first match — "/trash/<uid>", a bare uid and "/my-files/<uid>" are all
  // rejected, and renaming a trashed node fails. So a specific item among
  // same-named duplicates cannot be addressed at all; the only safe move is
  // to refuse. The uid pins the exact item the caller saw in drive_list_trash
  // and is translated to its /trash/<name> path once that name is unique.
  // /photos-trash gets the same duplicate check: it holds the user's trashed
  // photos, where a same-named pair is easy to end up with.
  // The lookup and the CLI call are two steps, so an item trashed under the
  // same name in between is not detected.
  // A listing that does not show the item, empty ones included, proves nothing about uniqueness: refused for restore and delete.
  // `mustBeListed` (permanent delete) also looks a bare uid up in /photos-trash.
  async resolveTrashTarget(remotePath?: string, uid?: string, mustBeListed = false): Promise<TrashTarget> {
    if (!remotePath && !uid) throw new Error("Provide path or uid (from drive_list_trash).");
    // Any path under a trash root is looked up, whatever its name holds (a trailing "\" included).
    const root = remotePath?.match(/^\/(trash|photos-trash)\//)?.[1];
    if (!uid && !root) return { target: remotePath as string };
    let listed = root ?? "trash";
    let trashed = await this.list(`/${listed}`, { includeUid: true });
    if (mustBeListed && uid && !root && !trashed.some((f) => f.uid === uid)) {
      listed = "photos-trash";
      trashed = await this.list(`/${listed}`, { includeUid: true });
    }
    let target = remotePath as string;
    if (uid) {
      const item = trashed.find((f) => f.uid === uid);
      if (!item) throw new Error(`No item with uid ${uid} in trash. Call drive_list_trash for current uids.`);
      if (remotePath !== undefined && remotePath !== item.path) {
        throw new Error(`path ${remotePath} does not match uid ${uid} (which is ${item.path} in trash).`);
      }
      target = item.path;
    }
    const matches = trashed.filter((f) => f.path === target);
    if (matches.length > 1) {
      const list = matches.map((f) => `uid ${f.uid ?? "?"} (trashed ${f.trashedAt ?? "unknown"})`).join("; ");
      throw new Error(
        `${matches.length} trashed items share the path ${target}: ${list}. ` +
        "The proton-drive CLI can only address trashed items by name, so it would act on an arbitrary one — refusing. " +
        "Restore or delete the intended item in the Proton Drive web or desktop app instead.",
      );
    }
    if (matches.length === 0) {
      throw new Error(`The listing of /${listed} does not show ${target}, so it cannot be checked that exactly one item would be ${mustBeListed ? "deleted. Nothing was deleted" : "restored. Nothing was restored"}. List the trash again and pass the path or uid as it is shown there.`);
    }
    if (matches[0].nameUnavailable) {
      throw new Error(`The name of the trashed item with uid ${matches[0].uid ?? "?"} could not be verified, so the CLI cannot address it. Nothing was changed. Use the Proton Drive web or desktop app.`);
    }
    return { target, uid: matches[0].uid };
  }

  async emptyTrash(): Promise<void> {
    try { await this.run(["filesystem", "empty-trash"]); } finally { invalidatePath("/trash"); invalidatePath("/photos-trash"); }
  }

  // The destination is the target PARENT folder (unlike move). `newName` maps to
  // the CLI's `--name`, which is the only way to copy under a new name or
  // duplicate an item inside its own folder.
  async copy(remoteSrc: string, remoteDst: string, newName?: string): Promise<void> {
    const args = ["filesystem", "copy", ...(newName ? ["--name", newName] : []), remoteSrc, remoteDst];
    try { assertItemsConfirmed(await this.run(args), "Copy", 1); } finally { invalidatePath(remoteDst); }
  }

  async listInvitations(): Promise<DriveInvitation[]> {
    const result = await this.run(["invitation", "list"]);
    if (result === null) return [];
    if (!Array.isArray(result)) throw new DriveParseError(`Expected array from invitation list, got: ${JSON.stringify(result).slice(0, 100)}`);
    return result.map((item: Record<string, unknown>) => {
      const node = (item.node ?? {}) as Record<string, unknown>;
      // addedByEmail is also a verified Result<string,...>, same as name —
      // confirmed via the SDK's Member type (client/js/src/interface/sharing.ts).
      return {
        uid: String(item.uid ?? ""),
        role: (["viewer", "editor", "admin"].includes(String(item.role)) ? String(item.role) : "viewer") as ShareRole,
        invitedByEmail: unwrapResult(item.addedByEmail),
        invitedAt: typeof item.invitationTime === "string" ? item.invitationTime : undefined,
        nodeName: unwrapResult(node.name, "[unnamed]"),
        nodeType: node.type === "folder" ? "folder" : "file",
      };
    });
  }

  async invitationAccept(uid: string): Promise<void> {
    assertItemsOk(await this.run(["invitation", "accept", uid]), "Accept invitation");
  }

  async invitationReject(uid: string): Promise<void> {
    assertItemsOk(await this.run(["invitation", "reject", uid]), "Reject invitation");
  }

  async shareLeave(remotePath: string): Promise<void> {
    assertItemsOk(await this.run(["sharing", "leave", remotePath]), "Leave");
  }

  // Photos / Albums
  //
  // Albums are NodeEntity too — name needs the same {ok,value} unwrap as
  // filesystem list(), and photoCount lives under a nested `album` object
  // (`item.album.photoCount`), not top-level. Both confirmed live.
  async listAlbums(): Promise<Album[]> {
    const result = await this.run(["album", "list"]);
    if (result === null) return [];
    if (!Array.isArray(result)) throw new DriveParseError(`Expected array from album list, got: ${JSON.stringify(result).slice(0, 100)}`);
    return result.map(mapAlbum);
  }

  async createAlbum(name: string): Promise<void> {
    const existing = await this.listAlbumsStrict();
    if (existing.some((a) => a.name === name)) {
      throw new Error(`An album named '${name}' already exists`);
    }
    await this.run(["album", "create", name]);
  }

  // For the checks before a change: a blank answer is not "no albums", it says nothing.
  private async listAlbumsStrict(): Promise<Album[]> {
    const result = await this.run(["album", "list"]);
    if (!Array.isArray(result)) throw new DriveParseError("The album list could not be read, so the album could not be checked. Nothing was changed.");
    return result.map(mapAlbum);
  }

  /** The one album behind /albums/<name>. */
  private async findAlbum(albumPath: string): Promise<Album> {
    const { parent, name: escaped } = splitRemotePath(albumPath);
    if (parent !== "/albums" || !escaped) throw new Error(`${albumPath} is not an album path: use /albums/<name> (write a "/" in the name as "\\/").`);
    const name = unescapeName(escaped);
    const matches = (await this.listAlbumsStrict()).filter((a) => a.name === name);
    if (matches.length > 1) {
      throw new Error(`Ambiguous album path ${albumPath}: ${matches.length} albums are named '${name}'. Rename or delete one of them in the Proton Photos app first.`);
    }
    if (matches.length === 0) throw new Error(`Could not find album ${albumPath} in the album list. Check the name with photos_list_albums.`);
    return matches[0];
  }

  async updateAlbum(albumPath: string, name?: string, coverPhotoUid?: string): Promise<void> {
    await this.findAlbum(albumPath);
    const args = ["album", "update", albumPath];
    if (name) args.push("--name", name);
    if (coverPhotoUid) args.push("--cover-photo-uid", coverPhotoUid);
    await this.run(args);
  }

  async deleteAlbum(albumPath: string, force: boolean, save: boolean): Promise<void> {
    const album = await this.findAlbum(albumPath);
    // CLI 0.8.0 deletes a non-empty album even without --force (confirmed live).
    if (!force) {
      let count = album.photoCount;
      if (count === undefined) {
        const photos = await this.run(["album", "photos", albumPath]);
        if (!Array.isArray(photos)) throw new Error(`Cannot check that album ${albumPath} is empty: neither the album list nor its photo list says. Pass force to delete it anyway (the photos stay in your timeline).`);
        count = photos.length;
      }
      if (count > 0) {
        throw new Error(`Album ${albumPath} still contains ${count} photo(s). Pass force to delete it anyway (the photos stay in your timeline).`);
      }
    }
    const args = ["album", "delete", albumPath];
    if (force) args.push("--force");
    if (save) args.push("--save");
    await this.run(args);
  }

  async listAlbumPhotos(albumPath: string, loadDetails = false): Promise<AlbumPhoto[]> {
    await this.findAlbum(albumPath);
    const args = ["album", "photos", albumPath];
    if (loadDetails) args.push("--load-details");
    const result = await this.run(args);
    if (result === null) return [];
    if (!Array.isArray(result)) throw new DriveParseError(`Expected array from album photos, got: ${JSON.stringify(result).slice(0, 100)}`);
    return result.map((item: Record<string, unknown>) => mapPhoto(item));
  }

  async addPhotoToAlbum(albumPath: string, photoPath: string): Promise<void> {
    await this.findAlbum(albumPath);
    assertItemsOk(await this.run(["album", "add-photo", albumPath, photoPath]), "Add to album");
  }

  async removePhotoFromAlbum(albumPath: string, photoPath: string): Promise<void> {
    await this.findAlbum(albumPath);
    assertItemsOk(await this.run(["album", "remove-photo", albumPath, photoPath]), "Remove from album");
  }

  // Photos timeline / library-level transfers (distinct from album-scoped
  // filesystem-style paths above — these hit the `photo` CLI group).
  async photoTimeline(loadDetails: boolean): Promise<AlbumPhoto[]> {
    const args = ["photo", "timeline"];
    if (loadDetails) args.push("--load-details");
    const result = await this.run(args);
    if (result === null) return [];
    if (!Array.isArray(result)) throw new DriveParseError(`Expected array from photo timeline, got: ${JSON.stringify(result).slice(0, 100)}`);
    // Without --load-details the CLI returns {nodeUid, captureTime, tags}.
    // With --load-details it returns full node objects ({uid, name, mediaType,
    // creationTime, totalStorageSize, photo: {captureTime, tags}, ...}) —
    // confirmed live.
    return result.map((item: Record<string, unknown>) => mapPhoto(item));
  }

  async photoDownload(
    remotePaths: string[],
    localFolder: string,
    conflictStrategy: PhotoDownloadConflictStrategy = "skip"
  ): Promise<TransferSummary | UnverifiedTransfer> {
    // CLI 0.8.0 treats everything after /albums/ as the album name
    // ("Album not found: <album>/<photo>"), so album paths never work.
    const albumPath = remotePaths.find((p) => p.startsWith("/albums/"));
    if (albumPath) {
      throw new Error(`Cannot download ${albumPath}: album paths are not supported by photo download. Use the photo's /photos/<name> path instead.`);
    }
    const result = await this.runUnpinned([
      "photo", "download", ...remotePaths, localFolder,
      "--conflict-strategy", conflictStrategy,
    ], "Download");
    return this.photoSummary(result, "Download");
  }

  async photoUpload(
    localPaths: string[],
    conflictStrategy: PhotoUploadConflictStrategy = "skip"
  ): Promise<TransferSummary | UnverifiedTransfer> {
    const result = await this.runUnpinned([
      "photo", "upload", ...localPaths,
      "--conflict-strategy", conflictStrategy,
    ], "Upload");
    return this.photoSummary(result, "Upload");
  }

  private photoSummary(result: unknown, action: "Upload" | "Download"): TransferSummary | UnverifiedTransfer {
    try {
      return this.parseTransferSummary(result);
    } catch {
      assertNoFailedCount(result, action);
      return { outcomeUnverified: true, note: `The CLI returned no recognised transfer summary, so it is unverified whether anything was transferred. Check the destination before relying on it or retrying the ${action.toLowerCase()}.` };
    }
  }

  private parseTransferSummary(result: unknown): TransferSummary {
    const r = (result ?? {}) as Record<string, unknown>;
    const { transferredItems, transferredBytes, skippedItems, failedItems } = r;
    if (typeof transferredItems !== "number" || typeof skippedItems !== "number" || typeof failedItems !== "number") {
      throw new DriveParseError("The CLI returned no valid transfer summary, so the outcome is unknown. Check the destination before retrying.");
    }
    return { transferredItems, transferredBytes: typeof transferredBytes === "number" ? transferredBytes : 0, skippedItems, failedItems };
  }
}
