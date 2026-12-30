import { realpathSync, lstatSync, readlinkSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { resolve, dirname, basename, join, relative, isAbsolute, sep, delimiter } from "node:path";

import { resolveApprovalDir } from "./approvalStore.js";
import { resolveUndoDir } from "./undoJournal.js";
import { indexDir } from "../services/walkIndex.js";
import { isLiveTempDir } from "./tempDirs.js";

const HOME_DENY = [
  ".ssh",
  ".aws",
  ".gnupg",
  ".kube",
  ".docker",
  ".npmrc",
  ".netrc",
  // git config can name commands git will run (hooks path, pager, fsmonitor).
  ".gitconfig",
  ".config/git",
  ".pgpass",
  ".config/gcloud",
  ".claude",
  ".claude.json",
  "Library/Keychains",
  "Library/Application Support/Claude",
  // Autostart locations and shell start-up files: a file written here runs later with the user's rights.
  "Library/LaunchAgents",
  "Library/LaunchDaemons",
  ".zshrc",
  ".zshenv",
  ".zprofile",
  ".zlogin",
  ".bashrc",
  ".bash_profile",
  ".bash_login",
  ".profile",
  ".zlogout",
  ".bash_logout",
];
const ABS_DENY = ["/etc", "/private/etc", "/var/root", "/Library/LaunchAgents", "/Library/LaunchDaemons"];
const MAX_TREE_ENTRIES = 200_000;
const NAME_DENY = [
  /^\.env(\..*)?$/, /^id_rsa/, /^id_ed25519/, /^id_ecdsa/, /^id_dsa/, /\.pem$/, /\.p12$/, /\.pfx$/, /\.keychain/,
  /^\.netrc$/, /^\.npmrc$/, /^\.pgpass$/, /^\.git-credentials$/,
  // gcloud credential files and folder, so a copied gcloud config is caught under any folder name
  /^credentials\.db$/, /^access_tokens\.db$/, /^application_default_credentials\.json$/, /^legacy_credentials$/,
];
// Folders that hold nothing but credentials wherever they sit: a copied ~/.ssh inside an upload folder is a credential tree.
const SECRET_DIR_NAMES = new Set([".ssh", ".aws", ".gnupg"]);
// Ordinary folders of tools that also keep one credential file in them: refuse that file (or folder), not the whole folder.
const SECRET_UNDER = new Map<string, string[]>([[".docker", ["config.json"]], [".kube", ["config"]], [".config", ["gcloud"]]]);

// macOS and Windows file systems are case-insensitive by default: ~/.SSH is ~/.ssh there, so the comparison must be too.
const caseless = (): boolean => process.platform === "darwin" || process.platform === "win32";
/** A name as a filesystem may match it: compatibility forms (NFKC) and full case folding. Never turns it into "..", "." or two names. */
export const foldName = (name: string): string => {
  const f = name.normalize("NFKC").toUpperCase().toLowerCase();
  return f === "." || f === ".." || /[\\/]/.test(f) ? name.toLowerCase() : f;
};
const fold = (p: string): string => (caseless() ? p.split(sep).map(foldName).join(sep) : p);

/**
 * "~" and "~/..." mean the home folder ("~user" is left alone). Must run before the guard checks so they see the real
 * location. Plain concatenation: the rest of the path is treated exactly like a typed absolute path.
 */
export function expandHome(path: string): string {
  if (path !== "~" && !path.startsWith("~/")) return path;
  const home = homedir();
  return isAbsolute(home) ? home + path.slice(1) : path;
}

/** Plain case folding where the file system ignores case. The only comparison that may be used to PERMIT something. */
const caseOnly = (p: string): string => (caseless() ? p.toLowerCase() : p);

function isInside(root: string, target: string, norm = caseOnly): boolean {
  const rel = relative(norm(root), norm(target));
  if (rel === "") return true;
  if (isAbsolute(rel)) return false;
  return rel !== ".." && !rel.startsWith(".." + sep);
}

/** For refusals only: also matches lookalike spellings (see foldName). */
const deniedInside = (root: string, target: string): boolean => isInside(root, target, fold);

/** realpath of the deepest existing ancestor + remaining segments; follows dangling symlinks manually. */
function realResolve(p: string, depth = 0): string {
  const rest: string[] = [];
  let cur = resolve(p);
  for (;;) {
    try {
      // .native returns the on-disk spelling of existing components, not the spelling the caller typed.
      const real = realpathSync.native(cur);
      return rest.length ? join(real, ...rest.reverse()) : real;
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      // EACCES: an unreadable ancestor (e.g. /var/root) can't be resolved; keep walking up so the denylist still matches by path.
      if (code !== "ENOENT" && code !== "ENOTDIR" && code !== "EACCES") throw e;
      let linkTarget: string | null = null;
      try {
        if (lstatSync(cur).isSymbolicLink()) linkTarget = readlinkSync(cur);
      } catch {
        /* not present */
      }
      if (linkTarget !== null) {
        if (depth > 16) throw new Error(`too many symlink levels: ${p}`);
        const next = resolve(dirname(cur), linkTarget);
        const base = realResolve(next, depth + 1);
        return rest.length ? join(base, ...rest.reverse()) : base;
      }
      const parent = dirname(cur);
      if (parent === cur) return rest.length ? join(cur, ...rest.reverse()) : cur;
      rest.push(basename(cur));
      cur = parent;
    }
  }
}

/** Protected absolute locations, or null when the denylist is off (allowlist set or PROTON_DRIVE_ALLOW_SENSITIVE_PATHS=1). */
function deniedPaths(): Set<string> | null {
  if (rootsEnv().length > 0 || process.env["PROTON_DRIVE_ALLOW_SENSITIVE_PATHS"] === "1") return null;
  return protectedPaths();
}

function protectedPaths(): Set<string> {
  const home = homedir();
  const denied = new Set<string>();
  for (const rel of HOME_DENY) {
    denied.add(resolve(home, rel));
    denied.add(realResolve(join(home, rel)));
  }
  for (const a of ABS_DENY) {
    denied.add(a);
    denied.add(realResolve(a));
  }
  return denied;
}

function rootsEnv(): string[] {
  const env = process.env["PROTON_DRIVE_LOCAL_ROOT"];
  return env ? env.split(delimiter).filter((r) => r.trim() !== "") : [];
}

const nameDenied = (name: string): boolean => NAME_DENY.some((re) => re.test(foldName(name)));

/** A folder that is itself a credential folder, such as a copied .ssh or .config/gcloud. */
const isSecretDir = (path: string): boolean => {
  const name = fold(basename(path));
  return SECRET_DIR_NAMES.has(name) || SECRET_UNDER.get(fold(basename(dirname(path))))?.includes(name) === true;
};

/** True when any segment of the path is a secret file name or a credential folder. */
const hasSecretSegment = (path: string): boolean => {
  for (let cur = path; dirname(cur) !== cur; cur = dirname(cur)) if (nameDenied(basename(cur)) || isSecretDir(cur)) return true;
  return false;
};

/**
 * The deny lists for a file inside the sync folder (drive_write_file and local reads). PROTON_DRIVE_LOCAL_ROOT does not
 * govern the sync folder, so it does not switch this off; PROTON_DRIVE_ALLOW_SENSITIVE_PATHS=1 does.
 */
export function assertSyncPathAllowed(syncRoot: string, absPath: string): void {
  if (process.env["PROTON_DRIVE_ALLOW_SENSITIVE_PATHS"] === "1") return;
  const lexical = resolve(absPath);
  const real = realResolve(lexical);
  const refuse = () => { throw new Error(`path is a protected or secret file and cannot be used: ${absPath} (set PROTON_DRIVE_ALLOW_SENSITIVE_PATHS=1 to disable this check)`); };
  for (const d of protectedPaths()) if (deniedInside(d, real) || deniedInside(d, lexical)) refuse();
  for (const [root, path] of [[resolve(syncRoot), lexical], [realResolve(syncRoot), real]] as const) {
    let cur = root;
    for (const part of relative(root, path).split(sep)) {
      cur = join(cur, part);
      if (nameDenied(part) || isSecretDir(cur)) refuse();
    }
  }
}

/** True when a directory entry must not be read during a recursive scan (secret-file name or protected path). Always false when the denylist is off. */
export function isProtectedEntry(fullPath: string, name: string): boolean {
  const denied = deniedPaths();
  if (!denied) return false;
  const lexical = resolve(fullPath);
  return isDeniedEntry(denied, name, realResolve(lexical), lexical);
}

function isDeniedEntry(denied: Set<string>, name: string, real: string, lexical: string): boolean {
  if (nameDenied(name) || isSecretDir(real) || isSecretDir(lexical)) return true;
  for (const d of denied) if (deniedInside(d, real) || deniedInside(d, lexical)) return true;
  return false;
}

/**
 * Walks a folder that is about to be uploaded: no entry may have a secret name (or be a credential file inside a tool
 * folder such as .docker/config.json), and no symlink may lead out of the folder (the upload tool would read through
 * it). Protected locations inside the folder were already refused by the caller, so entries are only checked by name.
 * `realRoot` is already symlink-free.
 */
function assertTreeAllowed(realRoot: string, checkNames: boolean, label: string): void {
  const stack = [realRoot];
  let seen = 0;
  while (stack.length) {
    const dir = stack.pop() as string;
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      if (++seen > MAX_TREE_ENTRIES) {
        throw new Error(`local folder has more than ${MAX_TREE_ENTRIES} entries, too many to check for protected files: ${label}; pick a smaller folder`);
      }
      const full = join(dir, e.name);
      const rel = relative(realRoot, full);
      if (e.isSymbolicLink()) {
        const target = realResolve(full);
        if (!isInside(realRoot, target)) throw new Error(`local folder contains a symlink that points outside it and cannot be uploaded: ${rel} in ${label}`);
        continue;
      }
      if (checkNames && (nameDenied(e.name) || isSecretDir(full))) {
        throw new Error(`local folder contains a protected or secret file and cannot be uploaded: ${rel} in ${label} (set PROTON_DRIVE_ALLOW_SENSITIVE_PATHS=1 to disable this check)`);
      }
      if (e.isDirectory()) stack.push(full);
    }
  }
}

/** True when a `.versions` folder exists anywhere under `dir`. Throws when the folder is too big to finish checking (fail closed). */
function hasVersionsDir(dir: string): boolean {
  const stack = [dir];
  let seen = 0;
  while (stack.length) {
    const d = stack.pop() as string;
    let entries;
    try { entries = readdirSync(d, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      if (++seen > MAX_TREE_ENTRIES) throw new Error(`local folder has more than ${MAX_TREE_ENTRIES} entries, too many to check for .versions snapshot folders: ${dir}`);
      if (!e.isDirectory()) continue;
      if (foldName(e.name) === ".versions") return true;
      stack.push(join(d, e.name));
    }
  }
  return false;
}

/**
 * The audit log and the sync folder's .versions snapshots must not be reachable through a local write destination:
 * the path may not be, or lie inside, one of them. `contains: true` is for the path an item will be written to
 * (download folder + remote name): the CLI writes everything below it, so it may not hold them either.
 */
function assertNotWriteProtected(lexical: string, real: string, absPath: string, contains: boolean): void {
  const log = process.env["PROTON_DRIVE_AUDIT_LOG"];
  if (log && isAbsolute(log)) {
    for (const f of [log, log + ".lock"]) {
      const rf = realResolve(f);
      if (deniedInside(rf, real) || deniedInside(rf, lexical)) throw new Error(`local path is the audit log and cannot be written: ${absPath}`);
      if (contains && (deniedInside(real, rf) || deniedInside(lexical, rf))) throw new Error(`the item would be written over a folder that holds the audit log, which cannot be written: ${absPath}`);
    }
  }
  // The approvals folder holds the human's yes/no records, the undo journal what `drive_undo` puts back, and the index folder the
  // search indexes and the compiled OCR helper: no local write may
  // reach any of them, equal it, or (for write targets) contain it.
  for (const [dir, label] of [[resolveApprovalDir(process.env), "approvals folder"], [resolveUndoDir(process.env), "undo journal folder"]] as const) {
    for (const a of new Set([realResolve(dir), resolve(dir)])) {
      if (deniedInside(a, real) || deniedInside(a, lexical)) throw new Error(`local path is the ${label} and cannot be written: ${absPath}`);
      if (contains && (deniedInside(real, a) || deniedInside(lexical, a))) throw new Error(`the item would be written over a folder that holds the ${label}, which cannot be written: ${absPath}`);
    }
  }
  const sync = process.env["PROTON_DRIVE_SYNC_PATH"];
  if (sync && isAbsolute(sync)) {
    const syncReal = realResolve(sync);
    const inSync = deniedInside(syncReal, real);
    if (inSync && fold(relative(syncReal, real)).split(sep).includes(".versions")) {
      throw new Error(`local path is inside a .versions snapshot folder and cannot be written: ${absPath}`);
    }
    if (contains && ((deniedInside(real, syncReal) && !isInside(syncReal, real)) || (inSync && isDirectory(real) && hasVersionsDir(real)))) {
      throw new Error(`the item would be written over a folder that holds a .versions snapshot folder, which cannot be written: ${absPath}`);
    }
  }
  // The index folder (walk and content indexes, the compiled OCR helper) holds the two folders above by default. It may still be
  // named as a download folder: what gets written into it is checked under its own name and refused here.
  const index = indexDir();
  for (const i of new Set([realResolve(index), resolve(index)])) {
    for (const p of [real, lexical]) {
      if (deniedInside(i, p) && caseOnly(p) !== caseOnly(i)) throw new Error(`local path is inside the index/cache folder and cannot be written: ${absPath}`);
    }
    if (contains && isDirectory(i) && (deniedInside(real, i) || deniedInside(lexical, i))) throw new Error(`the item would be written over a folder that holds the index/cache folder, which cannot be written: ${absPath}`);
  }
}

function assertOutsideSyncFolder(dir: string, env: Record<string, string | undefined>, message: string): void {
  const sync = env["PROTON_DRIVE_SYNC_PATH"];
  if (!sync || !isAbsolute(sync)) return;
  const d = realResolve(dir);
  const s = realResolve(sync);
  if (deniedInside(s, d) || deniedInside(resolve(sync), resolve(dir))) throw new Error(message);
}

/**
 * For a file that a tool is about to write (drive_write_file): refuses the audit log, a .versions snapshot folder, the approvals folder and
 * the undo journal folder, whether or not they sit inside the sync folder (the startup check only covers a configured sync path; this
 * covers every write, so a journal can never be planted through the sync folder, for example when the sync folder is $HOME).
 */
export function assertWriteTargetAllowed(absPath: string): void {
  const lexical = resolve(absPath);
  assertNotWriteProtected(lexical, realResolve(lexical), absPath, false);
}

/** Startup check: the approvals folder must not sit inside the sync folder (it would sync to Drive and be editable with drive_write_file). */
export function assertApprovalDirUsable(dir: string, env: Record<string, string | undefined> = process.env): void {
  assertOutsideSyncFolder(dir, env, "The approvals folder (PROTON_DRIVE_APPROVAL_DIR) must be outside PROTON_DRIVE_SYNC_PATH (the sync folder is uploaded and can be edited with drive_write_file).");
}

/** Same for the undo journal folder (PROTON_DRIVE_UNDO_DIR): a synced journal could be rewritten with drive_write_file to steer `drive_undo`. */
export function assertUndoDirUsable(dir: string, env: Record<string, string | undefined> = process.env): void {
  assertOutsideSyncFolder(dir, env, "The undo journal folder (PROTON_DRIVE_UNDO_DIR) must be outside PROTON_DRIVE_SYNC_PATH (the sync folder is uploaded and can be edited with drive_write_file).");
}

/**
 * `scan: true` is for operations that READ a directory recursively (sync plan, folder upload): the target must
 * not contain a protected location either. `upload: true` (with `scan`) is for a folder that is handed to the CLI
 * as a whole: it is checked entry by entry (symlinks out of it, secret-file and secret-folder names). `ancestors: true` is only
 * the "contains a protected location" part, for write targets (a downloaded folder named like a parent of a protected
 * location). `writeTarget: true` (for the path an item is written to) also refuses a path that holds the audit log or a `.versions` folder of the sync folder.
 */
export function assertLocalPathAllowed(absPath: string, opts: { scan?: boolean; ancestors?: boolean; upload?: boolean; writeTarget?: boolean } = {}): void {
  const lexical = resolve(absPath);
  const real = realResolve(lexical);
  if (!opts.scan) assertNotWriteProtected(lexical, real, absPath, opts.writeTarget === true);

  // The server downloads into its own temp folder to hash or read a file; the user's folder rules do not concern it.
  if (isLiveTempDir(absPath)) return;

  const roots = rootsEnv();
  if (roots.length > 0) {
    // Lookalike folding only ever widens what is refused: an allowed root matches by case alone.
    const ok = roots.some((r) => isInside(realResolve(r), real));
    if (!ok) {
      throw new Error(
        `local path is outside PROTON_DRIVE_LOCAL_ROOT: ${absPath}`
      );
    }
    if (opts.upload && isDirectory(real)) assertTreeAllowed(real, false, absPath);
    return;
  }

  const denied = deniedPaths();
  if (!denied) return;

  for (const d of denied) {
    if (deniedInside(d, real) || deniedInside(d, lexical)) {
      throw new Error(
        `local path is in a protected location and cannot be used: ${absPath} ` +
          `(set PROTON_DRIVE_LOCAL_ROOT to allow specific folders, or PROTON_DRIVE_ALLOW_SENSITIVE_PATHS=1 to disable this check)`
      );
    }
  }
  if (hasSecretSegment(lexical) || hasSecretSegment(real)) {
    throw new Error(
      `local path looks like a credential/secret file or folder and cannot be used: ${absPath} ` +
        `(set PROTON_DRIVE_ALLOW_SENSITIVE_PATHS=1 to disable this check)`
    );
  }
  if ((opts.scan || opts.ancestors) && isDirectory(real)) {
    for (const d of denied) {
      if (deniedInside(real, d) || deniedInside(lexical, d)) {
        throw new Error(
          `local folder contains protected locations and cannot be scanned: ${absPath}; pick a subfolder ` +
            `(set PROTON_DRIVE_LOCAL_ROOT to allow specific folders, or PROTON_DRIVE_ALLOW_SENSITIVE_PATHS=1 to disable this check)`
        );
      }
    }
  }
  if (opts.upload && isDirectory(real)) assertTreeAllowed(real, true, absPath);
}

function isDirectory(p: string): boolean {
  try { return statSync(p).isDirectory(); } catch { return false; }
}
