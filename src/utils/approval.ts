// The approval gate (1.11.0): a destructive or outward-facing operation runs only after a HUMAN said yes to that exact
// operation. Pure and injectable: the MCP elicitation call, the out-of-band approval store and the clock come from outside,
// so everything here is testable without a server. See PLAN-1.11.0.md section 2.
import { createHash } from "node:crypto";
import { canonical } from "./audit.js";
import { describeOperation } from "./describeOperation.js";
import { ApprovalStoreRefusal } from "./approvalStore.js";
import type { DialogAnswer, DialogControls, DialogExtras } from "./macDialog.js";
import { showValueStrict } from "./text.js";
import { splitRemotePath } from "../services/drive.js";

// ---- Operation: what is shown = what is hashed = what runs -------------------------------------------------------

export type Effect = "irreversible" | "reversible" | "reversible-no-undo" | "outward" | "local-delete";
export type FieldValue = string | number | boolean | string[] | null;
export interface Operation {
  tool: string;
  effect: Effect;
  /**
   * Validated values with defaults applied. Never put `confirmed` here. Secrets (password, message, content) should be passed
   * as sha256 digests under a key ending in "Digest" (hashed, never rendered); a raw secret under its own name is still never rendered.
   */
  fields: Record<string, FieldValue>;
  /** What the human sees in place of the secrets: `password: true|false`, `message: <characters>`, `content: <bytes>`. NOT hashed; derived from the same validated values as `fields`. */
  display?: Record<string, FieldValue>;
}

/** sha256 hex of the canonical (sorted-key) JSON of the operation: stable under key order, different for any changed field. */
export function opHash(op: Operation): string {
  return createHash("sha256").update(canonical({ tool: op.tool, effect: op.effect, fields: op.fields })).digest("hex");
}

// ---- Server-side text: nothing here comes from the model ---------------------------------------------------------

const EFFECT_LABEL: Record<Effect, string> = {
  irreversible: "PERMANENT, cannot be undone",
  reversible: "can be undone",
  // drive_cleanup while the undo record is off or unusable: the items still go to the trash, but drive_undo cannot put them back.
  "reversible-no-undo": "items go to the trash, nothing is deleted; undo is switched off or unavailable",
  outward: "affects other people or is visible outside your Drive",
  "local-delete": "DELETES files on THIS computer, cannot be undone",
};

/** First line of the prompt, keyed by tool name. Every tool the gate can be asked about (gated set and, in strict mode, every mutating tool). */
export const TOOL_TITLES: Readonly<Record<string, string>> = {
  drive_auth_logout: "end the stored Proton Drive session on this machine",
  drive_delete: "permanently delete from the trash",
  drive_empty_trash: "permanently empty the trash",
  drive_share_invite: "invite a person to a file or folder",
  drive_share_revoke: "remove one person's access",
  drive_share_set_url: "create or replace a PUBLIC link",
  drive_share_remove_url: "disable the public link",
  drive_share_remove_all: "remove every member and pending invitation",
  drive_share_leave: "leave a shared folder",
  drive_invitation_accept: "accept a sharing invitation",
  drive_invitation_reject: "decline a sharing invitation",
  photos_delete_album: "delete an album",
  photos_remove_from_album: "remove a photo from an album",
  drive_bulk_move: "move several items",
  drive_bulk_trash: "move several items to the trash",
  drive_cleanup: "move redundant copies and empty folders to the trash",
  drive_undo: "undo an earlier change (restore from the trash, move or rename back)",
  drive_upload: "upload (may replace existing items)",
  drive_download: "download (may delete existing LOCAL files or folders first)",
  photos_download: "download photos (may delete existing LOCAL files first)",
  drive_write_file: "write a file (may overwrite an existing one)",
  drive_copy: "copy an item",
  drive_move: "move an item",
  drive_mkdir: "create a folder",
  drive_rename: "rename an item",
  drive_trash: "move an item to the trash",
  drive_restore: "restore an item from the trash",
  photos_create_album: "create an album",
  photos_update_album: "change an album",
  photos_add_to_album: "add photos to an album",
  photos_upload: "upload photos",
};

// Rendering order of fields; anything else follows alphabetically. Keys come from server code, never from the model.
// Short answers (who, what role, until when) come first, so that a very long path or list cannot push them out of sight.
const FIELD_ORDER = [
  "email", "inviter", "role", "expiration", "replacesExistingLink", "resetSettings", "password",
  "roleChange", "passwordChange", "expirationChange", "itemCount", "totalBytes", "manualRestoreOnly",
  "path", "paths", "sources", "sourcePath", "remotePath", "destinationPath", "destinationFolder", "newName", "localPath",
  "album", "albumName", "name", "uid", "item", "invitedFolder", "trashItems",
  "message", "content", "fileConflictStrategy", "folderConflictStrategy", "conflictStrategy",
  "fixes", "trash", "keeps", "id", "when", "restore", "moveBack",
];
const KEY_OK = /^[A-Za-z][A-Za-z0-9_]{0,40}$/;
const LIST_FULL_MAX = 50;
const FOLDER_LINES_MAX = 50;

const parentOf = (p: string) => splitRemotePath(p).parent;
/** The path an undo line "<now> -> <before>" is about: folder counts group by the first path, so the destination never decides the folder. */
const leadPath = (line: string) => line.split(" -> ", 1)[0];

// Lines of these lists name a path or a "<now> -> <before>" pair: each path may be long, and a hidden middle could hide where an item goes.
// A trashed name is at most 255 characters, six each when escaped: it is never elided.
const LONG_LINE: Record<string, [head: number, tail: number]> = { moveBack: [400, 200], restore: [400, 200], trashItems: [1600, 200] };
const SHOWN_HEAD = 120, SHOWN_TAIL = 60;

/** How much of a list is written out. `countHidden` also says how many folders and items are left out (native dialog); `full` never elides a value. */
interface ListCut { items: number; folders: number; countHidden?: boolean; full?: boolean }
const DEFAULT_CUT: ListCut = { items: LIST_FULL_MAX, folders: FOLDER_LINES_MAX };
const NO_CUT: ListCut = { items: Infinity, folders: Infinity };
const FULL: ListCut = { ...NO_CUT, full: true };

function renderList(key: string, items: string[], cut: ListCut): string[] {
  const [head, tail] = cut.full ? [Infinity, 0] : LONG_LINE[key] ?? [SHOWN_HEAD, SHOWN_TAIL];
  const shown = (xs: string[]) => xs.map((x) => `  - ${showValueStrict(x, head, tail)}`);
  if (items.length <= cut.items) return [`${key} (${items.length}):`, ...shown(items)];
  const perFolder = new Map<string, number>();
  for (const it of items) { const f = parentOf(leadPath(it)); perFolder.set(f, (perFolder.get(f) ?? 0) + 1); }
  const folders = [...perFolder].sort((x, y) => y[1] - x[1] || (x[0] < y[0] ? -1 : 1));
  const rest = folders.slice(cut.folders);
  return [
    `${key} (${items.length}): only the first ${cut.items} are listed; counts per folder first`,
    ...folders.slice(0, cut.folders).map(([f, n]) => `  folder ${showValueStrict(f)}: ${n}`),
    ...(rest.length ? [`  (+${rest.length} more folders${cut.countHidden ? ` with ${rest.reduce((sum, [, n]) => sum + n, 0)} items` : ""})`] : []),
    `first ${cut.items}:`,
    ...shown(items.slice(0, cut.items)),
    ...(cut.countHidden ? [`  (${items.length - cut.items} more not shown)`] : []),
  ];
}

// Readable labels for a few boolean fields; every other key is shown as it is.
const LABELS: Record<string, string> = { replacesExistingLink: "replaces an existing link", overwritesExisting: "overwrites an existing file", manualRestoreOnly: "cannot be restored from here (same name as another item; only the Proton Drive web or desktop app can)" };

// Values a human must RECOGNISE (who is invited, who invited me, which item). A look-alike letter from another alphabet
// (Cyrillic "a" in an e-mail address) would pass as ASCII, so every non-ASCII character in them is listed by code point.
const RECOGNISED = new Set(["email", "inviter", "item", "invitedFolder"]);
function nonAsciiNote(v: string): string {
  const cps = [...new Set([...v].map((c) => c.codePointAt(0)!).filter((cp) => cp > 0x7f))];
  if (cps.length === 0) return "";
  const shown = cps.slice(0, 12).map((cp) => `U+${cp.toString(16).toUpperCase().padStart(4, "0")}`);
  return ` (contains non-ASCII: ${shown.join(" ")}${cps.length > 12 ? ` +${cps.length - 12} more` : ""})`;
}

function renderField(key: string, v: FieldValue, cut: ListCut): string[] {
  if (key === "password") return [`password: ${v === true || (typeof v === "string" && v.length > 0) ? "set" : "not set"}`];
  if (key === "message") {
    if (typeof v === "number") return [`message: ${v > 0 ? `${v} characters` : "none"}`];
    return [`message: ${typeof v === "string" && v.length > 0 ? `${[...v].length} characters` : "none"}`];
  }
  if (key === "content") {
    if (typeof v === "string") return [`content: ${Buffer.byteLength(v, "utf8")} bytes (sha256 ${createHash("sha256").update(v).digest("hex").slice(0, 12)})`];
    return [`content: ${typeof v === "number" ? `${v} bytes` : "none"}`];
  }
  if (v === null) return [`${key}: none`];
  if (typeof v === "boolean") return [`${LABELS[key] ?? key}: ${v ? "yes" : "no"}`];
  if (typeof v === "number") return [`${LABELS[key] ?? key}: ${Number.isFinite(v) ? v : "invalid"}`];
  if (Array.isArray(v)) return renderList(key, v, cut);
  return [`${key}: ${showValueStrict(v, cut.full ? Infinity : undefined)}${RECOGNISED.has(key) && typeof v === "string" ? nonAsciiNote(v) : ""}`];
}

/**
 * drive_cleanup: `trash` (paths) and `keeps` (the kept copy of each, "" for an empty folder) are parallel lists. Each path gets a line of its
 * own with a generous limit (600 characters before the middle is elided), so the copy that is kept is always visible. The cap of 50 items per
 * call (CLEANUP_CAP) keeps the whole list within what is shown in full; a longer list falls back to counts per folder of the trashed paths.
 */
function renderCleanupList(trash: string[], keeps: string[], sharedCopies: string[], cut: ListCut): string[] {
  if (trash.length > cut.items) return renderList("trash", trash, cut);
  const head = cut.full ? Infinity : 400;
  return [
    `trash (${trash.length}):`,
    ...trash.flatMap((t, i) => [
      `  - ${showValueStrict(t, head, 200)}`,
      keeps[i] ? `    keeps: ${showValueStrict(keeps[i], head, 200)}` : "    (empty folder)",
      ...(sharedCopies[i] ? ["    SHARED (or share status unknown): people with access to this copy lose it"] : []),
    ]),
  ];
}

/** The text the human sees (and the store records). Every line is server-composed; values are neutralised and cannot add or reorder lines. */
export function renderOperation(op: Operation, cut: ListCut = DEFAULT_CUT): string {
  const title = TOOL_TITLES[op.tool];
  if (title === undefined) throw new Error(`approval: no prompt text for tool ${showValueStrict(op.tool)}`);
  if (!(op.effect in EFFECT_LABEL)) throw new Error(`approval: unknown effect ${showValueStrict(op.effect)}`);
  // Digest fields are hashed but not shown; display fields are shown but not hashed. A key present in both is shown from `display`.
  const shown: Record<string, FieldValue> = {};
  for (const [k, v] of Object.entries(op.fields)) if (v !== undefined && !k.endsWith("Digest")) shown[k] = v;
  for (const [k, v] of Object.entries(op.display ?? {})) if (v !== undefined) shown[k] = v;
  const keys = Object.keys(shown);
  for (const k of keys) if (!KEY_OK.test(k)) throw new Error(`approval: invalid field name ${showValueStrict(k)}`);
  const rank = (k: string) => { const i = FIELD_ORDER.indexOf(k); return i < 0 ? FIELD_ORDER.length : i; };
  keys.sort((x, y) => rank(x) - rank(y) || (x < y ? -1 : x > y ? 1 : 0));
  const cleanup = op.tool === "drive_cleanup" && Array.isArray(shown.trash) && Array.isArray(shown.keeps) && shown.keeps.length === shown.trash.length;
  const body = (k: string): string[] => (cleanup && k === "trash" ? renderCleanupList(shown.trash as string[], shown.keeps as string[], (shown.sharedCopies as string[] | undefined) ?? [], cut) : cleanup && (k === "keeps" || k === "sharedCopies") ? [] : renderField(k, shown[k], cut));
  return [`${op.tool}: ${title} (${EFFECT_LABEL[op.effect]})`, ...keys.flatMap(body)].join("\n");
}

// ---- Native dialog text -----------------------------------------------------------------------------------------

export const DIALOG_MAX_LINES = 25;
const DIALOG_LINE_CHARS = 60; // a conservative width: a long path wraps and takes several lines
/** Non-ASCII code points and the widest ASCII characters count as two columns: text must never be under-measured. */
const columns = (s: string): number => [...s].reduce((n, c) => n + (c.codePointAt(0)! > 0x7f || "WM@%mw".includes(c) ? 2 : 1), 0);
/** Word wrap as the dialog does it: a word that does not fit starts a new line, and a longer unbroken run is broken over several. */
function wrappedLines(line: string): number {
  let lines = 1, used = -1; // -1: nothing on the line yet
  for (const word of line.split(" ")) {
    const w = columns(word);
    if (used + 1 + w <= DIALOG_LINE_CHARS) { used += 1 + w; continue; }
    if (used >= 0) lines++;
    const extra = Math.max(0, Math.ceil(w / DIALOG_LINE_CHARS) - 1);
    lines += extra;
    used = w - extra * DIALOG_LINE_CHARS;
  }
  return lines;
}
/** How many lines the text takes in the dialog, counting wrapped lines. */
export function dialogLines(text: string): number {
  return text.split("\n").reduce((n, line) => n + wrappedLines(line), 0);
}

/** Operations whose every item the user must be able to see before saying yes. */
function mustShowEveryItem(op: Operation): boolean {
  return op.effect !== "reversible" || (op.tool === "drive_mkdir" && Array.isArray(op.fields.folders)) || ["drive_bulk_move", "drive_bulk_trash", "drive_cleanup", "drive_restore", "drive_undo"].includes(op.tool) ||
    ["fileConflictStrategy", "folderConflictStrategy", "conflictStrategy"].some((k) => ["replace", "remove", "create-new-revision"].includes(op.fields[k] as string));
}

const EXPIRY_DAYS = [1, 7, 30, 90];
const DAY_MS = 86_400_000;
const PLAIN_DAY = /^\d{4}-\d{2}-\d{2}$/;
const isoDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);
/**
 * What the approval window offers besides yes and no. For a public link: a shorter expiry than the one asked for, and a
 * password when none was asked for. Only ever stricter than the request, and checked conservatively: how the CLI reads a
 * bare date (UTC or local) is not known, so an offer must be at least a whole day before the day asked for, and a request
 * that is not a plain ISO date gets no expiry offers at all. The values are the server's own, so what comes back can be
 * checked against what was offered. `noScroll`: operations that must show every item never put a list in a scroll box.
 */
export function windowControls(op: Operation, nowMs: number): DialogControls {
  const noScroll = mustShowEveryItem(op);
  if (op.tool !== "drive_share_set_url") return { noScroll };
  const asked = op.fields.expiration;
  const expiry: Array<[string, string | null]> = [[typeof asked === "string" ? `As requested: ${PLAIN_DAY.test(asked) ? asked : "see the request"}` : "As requested: no expiry", null]];
  const askedDay = typeof asked === "string" ? (PLAIN_DAY.test(asked) ? Date.parse(asked) : NaN) : Infinity;
  if (!Number.isNaN(askedDay)) {
    for (const d of EXPIRY_DAYS) {
      const day = isoDay(nowMs + d * DAY_MS);
      // Not a day that starts within 12 hours: "about 1 day" must not be a few minutes (and a bare date may be read in any time zone).
      if (Date.parse(day) - nowMs >= DAY_MS / 2 && Date.parse(day) <= askedDay - DAY_MS) expiry.push([`Until ${day} (about ${d} day${d === 1 ? "" : "s"})`, day]);
    }
  }
  return { ...(expiry.length > 1 ? { expiry } : {}), password: op.fields.passwordDigest === null || op.fields.passwordDigest === undefined, noScroll };
}

/** The name of the Allow button: what it does, from a fixed list keyed by tool and effect; never taken from the request. */
export function allowLabel(op: Operation): string {
  switch (op.tool) {
    case "drive_share_set_url": return op.fields.replacesExistingLink === true ? "Replace link" : "Create link";
    case "drive_share_invite": return "Send invitation";
    case "drive_share_remove_url": return "Remove link";
    case "drive_delete": case "drive_empty_trash": return "Delete permanently";
    default: return "Allow";
  }
}

/** What the client's dialog shows: when every item must be seen, every list is written out and no value is shortened. */
export function approvalSummary(op: Operation): string {
  return renderOperation(op, mustShowEveryItem(op) ? FULL : DEFAULT_CUT);
}

/** What the terminal record holds: when every item must be seen, no value is shortened either. */
export function terminalSummary(op: Operation): string {
  return renderOperation(op, mustShowEveryItem(op) ? FULL : DEFAULT_CUT);
}

/**
 * The plain sentence, then the rendered operation. When that is too long for a dialog, lists are cut to counts per folder and
 * the first items; null when it still does not fit or when no item may be left out (the terminal route then shows them all).
 */
export function dialogText(op: Operation): string | null {
  const sentence = describeOperation(op);
  const whole = `${sentence}\n\n${renderOperation(op)}`;
  // A shortened value hides characters too: an operation that must show everything then needs the full text of the terminal route.
  const elided = mustShowEveryItem(op) && renderOperation(op) !== terminalSummary(op);
  if (!elided && dialogLines(whole) <= DIALOG_MAX_LINES) return whole;
  if (mustShowEveryItem(op)) return null;
  for (const [items, folders] of [[8, 6], [5, 5], [3, 4], [2, 3], [1, 2], [1, 1]]) {
    const cut = `${sentence}\n\n${renderOperation(op, { items, folders, countHidden: true })}`;
    if (dialogLines(cut) <= DIALOG_MAX_LINES) return cut;
  }
  return null;
}

// ---- Mode -------------------------------------------------------------------------------------------------------

export type ApprovalMode = "human" | "strict" | "model";

/**
 * PROTON_DRIVE_APPROVAL. Accepts the raw value or an env object. Unset/human -> human, strict -> strict, model -> model with
 * a warning, anything else -> strict with a warning (fail closed).
 */
export function resolveApprovalMode(env: string | undefined | Record<string, string | undefined>): { mode: ApprovalMode; warning?: string } {
  const raw = typeof env === "object" && env !== null ? env.PROTON_DRIVE_APPROVAL : env;
  const v = (raw ?? "").trim().toLowerCase();
  if (v === "" || v === "human") return { mode: "human" };
  if (v === "strict") return { mode: "strict" };
  if (v === "model") return { mode: "model", warning: "PROTON_DRIVE_APPROVAL=model: the assistant's own confirmed=true is accepted as authorisation. No human approves destructive or outward-facing operations." };
  return { mode: "strict", warning: `Unknown PROTON_DRIVE_APPROVAL "${showValueStrict(raw, 40, 10)}": using "strict" (valid: human, strict, model).` };
}

// ---- Which operations need a human --------------------------------------------------------------------------------

/** Default-mode gated set: the 18 gated before 1.11.0 plus drive_invitation_accept, the /shared-with-me destinations and (1.12.0) the apply step of drive_cleanup and drive_undo. Some entries are gated only conditionally, see requiresApproval. */
export const GATED_TOOLS: ReadonlySet<string> = new Set([
  "drive_auth_logout", "drive_delete", "drive_empty_trash", "drive_share_invite", "drive_share_revoke", "drive_share_set_url",
  "drive_share_remove_url", "drive_share_remove_all", "drive_share_leave", "drive_invitation_reject", "photos_delete_album",
  "photos_remove_from_album", "drive_bulk_move", "drive_bulk_trash", "drive_upload", "drive_download", "photos_download", "drive_write_file",
  "drive_invitation_accept", "drive_copy", "drive_move", "drive_mkdir", "drive_rename", "drive_trash", "drive_restore",
  "drive_cleanup", "drive_undo",
]);

const ALWAYS = new Set([
  "drive_auth_logout", "drive_delete", "drive_empty_trash", "drive_share_invite", "drive_share_revoke", "drive_share_set_url",
  "drive_share_remove_url", "drive_share_remove_all", "drive_share_leave", "drive_invitation_reject", "drive_invitation_accept",
  "photos_delete_album", "photos_remove_from_album",
  // The CLI puts an item back where it was, and the trash listing does not say where: it may be a folder shared with others.
  "drive_restore",
]);
const BULK = new Set(["drive_bulk_move", "drive_bulk_trash", "drive_cleanup"]);
// Outward when any path the operation reads from or ends up at (either side) is under /shared-with-me.
const SHARED_DEST = new Set(["drive_copy", "drive_move", "drive_mkdir", "drive_rename", "drive_bulk_move", "drive_upload", "drive_write_file", "drive_trash", "drive_bulk_trash"]);
const PATH_ARGS = ["destinationPath", "destinationFolder", "remotePath", "path", "sourcePath", "sources", "paths"];

export interface GateContext {
  /** Paths the operation ends up at (what resultingPaths yields; for upload / mkdir the target). */
  resultingPaths?: string[];
  /** Paths the operation takes things from (move/copy/rename sources, items to trash). Under /shared-with-me they gate the call just like a destination there. */
  sourcePaths?: string[];
  /** drive_write_file: the target already exists, so the write overwrites. */
  overwritesExisting?: boolean;
  /** Bulk tools: this call applies (true) or only computes the plan (false). Defaults to args.confirmed === true, which is the plan/apply switch. */
  apply?: boolean;
  /** Required in strict mode: every tool that changes Drive (index.ts MUTATING_TOOL_NAMES). Not imported here, to avoid a cycle with index.ts. */
  mutatingTools?: ReadonlySet<string>;
}

const underRoot = (p: string, root: string): boolean => p.split("/").find((seg) => seg !== "" && seg !== ".")?.toLowerCase() === root;

/** True when the first path segment is shared-with-me after dropping empty and "." segments (so `//shared-with-me/x`, `/./Shared-With-Me/x` count) and ignoring case. */
export function underShared(p: string): boolean {
  return underRoot(p, "shared-with-me");
}

/** A path in the photo timeline: trashing it goes to /photos-trash, which drive_undo cannot restore from. */
export function underPhotos(p: string): boolean {
  return underRoot(p, "photos");
}

/** Whether this call must pass ApprovalGate.require. In model mode always false: the legacy confirmed=true path stays in force. */
export function requiresApproval(tool: string, args: Record<string, unknown>, mode: ApprovalMode, ctx: GateContext = {}): boolean {
  if (mode === "model") return false;
  if (BULK.has(tool)) {
    return ctx.apply ?? args.confirmed === true; // a plan (no apply) changes nothing
  }
  if (tool === "drive_undo") return ctx.apply ?? args.action === "apply"; // list and plan change nothing
  const isRemove = (...ks: string[]) => ks.some((k) => args[k] === "remove");
  if ((tool === "drive_download" && isRemove("fileConflictStrategy", "folderConflictStrategy")) || (tool === "photos_download" && isRemove("conflictStrategy"))) return true;
  if (mode === "strict") {
    if (!ctx.mutatingTools) throw new TypeError("requiresApproval in strict mode needs ctx.mutatingTools");
    if (ctx.mutatingTools.has(tool)) return true;
  }
  if (ALWAYS.has(tool)) return true;
  if (tool === "drive_upload" && (args.fileConflictStrategy === "create-new-revision" || ["fileConflictStrategy", "folderConflictStrategy"].some((k) => args[k] === "replace"))) return true;
  if (tool === "drive_write_file" && ctx.overwritesExisting === true) return true;
  if (SHARED_DEST.has(tool)) {
    const fromArgs = PATH_ARGS.flatMap((k) => { const v = args[k]; return typeof v === "string" ? [v] : Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []; });
    const paths = [...(ctx.resultingPaths ?? []), ...(ctx.sourcePaths ?? []), ...fromArgs];
    if (paths.some(underShared)) return true;
  }
  return false;
}

// ---- The gate ---------------------------------------------------------------------------------------------------

export type ElicitResult = "accept" | "decline" | "cancel" | "error";
/** Asks the human. Resolve "accept" only when they approved (accept AND approve=true); undefined when the client cannot elicit. */
export type Elicit = (summary: string, signal?: AbortSignal) => Promise<ElicitResult>;

/** What the out-of-band store (src/utils/approvalStore.ts) provides to the gate. */
export interface ApprovalStoreLike {
  request(p: { tool: string; opHash: string; summary: string; fresh?: boolean }): { code: string; expiresAt: number; reused: boolean };
  consume(p: { tool: string; opHash: string }): { code: string } | null;
  /** Removes pending and approved records for this operation (a record must not outlive a decision). */
  discard?(p: { tool: string; opHash: string }): number;
}

export type ApprovalResult =
  | { ok: true; channel: "elicitation" | "dialog" | "cli" | "model"; opHash: string; code?: string; /** dialog only: a stricter setting the user chose in the window */ adjust?: DialogExtras }
  | { ok: false; code: "approval_required" | "approval_declined" | "approval_unavailable"; message: string; opHash: string };

export interface RequireOptions {
  /** model mode only: the legacy confirmed=true was passed. Ignored in human and strict. */
  legacyConfirmed?: boolean;
  signal?: AbortSignal;
}

export interface GateInit {
  mode: ApprovalMode;
  elicit?: Elicit;
  /** The server's own dialog (macOS), used only when the client cannot elicit. */
  native?: (text: string, signal?: AbortSignal, allowLabel?: string, controls?: DialogControls) => Promise<DialogAnswer>;
  /** Read when needed, not at construction (the server creates it lazily). */
  store?: ApprovalStoreLike;
  /** Why the store cannot be used (set by the server when its folder is misconfigured); worded to the model as a server problem. */
  storeProblem?: string;
  /** The store only if its folder already exists (never creates it); used to clean up after a dialog decision. Defaults to `store`. */
  storeIfPresent?: ApprovalStoreLike;
  now?: () => number;
  /** Runtime notices for stderr (store failure, decline budget used up). */
  onWarning?: (message: string) => void;
  /** Backstop if elicit never settles (the SDK call has its own 120 s timeout). Default 130 000 ms. */
  elicitTimeoutMs?: number;
}

export const MAX_DECLINES_PER_MINUTE = 5;
/** As long as a terminal approval can still be usable: 10 minutes to give it and 5 to use it (approvalStore defaults). */
const FALLBACK_TTL_MS = 15 * 60_000;
const MAX_FALLBACKS = 100;
const WINDOW_MS = 60_000;
/** An elicitation "cancel" or "error" faster than this cannot come from a human who was asked. */
const HUMAN_MIN_MS = 1_000;
export const NO_RETRY = "Do not retry this operation or a variant of it unless the user asks you to.";

const TERMINAL_HOW = (code: string) => `\`proton-drive-cli approve ${code}\` (without a global install: \`npx -y -p proton-drive-mcp proton-drive-cli approve ${code}\`)`;

export class ApprovalGate {
  private readonly declinedAt: number[] = [];
  /** One dialog at a time: a second gated call while one is open is refused, never queued. */
  private promptOpen = false;
  /** Operations that fell back to the terminal because a dialog was cancelled or failed (hash -> expiry); their next call looks in the store first. */
  private readonly terminalFallback = new Map<string, number>();
  private readonly now: () => number;
  private readonly timeoutMs: number;
  constructor(private readonly init: GateInit) {
    this.now = init.now ?? Date.now;
    this.timeoutMs = init.elicitTimeoutMs ?? 130_000;
  }

  get mode(): ApprovalMode { return this.init.mode; }

  async require(op: Operation, opts: RequireOptions = {}): Promise<ApprovalResult> {
    const hash = opHash(op);
    const refuse = (code: "approval_required" | "approval_declined" | "approval_unavailable", message: string): ApprovalResult => ({ ok: false, code, message, opHash: hash });
    const { mode, elicit, native } = this.init;

    if (mode === "model") {
      return opts.legacyConfirmed === true
        ? { ok: true, channel: "model", opHash: hash }
        : refuse("approval_required", `${op.tool} needs the user's confirmation. Describe the operation to the user, get their explicit OK, then call again with confirmed=true.`);
    }

    const record = terminalSummary(op);

    if (elicit) {
      const summary = approvalSummary(op);
      const early = this.beforeDialog(op, hash, refuse);
      if (early) return early;
      const now = this.now();
      this.promptOpen = true;
      let result: ElicitResult;
      try { result = await this.ask(elicit, summary, opts.signal); } finally { this.promptOpen = false; }
      if (result === "accept") {
        this.discardRecords(op, hash);
        return { ok: true, channel: "elicitation", opHash: hash };
      }
      if (result === "decline") {
        this.declinedAt.push(now);
        this.discardRecords(op, hash);
        return refuse("approval_declined", `The user declined ${op.tool}. Nothing was changed. ${NO_RETRY}`);
      }
      // A "cancel" or "error" no human is fast enough for means the user was never asked: try the server's own dialog.
      // A slower one (such as the 120 s timeout) may follow a question on screen and goes to the terminal.
      const counted = this.declinedAt.length;
      if (native && !opts.signal?.aborted && this.now() - now < HUMAN_MIN_MS) {
        const text = dialogText(op);
        if (text !== null) {
          const answered = await this.askNative(op, hash, text, native, opts.signal, refuse);
          if (answered) return answered;
        }
      }
      if (this.declinedAt.length === counted) this.declinedAt.push(now); // one failed prompt counts once
      // Cancelled, failed or timed out: nobody said no, so the terminal route is offered (it still needs a human at a terminal).
      const why = result === "cancel" ? "was closed without an answer" : "failed or timed out";
      const viaTerminal = this.requestInStore(op, hash, record, `The approval dialog ${why}.`, refuse);
      if (viaTerminal) { this.rememberFallback(hash); return viaTerminal; }
      return result === "cancel"
        ? refuse("approval_declined", `The user did not approve ${op.tool}: the approval dialog was closed without an answer. Nothing was changed. ${NO_RETRY}`)
        : refuse("approval_unavailable", `${op.tool} was not run: the approval request to the user failed or timed out. Nothing was changed. ${NO_RETRY}`);
    }

    let stored = record;
    let preface = "This client cannot ask the user.";
    if (native) {
      const text = dialogText(op);
      if (text === null) {
        stored = renderOperation(op, mustShowEveryItem(op) ? FULL : NO_CUT);
        preface = "This is too long to show in a dialog.";
      } else {
        const early = this.beforeDialog(op, hash, refuse);
        if (early) return early;
        const answered = await this.askNative(op, hash, text, native, opts.signal, refuse);
        if (answered) return answered;
        // The user could not be asked: continue with the terminal route.
      }
    }

    const store = this.init.store;
    if (store) {
      try {
        const used = store.consume({ tool: op.tool, opHash: hash });
        if (used) return { ok: true, channel: "cli", opHash: hash, code: used.code };
      } catch (err) {
        this.init.onWarning?.(`approval store failed: ${err instanceof Error ? err.message : String(err)}`);
        return refuse("approval_unavailable", `${op.tool} was not run: the approval store failed. Nothing was changed. ${NO_RETRY}`);
      }
      return this.requestInStore(op, hash, stored, preface, refuse) ?? refuse("approval_unavailable", `${op.tool} was not run: the approval store failed. Nothing was changed. ${NO_RETRY}`);
    }

    if (this.init.storeProblem) {
      return refuse("approval_unavailable", `${op.tool} was not run: the server is misconfigured and cannot record an approval (${this.init.storeProblem}). This is a server setting the user has to fix, not something to retry or work around. Nothing was changed. Tell the user.`);
    }
    return refuse("approval_required", `${op.tool} needs the user's approval, but this client cannot ask them and no terminal approval is set up. Nothing was changed. Tell the user; do not retry. To knowingly allow operations the assistant confirms by itself, the user can set PROTON_DRIVE_APPROVAL=model and restart the server.`);
  }

  private pruneFallbacks(): void {
    const now = this.now();
    for (const [hash, expiresAt] of this.terminalFallback) if (expiresAt <= now) this.terminalFallback.delete(hash);
  }

  private rememberFallback(hash: string): void {
    this.pruneFallbacks();
    this.terminalFallback.delete(hash); // re-inserted last: the first entry is always the oldest
    this.terminalFallback.set(hash, this.now() + FALLBACK_TTL_MS);
    if (this.terminalFallback.size > MAX_FALLBACKS) this.terminalFallback.delete(this.terminalFallback.keys().next().value!);
  }

  /** What can settle a call before a dialog opens: an earlier terminal approval, a dialog already open, too many refusals. */
  private beforeDialog(op: Operation, hash: string, refuse: (c: "approval_unavailable", m: string) => ApprovalResult): ApprovalResult | undefined {
    this.pruneFallbacks();
    if (this.terminalFallback.has(hash)) {
      // The dialog failed earlier and the user may have approved in a terminal since.
      try {
        const used = this.init.store?.consume({ tool: op.tool, opHash: hash });
        if (used) { this.terminalFallback.delete(hash); return { ok: true, channel: "cli", opHash: hash, code: used.code }; }
      } catch { /* fall through to a new dialog */ }
    }
    if (this.promptOpen) {
      return refuse("approval_unavailable", `${op.tool} was not run: another approval request is already waiting for the user's answer. Only one can be open at a time and this one was not queued. Nothing was changed. Wait for the user to answer, and call again only if they ask you to.`);
    }
    const now = this.now();
    while (this.declinedAt.length && now - this.declinedAt[0] > WINDOW_MS) this.declinedAt.shift();
    if (this.declinedAt.length >= MAX_DECLINES_PER_MINUTE) {
      this.init.onWarning?.(`approval prompts suspended: ${MAX_DECLINES_PER_MINUTE} declined or failed within a minute`);
      return refuse("approval_unavailable", `${op.tool} was not run: too many approval requests were declined or failed in the last minute, so the user is not being asked again for now. ${NO_RETRY}`);
    }
    return undefined;
  }

  /** Asks in the server's own dialog. Only "accept" approves; undefined means: use the terminal route. */
  private async askNative(op: Operation, hash: string, text: string, native: NonNullable<GateInit["native"]>, signal: AbortSignal | undefined, refuse: (c: "approval_required" | "approval_declined" | "approval_unavailable", m: string) => ApprovalResult): Promise<ApprovalResult | undefined> {
    const now = this.now();
    let answer: DialogAnswer;
    this.promptOpen = true;
    const controls = windowControls(op, this.now());
    try { answer = await native(text, signal, allowLabel(op), controls); } catch { answer = "error"; } finally { this.promptOpen = false; }
    if (answer === "accept" && !signal?.aborted) {
      this.discardRecords(op, hash);
      return { ok: true, channel: "dialog", opHash: hash, ...(controls?.extras && Object.keys(controls.extras).length ? { adjust: controls.extras } : {}) };
    }
    if (answer === "decline") {
      this.declinedAt.push(now);
      this.discardRecords(op, hash);
      return refuse("approval_declined", `The user declined ${op.tool}. Nothing was changed. ${NO_RETRY}`);
    }
    if (answer === "gaveup") {
      this.declinedAt.push(now);
      return refuse("approval_required", `${op.tool} was not run: the approval dialog closed after waiting without an answer. Nothing was changed. Tell the user, and call ${op.tool} again only if the user asks you to; that opens the dialog again.`);
    }
    if (answer === "aborted" || signal?.aborted) {
      this.declinedAt.push(now);
      return refuse("approval_unavailable", `${op.tool} was not run: the request was cancelled while the approval dialog was open. Nothing was changed. ${NO_RETRY}`);
    }
    // A dialog that never appeared costs the user nothing, so it does not count; one we had to kill may have been on screen.
    if (answer === "timeout") this.declinedAt.push(now);
    this.rememberFallback(hash);
    return undefined;
  }

  /** Writes (or reuses) a pending record and returns the refusal that tells the model what the user must do; undefined when there is no usable store. */
  private requestInStore(op: Operation, hash: string, summary: string, preface: string, refuse: (c: "approval_required" | "approval_unavailable", m: string) => ApprovalResult): ApprovalResult | undefined {
    const store = this.init.store;
    if (!store) return undefined;
    try {
      // fresh: an approval that is already sitting in the store (given earlier, never used) must not answer a question that was just asked now
      const req = store.request({ tool: op.tool, opHash: hash, summary, fresh: true });
      return refuse("approval_required", `${describeOperation(op)} ${preface} ${op.tool} needs the user's approval. Tell the user to run ${TERMINAL_HOW(req.code)} in a terminal (this needs Node.js to be installed) and answer yes there; then call ${op.tool} again with exactly the same arguments. The code is only an identifier. It expires in ${Math.max(1, Math.round((req.expiresAt - this.now()) / 60_000))} minute(s).`);
    } catch (err) {
      this.init.onWarning?.(`approval store failed: ${err instanceof Error ? err.message : String(err)}`);
      if (err instanceof ApprovalStoreRefusal) return refuse("approval_unavailable", `${op.tool} was not run: ${err.message}. Nothing was changed. Tell the user.`);
      return undefined;
    }
  }

  /** After a dialog decision, no terminal record for the same operation may stay usable. Best effort; never creates the store. */
  private discardRecords(op: Operation, hash: string): void {
    try { ("storeIfPresent" in this.init ? this.init.storeIfPresent : this.init.store)?.discard?.({ tool: op.tool, opHash: hash }); }
    catch (err) { this.init.onWarning?.(`approval store cleanup failed: ${err instanceof Error ? err.message : String(err)}`); }
    this.terminalFallback.delete(hash);
  }

  private async ask(elicit: Elicit, summary: string, signal?: AbortSignal): Promise<ElicitResult> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<ElicitResult>((resolve) => { timer = setTimeout(() => resolve("error"), this.timeoutMs); timer.unref?.(); });
    try {
      const r = await Promise.race([Promise.resolve().then(() => elicit(summary, signal)).catch((): ElicitResult => "error"), timeout]);
      return r === "accept" || r === "decline" || r === "cancel" ? r : "error";
    } finally {
      clearTimeout(timer);
    }
  }
}
