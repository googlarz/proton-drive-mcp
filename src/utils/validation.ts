import { isAbsolute, join } from "node:path";
import { assertLocalPathAllowed, expandHome } from "./localguard.js";

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// Control chars: 0x00-0x1F, DEL (0x7F), Unicode separators U+2028 and U+2029.
const CONTROL_RE = new RegExp("[\\x00-\\x1f\\x7f\\u2028\\u2029]");
export const hasControlChars = (text: string): boolean => CONTROL_RE.test(text);

// Tool arguments arrive as untyped JSON. Coercing with String(x) let an array
// like ["/my-files"] pass as a path; reject anything that is not a string.
// null/undefined still read as "missing" so callers get the "must not be empty" error.
function asString(value: unknown, label: string): string {
  if (value === undefined || value === null) return "";
  if (typeof value !== "string") throw new Error(`${label} must be a string`);
  return value;
}

// Paths are deliberately NOT trimmed: a name may legitimately end in a space
// (confirmed live — list() returned ".../tsp " but the trimmed lookup then failed
// with "Node not found"), and silently trimming created "trail" for "trail ".
export function validatePath(path: unknown): string {
  const p = asString(path, "path");
  if (!p.trim()) throw new Error("path must not be empty");
  if (p.startsWith("-")) throw new Error(`path must not start with '-': ${p}`);
  if (CONTROL_RE.test(p)) throw new Error("path contains control characters");
  if (p.split("/").some((seg) => seg === ".." || seg === ".")) throw new Error(`path must not contain '.' or '..' segments: ${p}`);
  return p;
}

export function validateRemotePath(path: unknown): string {
  const p = validatePath(path);
  if (!p.startsWith("/")) throw new Error(`remote path must be absolute (start with '/'): ${p}`);
  // "/a/b/" and "/a/b" are the same node; a trailing slash only confuses the
  // dirname/basename splitting done by mkdir/move and is echoed back verbatim.
  return stripTrailingSlashes(p);
}

/**
 * Drops the trailing slashes of a remote path ("/" stays). An escaped slash is part of the name: "/trash/x\/" is the item
 * "x/", while "/trash/x\" is its sibling "x\". A loop, not /\/+$/: that regex backtracks quadratically on long runs of '/'.
 */
export function stripTrailingSlashes(path: string): string {
  let end = path.length;
  while (end > 1 && path[end - 1] === "/" && path[end - 2] !== "\\") end--;
  return path.slice(0, end);
}

// Permanent delete: exactly one item directly under a trash root may be named. The CLI refuses live paths too, but a
// mistake there cannot be undone, so it is not relied on. A "/" in the name must be escaped ("a\/b"); further down the
// trash, items cannot be told apart from same-named ones, so nested paths are refused.
export function validateTrashPath(path: unknown, action: "delete" | "restore" = "delete"): string {
  const p = validateRemotePath(path);
  const name = p.match(/^\/(?:trash|photos-trash)\/(.+)$/s)?.[1];
  if (name === undefined || /(?<!\\)\//.test(name)) {
    const [what, done] = action === "delete" ? ["Permanent delete", "deleted"] : ["Restore", "restored"];
    throw new Error(`${what} only accepts one item directly under /trash/ or /photos-trash/, not ${p}. Nothing was ${done}. Pass the trash path or uid of the item as drive_list_trash shows it (drive_trash an item first if it is not in the trash).`);
  }
  return p;
}

// Explicit path list for bulk tools: non-empty, capped, every entry a valid remote path.
export function validateRemotePathList(value: unknown, label: string, max = 200): string[] {
  if (!Array.isArray(value) || value.length === 0) throw new Error(`${label} must be a non-empty array of paths`);
  if (value.length > max) throw new Error(`${label} has ${value.length} paths; the limit is ${max} per call`);
  return value.map((v) => validateRemotePath(v));
}

export function validateMessage(message: unknown): string {
  const m = asString(message, "message").trim();
  if (m.startsWith("-")) throw new Error(`message must not start with '-': ${m}`);
  if (CONTROL_RE.test(m)) throw new Error("message contains control characters");
  // Proton rejects invitation messages over 500 characters (confirmed live);
  // count code points, not UTF-16 units, so emoji count once.
  if ([...m].length > 500) throw new Error("message must be 500 characters or fewer");
  return m;
}

// For bare filename/name arguments passed as a positional CLI arg (not a
// path) — e.g. rename's newName, album create/update's name. Guards against
// flag injection the same way validatePath/validateEmail/validateMessage do.
//
// Also rejects '/': confirmed live that renaming a file to a name containing
// '/' (e.g. "evil/nested.txt") succeeds on the CLI side, but the resulting
// item's actual Drive name contains the slash literally — it is not two path
// segments. Every other tool computes this item's path by joining parent +
// name (see list()), producing a path that LOOKS like a nested folder but
// isn't, and that path then fails to resolve ("Node not found") in every
// other tool (info, download, move, delete, ...). The item becomes
// unreachable except by listing its real parent and matching by prefix.
//
// Also rejects "." and "..": confirmed live that renaming to ".." succeeds, and
// list() then returned a path resolving to the PARENT folder, so a follow-up
// drive_trash on that path would have trashed the wrong node.
export function validateName(name: unknown): string {
  const n = asString(name, "name");
  if (!n.trim()) throw new Error("name must not be empty");
  if (n === "." || n === "..") throw new Error(`name must not be '.' or '..': ${n}`);
  if (n.startsWith("-")) throw new Error(`name must not start with '-': ${n}`);
  if (n.includes("/")) throw new Error(`name must not contain '/': ${n}`);
  if (CONTROL_RE.test(n)) throw new Error("name contains control characters");
  return n;
}

// Guards a value passed to a bare CLI flag (e.g. --password, --expiration)
// against flag injection — confirmed live: `sharing set-url --password "-x"`
// makes the real CLI's arg parser treat "-x" as an unknown flag and print
// usage instead of setting the password. Unlike validateName, allows '/'
// since these aren't Drive item names. Not trimmed: a password with leading or
// trailing spaces must reach the CLI unchanged.
export function validateFlagValue(value: unknown, label: string): string {
  const v = asString(value, label);
  // The value is not echoed: it may be the link password, and errors get printed and logged.
  if (v.startsWith("-")) throw new Error(`${label} must not start with '-'`);
  if (CONTROL_RE.test(v)) throw new Error(`${label} contains control characters`);
  return v;
}

/** `scan: true` for paths that are read recursively (upload sources, sync_plan); omit for write destinations. */
export function validateLocalPath(path: unknown, opts: { scan?: boolean; ancestors?: boolean; upload?: boolean; writeTarget?: boolean } = {}): string {
  const p = expandHome(validatePath(path));
  if (!isAbsolute(p)) throw new Error(`local path must be absolute: ${p}`);
  assertLocalPathAllowed(p, opts);
  return p;
}

/**
 * Download destination folder. The CLI writes each item into it under its remote name, so the path the item will get
 * (folder + remote name; `root` for a drive root, which the CLI names that way) must pass the same guard: a remote item named like a shell start-up file or a protected folder
 * would otherwise land in a protected place through an allowed folder.
 */
export function validateDownloadTarget(folder: unknown, remotePaths: string[]): string {
  const dir = validateLocalPath(folder);
  for (const remote of remotePaths) {
    const segments = remote.split("/").filter(Boolean);
    const name = segments[segments.length - 1];
    if (!name) throw new Error(`remote path has no item name to download: ${remote}`);
    // A drive root (/my-files, /photos, ...) is written by the CLI as <folder>/root, not under its own name, and brings a
    // whole drive tree with it, so the folder itself must not hold the audit log or a .versions folder either.
    const names = segments.length === 1 ? ["root", name] : [name];
    if (segments.length === 1) validateLocalPath(dir, { writeTarget: true });
    for (const n of names) validateLocalPath(join(dir, n), { ancestors: true, writeTarget: true });
  }
  return dir;
}

export function validateEmail(email: unknown): string {
  const e = asString(email, "email").trim();
  if (e.startsWith("-")) throw new Error(`email must not start with '-': ${e}`);
  if (CONTROL_RE.test(e)) throw new Error("email contains control characters");
  if (!EMAIL_RE.test(e)) throw new Error(`invalid email address: ${e}`);
  return e;
}
