#!/usr/bin/env node

/**
 * Companion CLI for proton-drive-mcp.
 * Provides a human-friendly interface to the same DriveService used by the MCP server.
 *
 * Usage: proton-drive-cli <command> [args]
 * Run with --help (or see usage() below) for the full command list.
 */

import {
  DriveService,
  type FileConflictStrategy,
  type FolderConflictStrategy,
  type FileDownloadConflictStrategy,
  type FolderDownloadConflictStrategy,
  type PhotoUploadConflictStrategy,
  type PhotoDownloadConflictStrategy,
} from "./services/drive.js";
import { DriveCliError, DriveCliNotFoundError, DriveNotAuthenticatedError, DriveParseError } from "./utils/errors.js";
import { checkCliAvailable, cliLaunchError } from "./utils/subprocess.js";
import { runDoctor, formatDoctor } from "./utils/doctor.js";
import { runInit } from "./utils/init.js";
import { buildEntry, defaultConfigPath, isDirectory, planPinnedEntry, resolveDriveCli, writeEntry, SERVER_KEY } from "./utils/claudeConfig.js";
import { syncPlan, planBulkMove, planBulkTrash, loadListing, foldersToList, type Direction, type Compare } from "./services/plan.js";
import { invalidatePaths } from "./services/walk.js";
import { indexStatus, deleteIndex } from "./services/walkIndex.js";
import { deleteChangeSnapshots } from "./services/changes.js";
import { clearContentIndex } from "./services/contentIndex.js";
import { resolve } from "node:path";
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createInterface } from "node:readline";
import { createApprovalStore, resolveApprovalDir, type ApprovalStore } from "./utils/approvalStore.js";
import { driveSearch, driveTree } from "./services/find.js";
import { readDriveContent } from "./services/content.js";
import { driveUsage, driveFindDuplicates, driveSharingAudit } from "./services/analytics.js";
import { runCheckup } from "./services/cleanupRun.js";
import { CHECKUP_FINDINGS, type CheckupFinding, type CheckupFindingSummary, type CheckupPage, type CheckupSummary } from "./services/checkup.js";
import { openUndoJournal, type JournalOpen } from "./services/undoRecord.js";
import { planUndo, applyUndo, UndoError, type UndoDrive, type UndoPlanResult } from "./services/undo.js";
import { parseRemoteRoots, pathInRoots } from "./utils/remoteroots.js";
import { validateRemotePath, validateRemotePathList, validateLocalPath, validateDownloadTarget, validateEmail, validateMessage, validateName, validateFlagValue, validateTrashPath } from "./utils/validation.js";

const drive = new DriveService();
const args = process.argv.slice(2);
const jsonMode = args.includes("--json");

function usage() {
  console.log(`
proton-drive-cli — Proton Drive companion CLI

Commands:
  auth status                              Check authentication status (probes /my-files)
  auth logout                              Log out
  version                                  Show CLI/SDK version
  list <path>                              List files at path
  info <path> [--verbose]                  Show node metadata (--verbose = raw CLI node)
  read <path> [--max-chars N] [--offset N] Text of a Drive file (text/code, .docx, text .pdf; max 10 MB), paged
  tree [path] [--depth N] [--limit N] [--folders-only] [--refresh]
                                           Folder overview with per-folder counts and sizes (default /my-files, depth 2)
  search [path] [--query S] [--glob G] [--type file|folder] [--media-type P] [--ext pdf,docx]
         [--min-size B] [--max-size B] [--after DATE] [--before DATE] [--sort name|size|mtime]
         [--limit N] [--offset N] [--refresh]
                                           Find files/folders under path (default /my-files) in one walk
  mkdir <path> [--parents]                 Create a new folder (--parents: missing parents too)
  upload <local> <remote> [--file-conflict X] [--folder-conflict X] [--skip-thumbnails] [--confirm]
                                           Upload file/folder (files: skip/create-new-revision/rename/replace; folders: skip/merge/rename/replace;
                                           'replace' trashes the existing remote item and needs --confirm)
  download <remote> <local> [--file-conflict X] [--folder-conflict X] [--confirm]
                                           Download file/folder (files: skip/rename/remove; folders: skip/merge/rename/remove;
                                           'remove' deletes the existing LOCAL item and needs --confirm)
  rename <path> <new-name>                 Rename in place, no move
  move <src> <dst>                         Move and/or rename
  delete <path>|--uid <uid> --confirm      Delete a file/folder already in trash, permanently
  share status <path>                      Show sharing info
  share audit [path] [--refresh]           Audit public links, invitees and risk flags under a path (default /my-files)
  share invite <path> <email> <role>       Invite user (viewer/editor/admin)
  share revoke <path> <email>              Revoke one user's access
  share remove-all <path> --confirm        Remove everyone's access + pending invitations
  share set-url <path> [--role] [--password] [--expiration] [--reset-settings]
                                           Create/update public link; --reset-settings drops a password/expiration not passed again
  share remove-url <path>                  Remove public link
  share leave <path>                       Leave a folder shared with you
  copy <src> <dst-parent-folder> [--name N]  Copy file/folder into a folder (optionally under a new name)
  trash <path>                             Move to trash
  sync-plan <local> <remote> [--direction up|down|both] [--compare size-mtime|sha1] [--ignore g1,g2] [--limit N]
                                           Read-only diff of a local folder vs a Drive folder (nothing transferred)
  bulk-move <dst-folder> <src>... [--confirm]  Move many items into an existing folder; without --confirm prints the plan only
  bulk-trash <path>... [--confirm]         Trash many items; without --confirm prints the plan only
  trash list                               List trash contents
  usage [path] [--top N] [--older-than DAYS] [--refresh]
                                           Storage analytics: totals, largest files/folders, breakdowns, trash (sum of file sizes, not the quota)
  duplicates [path] [--min-size B] [--verify] [--max-verify-bytes B] [--max-verify-total-bytes B] [--limit N] [--refresh]
                                           Likely duplicate files; --verify downloads and hashes candidates. Never deletes.
  checkup [path] [--finding <id>] [--no-sharing] [--refresh] [--limit N] [--offset N]
                                           Drive health check: score, findings (duplicates, empty-folders, large-old, public-links,
                                           outside-access, sensitive-exposed, trash). --finding lists that finding's items, paged. Read-only.
  undo [--list] [<id>] [--confirm]         Undo a recorded change (trash, move, rename). --list shows recent batches; without --confirm
                                           prints the plan only; --confirm applies exactly that plan (default id: newest not yet undone)
  trash empty --confirm                    Permanently delete all trash
  restore <path>|--uid <uid>               Restore from trash (uid from 'trash list')
  invitation list                          List pending invitations
  invitation accept <uid>                  Accept an invitation
  invitation reject <uid>                  Reject an invitation
  album list                               List all photo albums
  album create <name>                      Create a new album
  album update <path> [--name] [--cover-photo-uid]  Rename/update album cover
  album delete <path> --confirm [--force] [--save]  Delete an album
  album photos <path> [--load-details]     List photos in an album
  album add-photo <album> <photo>          Add a photo to an album
  album remove-photo <album> <photo>       Remove a photo from an album
  photo timeline [--load-details]          List photos in your timeline
  photo download <photo>... <local> [--conflict X] [--confirm]  Download photos (skip/rename/remove; 'remove' needs --confirm)
  photo upload <local>... [--conflict X]   Upload photos to your library (skip/rename)

  index status                             Persistent walk index (PROTON_DRIVE_INDEX=1): enabled?, path, size, age, entries
  index clear                              Delete the saved index file (plaintext names/paths of your drive), the change snapshots and the encrypted content index

  approvals                                List pending/approved out-of-band approvals (code, tool, status, expires in, first summary line)
  approve <code>                           Show the server's stored summary of a refused operation and approve it after you type 'yes'
                                           (needs an interactive terminal)
  deny <code>                              Discard a pending or approved approval

  doctor [--config <path>]                 Read-only diagnostics: Node, proton-drive CLI, auth, sync path, Claude Desktop config
                                           (exit 1 if any check fails)
  init [--config <path>] [--write]         First-run helper (also: npx -y proton-drive-mcp init): runs the doctor checks, prints the Claude
                                           Desktop and Claude Code config; --write adds the npx entry to the Desktop config (timestamped
                                           backup first, dry run by default, other servers untouched)
  setup-claude-desktop [--config <path>] [--sync-path <dir>] [--write]
                                           Print the Claude Desktop entry for this server (dry run); --write adds it to the
                                           config (timestamped backup first). Restart Claude Desktop afterwards.

Flags:
  --json                                   Machine-readable JSON output (one line)
`);
}

function requirePath(value: string | undefined, usage: string): string {
  if (!value) { console.error(`Usage: ${usage}`); process.exit(1); }
  try { return validateRemotePath(value); }
  catch (e) { console.error(e instanceof Error ? e.message : String(e)); process.exit(1); }
  return "" as never; // unreachable; process.exit(1) above always terminates
}

function pathOrRoot(value: string | undefined): string {
  return value ? requirePath(value, "<command> [path]") : "/my-files";
}

function intFlag(flag: string): number | undefined {
  const v = getFlag(flag);
  if (v === undefined) return undefined;
  if (!/^\d+$/.test(v)) { console.error(`${flag} must be a non-negative integer`); process.exit(1); }
  return Number(v);
}

function requireEmail(value: string): string {
  try { return validateEmail(value); }
  catch (e) { console.error(e instanceof Error ? e.message : String(e)); process.exit(1); }
  return "" as never; // unreachable; process.exit(1) above always terminates
}

// Every flag each command takes; a trailing "=" marks one whose value is the next argument. --json is accepted everywhere.
// A "command subcommand" key wins over the bare command.
const COMMAND_FLAGS: Record<string, string> = {
  auth: "", version: "", list: "", info: "--verbose", read: "--max-chars= --offset=",
  tree: "--depth= --limit= --folders-only --refresh",
  search: "--query= --glob= --type= --media-type= --ext= --min-size= --max-size= --after= --before= --sort= --limit= --offset= --refresh",
  mkdir: "--parents", upload: "--file-conflict= --folder-conflict= --skip-thumbnails --confirm", download: "--file-conflict= --folder-conflict= --confirm",
  rename: "", move: "", delete: "--uid= --confirm", copy: "--name=", restore: "--uid=",
  share: "", "share audit": "--refresh", "share invite": "--message=", "share remove-all": "--confirm", "share set-url": "--role= --password= --expiration= --reset-settings",
  trash: "", "trash empty": "--confirm", "bulk-move": "--confirm", "bulk-trash": "--confirm",
  "sync-plan": "--direction= --compare= --ignore= --limit=", usage: "--top= --older-than= --refresh",
  duplicates: "--min-size= --verify --max-verify-bytes= --max-verify-total-bytes= --limit= --refresh",
  checkup: "--finding= --no-sharing --refresh --limit= --offset=", undo: "--list --confirm", invitation: "",
  album: "", "album update": "--name= --cover-photo-uid=", "album delete": "--confirm --force --save", "album photos": "--load-details",
  photo: "", "photo timeline": "--load-details", "photo download": "--conflict= --confirm", "photo upload": "--conflict=",
  index: "", approvals: "", approve: "", deny: "", doctor: "--config=", init: "--config= --write",
  "setup-claude-desktop": "--config= --sync-path= --write",
};
// How many arguments each command takes besides flags. Not listed: commands that take a list (bulk-move, bulk-trash,
// photo download/upload) and groups whose unknown subcommand run() reports.
const COMMAND_ARGS: Record<string, number> = {
  "auth status": 0, "auth logout": 0, version: 0, list: 1, info: 1, read: 1, tree: 1, search: 1, mkdir: 1, upload: 2, download: 2,
  rename: 2, move: 2, delete: 1, copy: 2, restore: 1,
  "share status": 1, "share audit": 1, "share invite": 3, "share revoke": 2, "share remove-all": 1, "share set-url": 1,
  "share remove-url": 1, "share leave": 1,
  trash: 1, "trash list": 0, "trash ls": 0, "trash empty": 0, "sync-plan": 2, usage: 1, duplicates: 1, checkup: 1, undo: 1,
  "invitation list": 0, "invitation ls": 0, "invitation accept": 1, "invitation reject": 1,
  "album list": 0, "album ls": 0, "album create": 1, "album update": 1, "album delete": 1, "album photos": 1,
  "album add-photo": 2, "album remove-photo": 2, "photo timeline": 0,
  "index status": 0, "index clear": 0, approvals: 0, approve: 1, deny: 1, doctor: 0, init: 0, "setup-claude-desktop": 0,
};
/** Anything starting with "-", and a word behind a typographic dash (what autocorrect makes of "--password"). */
const LOOKS_LIKE_FLAG = /^-|^[\p{Pd}\u2212]+[a-z][a-z0-9-]*$/iu;

/**
 * The command and its arguments in order (`words`, wherever the flags and their values stand among them), or why the
 * arguments are refused. Flags are matched as whole arguments, so anything else that looks like one (a typo, "-password",
 * "--password=x") would be ignored and the command would run without it; so would an argument too many ("password x").
 * Nothing from a refused argument is repeated: it may hold a password.
 */
function scanArgs(argv: string[]): { words: string[]; problem?: string } {
  const words = argv.filter((a) => a !== "--json");
  const refuse = (problem: string) => ({ words, problem });
  const joined = argv.findIndex((a) => a.startsWith("--") && a.includes("="));
  if (joined !== -1) {
    return refuse(`Argument ${joined + 1} uses the --flag=value form, which is not supported. Write the flag and its value as two arguments: --flag value. Nothing was done.`);
  }
  const [cmd, sub] = words;
  if (cmd === undefined || cmd === "--help" || cmd === "-h") return { words };
  if (LOOKS_LIKE_FLAG.test(cmd)) return refuse("The command must come before its flags (see proton-drive-cli --help). Nothing was done.");
  const key = [`${cmd} ${sub}`, cmd].find((k) => Object.hasOwn(COMMAND_FLAGS, k));
  if (key === undefined) return { words }; // an unknown command is reported by run()
  const flags = COMMAND_FLAGS[key].split(" ").filter(Boolean);
  const at: number[] = []; // positions of the words in argv
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--json") continue;
    if (!LOOKS_LIKE_FLAG.test(a)) { at.push(i); continue; }
    if (flags.includes(a)) continue;
    if (flags.includes(`${a}=`)) {
      // Its value is skipped, whatever it starts with; a missing or empty one is reported by getFlag.
      if (argv[i + 1] !== undefined && !argv[i + 1].startsWith("--")) i++;
      continue;
    }
    const known = [...flags.map((f) => f.replace("=", "")), "--json"].join(", ");
    return refuse(`Argument ${i + 1} is not a flag of '${key}' (its flags: ${known}). Nothing was done.`);
  }
  const found = at.map((i) => argv[i]);
  const form = [`${found[0]} ${found[1]}`, found[0]].find((k) => Object.hasOwn(COMMAND_ARGS, k));
  if (form !== undefined) {
    const max = COMMAND_ARGS[form];
    const extra = at[form.split(" ").length + max];
    if (extra !== undefined) {
      return refuse(`Argument ${extra + 1} is one too many: '${form}' takes ${max ? `at most ${max}` : "none"} besides its flags (flags start with --). Nothing was done.`);
    }
  }
  return { words: found };
}

/** Why these arguments are refused, or undefined. */
export function flagProblem(argv: string[]): string | undefined {
  return scanArgs(argv).problem;
}

function getFlag(flag: string): string | undefined {
  const idx = args.indexOf(flag);
  if (idx === -1) return undefined;
  // An empty value counts as missing: `--password "$UNSET"` must not make an unprotected link.
  if (!args[idx + 1] || args[idx + 1].startsWith("--")) {
    console.error(`${flag} requires a value`);
    process.exit(1);
  }
  return args[idx + 1];
}

function numFlag(flag: string): number | undefined {
  const v = getFlag(flag);
  if (v === undefined) return undefined;
  if (!/^\d+$/.test(v)) { console.error(`${flag} must be a non-negative integer`); process.exit(1); }
  return Number(v);
}

function numFlags(...names: string[]): Record<string, number | undefined> {
  return Object.fromEntries(names.map((n) => [n, numFlag(`--${n}`)]));
}

function print(data: unknown) {
  console.log(jsonMode ? JSON.stringify(data) : JSON.stringify(data, null, 2));
}

/** A successful change: the sentence, or one JSON object with --json. */
function done(message: string) {
  console.log(jsonMode ? JSON.stringify({ ok: true, message }) : message);
}

/** Exit status of a change that was sent but not confirmed: neither success (0) nor a known failure (1). */
const EXIT_UNVERIFIED = 3;

/** A change the CLI did not confirm: says so, and claims no success. */
function unverified(message: string) {
  console.log(jsonMode ? JSON.stringify({ outcomeUnverified: true, message }) : message);
  process.exitCode = EXIT_UNVERIFIED;
}

/** Prints a transfer summary; any failed item makes the exit status 1, so scripts do not read it as a full success. */
function printTransfer(summary: { failed?: number; failedItems?: number; outcomeUnverified?: true }) {
  print(summary);
  if (summary.outcomeUnverified) process.exitCode = EXIT_UNVERIFIED;
  else if ((summary.failed ?? summary.failedItems ?? 0) > 0) process.exitCode = 1;
}

export interface ApproveIO {
  stdin: NodeJS.ReadableStream;
  stdout: { write(s: string): unknown };
  stderr: { write(s: string): unknown };
  isTTY: boolean;
}

/** Interactive approval: returns the process exit code. Approves only after a typed `yes` on a real terminal. */
export async function approveInteractive(store: ApprovalStore, codeIn: string | undefined, io: ApproveIO): Promise<number> {
  if (!codeIn) { io.stderr.write("Usage: approve <code>\n"); return 1; }
  if (!io.isTTY) {
    io.stderr.write("Refusing to approve: this command needs an interactive terminal (stdin and stdout must be a TTY). Run it yourself in a terminal; nothing was approved.\n");
    return 1;
  }
  let rec;
  try { rec = store.get(codeIn); } catch (e) { io.stderr.write(`${e instanceof Error ? e.message : String(e)}\n`); return 1; }
  if (!rec) { io.stderr.write(`No approval ${codeIn.trim().toUpperCase()}: unknown, expired, denied or already used.\n`); return 1; }
  if (rec.status !== "pending") { io.stderr.write(`Approval ${rec.code} is already approved; the next identical call can use it.\n`); return 1; }
  io.stdout.write(`\nApproval ${rec.code} for ${rec.tool}\n\n${rec.summary}\n\n`);
  io.stdout.write("Type 'yes' to approve this operation (anything else aborts): ");
  const rl = createInterface({ input: io.stdin });
  const answer = await new Promise<string>((res) => {
    rl.once("line", (l) => res(l));
    rl.once("close", () => res(""));
  });
  rl.close();
  if (answer.trim() !== "yes") { io.stdout.write("\nAborted. Nothing was approved.\n"); return 1; }
  try {
    const done = store.approve(rec.code);
    io.stdout.write(`\nApproved ${done.code}. It is valid for ${Math.max(1, Math.round((done.expiresAt - Date.now()) / 60000))} minutes; ask the assistant to call again with the same arguments.\n`);
    return 0;
  } catch (e) {
    io.stderr.write(`${e instanceof Error ? e.message : String(e)}\n`);
    return 1;
  }
}

function listApprovals(store: ApprovalStore) {
  const now = Date.now();
  const rows = store.list().map((r) => ({
    code: r.code,
    tool: r.tool,
    status: r.status,
    expiresInSeconds: Math.max(0, Math.round((r.expiresAt - now) / 1000)),
    summary: r.summary.split("\n")[0] ?? "",
  }));
  if (jsonMode) { console.log(JSON.stringify(rows)); return; }
  if (rows.length === 0) { console.log("No pending approvals."); return; }
  for (const r of rows) console.log(`${r.code}  ${r.status.padEnd(8)}  ${r.tool}  expires in ${Math.floor(r.expiresInSeconds / 60)}m${String(r.expiresInSeconds % 60).padStart(2, "0")}s  ${r.summary}`);
}

function fmtBytes(n: number | undefined): string {
  if (n === undefined) return "?";
  const u = ["B", "KB", "MB", "GB", "TB"];
  let i = 0, v = n;
  while (v >= 1024 && i < u.length - 1) { v /= 1024; i++; }
  return `${i === 0 ? v : v.toFixed(1)} ${u[i]}`;
}

function findingLine(f: CheckupFindingSummary): string[] {
  const size = f.bytes !== undefined ? `, ${fmtBytes(f.bytes)}` : "";
  const fix = f.fix === "drive_cleanup" ? `fix: ask the assistant (drive_cleanup)${f.fixableCount !== undefined ? `, ${f.fixableCount} fixable` : ""}` : f.fix === "manual" ? "fix: manual" : "";
  const lines = [`  [${f.severity}] ${f.id.padEnd(18)} ${String(f.count).padStart(5)}${size}${fix ? `  (${fix})` : ""}`];
  for (const s of f.samples.slice(0, 3)) lines.push(`        ${s}`);
  return lines;
}

/** Readable text for a drive_checkup summary or one finding page. */
export function formatCheckup(data: CheckupSummary | (CheckupPage & { path: string; caveats?: string[] })): string {
  const out: string[] = [];
  if ("findings" in data) {
    const sc = data.scanned;
    out.push(`Drive checkup of ${data.path}: score ${data.score}/100`);
    out.push(`Scanned ${sc.files} files, ${sc.folders} folders, ${fmtBytes(sc.bytes)}${sc.complete ? "" : " (incomplete)"}${sc.partial ? " (partial: run again in a minute)" : ""}`);
    out.push("");
    for (const f of data.findings) out.push(...findingLine(f));
    out.push(`  trash: ${data.trash.count} items, ${fmtBytes(data.trash.bytes)}`);
  } else {
    out.push(`${data.finding} in ${data.path}: ${data.total} total, showing ${data.items.length} from offset ${data.offset}`);
    for (const it of data.items) out.push(`  ${it.path}${typeof it.size === "number" ? `  (${fmtBytes(it.size)})` : ""}`);
    if (data.nextOffset !== undefined) out.push(`More: --offset ${data.nextOffset}`);
    if (data.note) out.push(data.note);
  }
  for (const c of data.caveats ?? []) out.push(`Note: ${c}`);
  return out.join("\n");
}

async function checkupCommand(sub: string | undefined) {
  const finding = getFlag("--finding");
  if (finding !== undefined && !(CHECKUP_FINDINGS as readonly string[]).includes(finding)) {
    console.error(`--finding must be one of: ${CHECKUP_FINDINGS.join(", ")}`);
    process.exit(1);
  }
  const data = await runCheckup(drive, {
    path: pathOrRoot(sub),
    finding: finding as CheckupFinding | undefined,
    limit: intFlag("--limit"),
    offset: intFlag("--offset"),
    sharing: !args.includes("--no-sharing"),
    refresh: args.includes("--refresh"),
    skipTrash: parseRemoteRoots(process.env.PROTON_DRIVE_REMOTE_ROOTS) !== null,
  });
  if (jsonMode) console.log(JSON.stringify(data));
  else console.log(formatCheckup(data as CheckupSummary));
}

export interface UndoIO { stdout: { write(s: string): unknown }; stderr: { write(s: string): unknown } }

function formatUndoPlan(p: UndoPlanResult): string {
  const out = [`Undo plan for ${p.id}: ${p.tool} (${p.kind}), ${p.when}, status ${p.status}`];
  if (p.restore.length) out.push(`Would restore from trash (${p.restore.length}):`, ...p.restore.map((x) => `  ${x}`));
  if (p.moveBack.length) out.push(`Would move back (${p.moveBack.length}):`, ...p.moveBack.map((x) => `  ${x}`));
  const skipped = p.items.filter((i) => !i.restorable);
  if (skipped.length) out.push(`Cannot restore (${skipped.length}):`, ...skipped.map((i) => `  ${i.path}: ${i.reason ?? "not restorable"}`));
  out.push(`Restorable: ${p.restorableCount} of ${p.items.length}`);
  return out.join("\n");
}

/**
 * `undo [--list] [<id>] [--confirm]`; returns the exit code. The CLI is a human tool outside the guard layer, so --confirm is the approval
 * (as for bulk-trash). With --confirm the plan is printed, then applied with the fingerprint of that printed plan: applyUndo re-plans and
 * refuses when anything differs.
 */
export async function undoCommand(
  d: UndoDrive, jo: JournalOpen, o: { list: boolean; id?: string; confirm: boolean; json: boolean; isPathAllowed?: (p: string) => boolean }, io: UndoIO,
): Promise<number> {
  if (!jo.journal) { io.stderr.write(`${jo.reason}\n`); return 1; }
  const journal = jo.journal;
  try {
    if (o.list) {
      const r = await planUndo(d, journal, { action: "list" });
      if (o.json) io.stdout.write(`${JSON.stringify(r)}\n`);
      else if (r.batches.length === 0) io.stdout.write("No recorded batches.\n");
      else for (const b of r.batches) io.stdout.write(`${b.id}  ${b.when}  ${b.tool}  ${b.kind}  ${b.items} item(s)  ${b.status}\n`);
      return 0;
    }
    const plan = await planUndo(d, journal, { action: "plan", id: o.id, isPathAllowed: o.isPathAllowed });
    if (!o.confirm) {
      io.stdout.write(o.json ? `${JSON.stringify({ applied: false, ...plan })}\n` : `${formatUndoPlan(plan)}\n`);
      io.stderr.write("Plan only. Pass --confirm to apply.\n");
      return 0;
    }
    if (!o.json) io.stdout.write(`${formatUndoPlan(plan)}\n`);
    const result = await applyUndo(d, journal, { id: plan.id, expectedFingerprint: plan.fingerprint, isPathAllowed: o.isPathAllowed });
    if (o.json) io.stdout.write(`${JSON.stringify({ applied: true, plan, result })}\n`);
    else {
      io.stdout.write(`Undone ${result.undone} item(s)${result.alreadyInPlace ? `, ${result.alreadyInPlace} already in place` : ""}; batch ${result.id} is now ${result.status}.\n`);
      for (const f of result.failed) io.stdout.write(`  not restored: ${f.path}: ${f.reason}\n`);
      for (const f of result.unknown) io.stdout.write(`  unknown: ${f.path}: ${f.reason}\n`);
    }
    return result.status === "undone" ? 0 : 1;
  } catch (e) {
    io.stderr.write(`${e instanceof UndoError || e instanceof Error ? e.message : String(e)}\n`);
    return 1;
  }
}

function setupClaudeDesktop() {
  const configPath = resolve(getFlag("--config") ?? defaultConfigPath());
  const rawSync = getFlag("--sync-path");
  const cliPath = resolveDriveCli();
  if (!cliPath) {
    console.error(`Error: ${cliLaunchError().message}`);
    process.exit(1);
  }
  const syncPath = rawSync !== undefined ? resolve(rawSync) : undefined;
  if (syncPath && !isDirectory(syncPath)) {
    console.error(`Error: --sync-path ${syncPath} is not an existing directory.`);
    process.exit(1);
  }
  const fresh = buildEntry(cliPath, syncPath);
  const plan = planPinnedEntry(configPath, fresh);
  if (plan.otherKeys.length) {
    const names = plan.otherKeys.map((k) => `"${k}"`).join(", ");
    console.error(`Not changed: this server is already registered under ${names} in ${configPath}. A second entry would start a second copy without that entry's restrictions (mode, roots). Keep one entry only, under the name "${SERVER_KEY}" with the settings you want, then re-run.`);
    process.exit(1);
  }
  // Only the values this command sets are printed: an existing entry's env can hold private values.
  const shown = JSON.stringify({ mcpServers: { [SERVER_KEY]: fresh } }, null, 2);
  const kept = [
    plan.preservedEnvKeys.length ? `env ${plan.preservedEnvKeys.join(", ")}` : "",
    plan.preservedFields.length ? `field(s) ${plan.preservedFields.join(", ")}` : "",
  ].filter(Boolean).join("; ");
  const keptLine = kept ? `\nKept from the existing entry (values not shown): ${kept}.` : "";
  if (!args.includes("--write")) {
    console.log(`Dry run: nothing changed. Would set this in ${configPath}:\n${shown}${keptLine}\nRe-run with --write to apply.`);
    return;
  }
  const backup = writeEntry(configPath, plan.entry);
  console.log(`Wrote ${SERVER_KEY} to ${configPath}${backup ? ` (backup: ${backup})` : ""}.\n${shown}${keptLine}\nFully quit and restart Claude Desktop for the change to take effect.`);
}

async function run() {
  // Flags and their values are not positional, so their place among the arguments does not matter.
  const { words, problem } = scanArgs(args);
  const [cmd, sub, ...rest] = words;

  if (problem) {
    console.error(problem);
    process.exit(1);
  }

  // Invoked with no arguments: start the MCP server.
  // This supports Glama/Docker environments that run `node dist/cli.js` with no args.
  if (!cmd) {
    const { main } = await import("./index.js");
    await main();
    return;
  }

  if (cmd === "--help" || cmd === "-h") {
    usage();
    return;
  }

  if (cmd === "doctor") {
    const result = await runDoctor(getFlag("--config"));
    console.log(jsonMode ? JSON.stringify(result) : formatDoctor(result));
    process.exitCode = result.ok ? 0 : 1;
    return;
  }

  if (cmd === "setup-claude-desktop") {
    setupClaudeDesktop();
    return;
  }

  if (cmd === "init") {
    const result = await runInit({ configPath: resolve(getFlag("--config") ?? defaultConfigPath()), write: args.includes("--write") });
    console.log(jsonMode ? JSON.stringify({ ...result.json, ok: result.ok }) : result.text);
    process.exitCode = result.ok ? 0 : 1;
    return;
  }

  // Local file only: no account, no CLI binary needed.
  if (cmd === "index") {
    if (sub === "status") print(indexStatus());
    else if (sub === "clear") {
      const c = await clearContentIndex();
      print({ ...deleteIndex(), changeSnapshotsDeleted: deleteChangeSnapshots(), contentIndexDeleted: c.deleted, contentKeyRemoved: c.keyRemoved, contentIndexNote: c.note });
    }
    else { console.error("Usage: index status|clear"); process.exit(1); }
    return;
  }

  // Local files only: no account, no CLI binary needed.
  if (cmd === "approvals" || cmd === "approve" || cmd === "deny") {
    const store = createApprovalStore({ dir: resolveApprovalDir() });
    if (cmd === "approvals") listApprovals(store);
    else if (cmd === "approve") {
      process.exitCode = await approveInteractive(store, sub, {
        stdin: process.stdin, stdout: process.stdout, stderr: process.stderr,
        isTTY: Boolean(process.stdin.isTTY && process.stdout.isTTY),
      });
    } else {
      if (!sub) { console.error("Usage: deny <code>"); process.exit(1); }
      if (store.deny(sub)) console.log(`Denied ${sub.trim().toUpperCase()}.`);
      else { console.error(`No approval ${sub.trim().toUpperCase()}: unknown or already used.`); process.exit(1); }
    }
    return;
  }

  const cliCheck = await checkCliAvailable();
  if (!cliCheck.available) {
    const msg = `Error: ${cliLaunchError().message}`;
    console.error(msg);
    process.exit(1);
  }

  switch (cmd) {
    case "auth":
      if (sub === "status") {
        print(await drive.authStatus());
      } else if (sub === "logout") {
        await drive.authLogout();
        done("Logged out.");
      } else {
        console.error(`Unknown auth subcommand: ${sub}`);
        process.exit(1);
      }
      break;

    case "version":
      print(await drive.version());
      break;

    case "list":
      print(await drive.list(requirePath(sub, "list <path>")));
      break;

    case "tree":
      print(await driveTree(drive, { path: sub || undefined, ...numFlags("depth", "limit"), foldersOnly: args.includes("--folders-only") || undefined, refresh: args.includes("--refresh") || undefined }));
      break;

    case "search":
      print(await driveSearch(drive, {
        path: sub || undefined,
        query: getFlag("--query"), glob: getFlag("--glob"),
        type: getFlag("--type"), mediaType: getFlag("--media-type"),
        extensions: getFlag("--ext")?.split(","),
        ...numFlags("limit", "offset"),
        minSize: numFlag("--min-size"), maxSize: numFlag("--max-size"),
        modifiedAfter: getFlag("--after"), modifiedBefore: getFlag("--before"),
        sort: getFlag("--sort"), refresh: args.includes("--refresh") || undefined,
      }));
      break;

    case "info":
      print(await drive.info(requirePath(sub, "info <path> [--verbose]"), args.includes("--verbose")));
      break;

    case "read":
      print(await readDriveContent(drive, { path: requirePath(sub, "read <path> [--max-chars N] [--offset N]"), maxChars: intFlag("--max-chars"), offset: intFlag("--offset") }));
      break;

    case "upload": {
      const rawLocal = sub;
      if (!rawLocal) { console.error("Usage: upload <local> <remote> [--file-conflict X] [--folder-conflict X] [--skip-thumbnails]"); process.exit(1); }
      let local: string;
      try { local = validateLocalPath(rawLocal, { scan: true, upload: true }); }
      catch (e) { console.error(e instanceof Error ? e.message : String(e)); process.exit(1); return; }
      const remote = requirePath(rest[0], "upload <local> <remote>");
      const fileConflictRaw = getFlag("--file-conflict") ?? "skip";
      if (!["skip", "create-new-revision", "rename", "replace"].includes(fileConflictRaw)) {
        console.error(`Invalid --file-conflict value: ${fileConflictRaw}. Must be skip, create-new-revision, rename, or replace.`);
        process.exit(1);
      }
      const folderConflictRaw = getFlag("--folder-conflict") ?? "skip";
      if (!["skip", "merge", "rename", "replace"].includes(folderConflictRaw)) {
        console.error(`Invalid --folder-conflict value: ${folderConflictRaw}. Must be skip, merge, rename, or replace.`);
        process.exit(1);
      }
      if ((fileConflictRaw === "replace" || folderConflictRaw === "replace") && !args.includes("--confirm")) {
        console.error("Strategy 'replace' trashes the existing remote item.\nPass --confirm to proceed.");
        process.exit(1);
      }
      printTransfer(await drive.upload(
        local, remote,
        fileConflictRaw as FileConflictStrategy,
        folderConflictRaw as FolderConflictStrategy,
        args.includes("--skip-thumbnails")
      ));
      break;
    }

    case "download": {
      const remote = requirePath(sub, "download <remote> <local> [--file-conflict X] [--folder-conflict X]");
      const rawLocal2 = rest[0];
      if (!rawLocal2) { console.error("Usage: download <remote> <local>"); process.exit(1); return; }
      let local: string;
      try { local = validateDownloadTarget(rawLocal2, [remote]); }
      catch (e) { console.error(e instanceof Error ? e.message : String(e)); process.exit(1); return; }
      const fileConflictRaw = getFlag("--file-conflict") ?? "skip";
      if (!["skip", "rename", "remove"].includes(fileConflictRaw)) {
        console.error(`Invalid --file-conflict value: ${fileConflictRaw}. Must be skip, rename, or remove.`);
        process.exit(1);
      }
      const folderConflictRaw = getFlag("--folder-conflict") ?? "skip";
      if (!["skip", "merge", "rename", "remove"].includes(folderConflictRaw)) {
        console.error(`Invalid --folder-conflict value: ${folderConflictRaw}. Must be skip, merge, rename, or remove.`);
        process.exit(1);
      }
      if ((fileConflictRaw === "remove" || folderConflictRaw === "remove") && !args.includes("--confirm")) {
        console.error("Strategy 'remove' deletes the existing LOCAL file or folder before downloading.\nPass --confirm to proceed.");
        process.exit(1);
      }
      printTransfer(await drive.download(
        remote, local,
        fileConflictRaw as FileDownloadConflictStrategy,
        folderConflictRaw as FolderDownloadConflictStrategy
      ));
      break;
    }

    case "rename": {
      const renamePath = requirePath(sub, "rename <path> <new-name>");
      const rawNewName = rest[0];
      let newName: string;
      try { newName = validateName(rawNewName); }
      catch (e) { console.error(e instanceof Error ? e.message : String(e)); process.exit(1); return; }
      await drive.rename(renamePath, newName);
      done(`Renamed: ${renamePath} → ${newName}`);
      break;
    }

    case "move": {
      const src = requirePath(sub, "move <src> <dst>");
      const dst = requirePath(rest[0], "move <src> <dst>");
      await drive.move(src, dst);
      done("Moved.");
      break;
    }

    case "mkdir": {
      const mkdirPath = requirePath(sub, "mkdir <path> [--parents]");
      if (args.includes("--parents")) {
        const folders = await drive.missingFolders(mkdirPath);
        await drive.createFolders(folders);
        done(folders.length ? `Folders created: ${folders.join(", ")}` : `Folder already exists: ${mkdirPath}`);
      } else {
        await drive.mkdir(mkdirPath);
        done("Folder created.");
      }
      break;
    }

    case "delete": {
      const delUid = getFlag("--uid");
      const delPath = delUid && !sub ? undefined : requirePath(sub, "delete <path>|--uid <uid> --confirm");
      const delLabel = delPath ?? `uid ${delUid}`;
      // Before --confirm is asked for: a path outside the trash is never offered for confirmation.
      if (delPath !== undefined) validateTrashPath(delPath);
      if (!args.includes("--confirm")) {
        console.error(`This permanently deletes an item already in trash: ${delLabel}\nPass --confirm to proceed.`);
        process.exit(1);
      }
      if (await drive.delete(delPath, delUid)) done(`Deleted: ${delLabel}`);
      else unverified(`Delete of ${delLabel} was sent, but the CLI did not confirm it: the outcome is unverified. Check 'trash list' before relying on it or retrying.`);
      break;
    }

    case "share":
      if (sub === "status") {
        print(await drive.shareStatus(requirePath(rest[0], "share status <path>")));
      } else if (sub === "audit") {
        print(await driveSharingAudit(drive, { path: pathOrRoot(rest[0]), refresh: args.includes("--refresh") }));
      } else if (sub === "invite") {
        const [rawPath, rawEmail, role] = rest;
        if (!rawPath || !rawEmail || !role) {
          console.error("Usage: share invite <path> <email> <role>");
          process.exit(1);
        }
        if (!["viewer", "editor", "admin"].includes(role)) {
          console.error(`Invalid role: ${role}. Must be viewer, editor, or admin.`);
          process.exit(1);
        }
        const invitePath = requirePath(rawPath, "share invite <path> <email> <role>");
        const inviteEmail = requireEmail(rawEmail);
        const rawMessage = getFlag("--message");
        const message = rawMessage !== undefined ? validateMessage(rawMessage) : undefined;
        await drive.shareInvite(invitePath, inviteEmail, role as "viewer" | "editor" | "admin", message);
        done(`Invited ${inviteEmail} as ${role}.`);
      } else if (sub === "revoke") {
        const [rawPath, rawEmail] = rest;
        if (!rawPath || !rawEmail) { console.error("Usage: share revoke <path> <email>"); process.exit(1); }
        const revokePath = requirePath(rawPath, "share revoke <path> <email>");
        const revokeEmail = requireEmail(rawEmail);
        const { publicLink } = await drive.shareRevoke(revokePath, revokeEmail);
        done(`Revoked direct access for ${revokeEmail}.` + (publicLink ? " A public link is still active — remove it with: share remove-url <path>" : ""));
      } else if (sub === "remove-all") {
        const removeAllPath = requirePath(rest[0], "share remove-all <path> --confirm");
        if (!args.includes("--confirm")) {
          console.error(`This removes everyone's access to: ${removeAllPath}\nPass --confirm to proceed.`);
          process.exit(1);
        }
        const removeAll = await drive.shareRemoveAll(removeAllPath);
        done((removeAll.removed === 0
          ? `Nothing to remove: ${removeAllPath} has no members or pending invitations.`
          : `Removed all members and invitations (${removeAll.removed}) from: ${removeAllPath}`) +
          (removeAll.publicLink ? " A public link is still active — remove it with: share remove-url <path>" : ""));
      } else if (sub === "set-url") {
        const setUrlPath = requirePath(rest[0], "share set-url <path> [--role] [--password] [--expiration] [--reset-settings]");
        const roleFlag = getFlag("--role");
        let roleRaw = roleFlag ?? "viewer";
        if (!["viewer", "editor"].includes(roleRaw)) {
          console.error(`Invalid --role value: ${roleRaw}. Must be viewer or editor.`);
          process.exit(1);
        }
        const rawPassword = getFlag("--password");
        const rawExpiration = getFlag("--expiration");
        const password = rawPassword ? validateFlagValue(rawPassword, "password") : undefined;
        const expiration = rawExpiration ? validateFlagValue(rawExpiration, "expiration") : undefined;
        const checkLostSettings = (!password || !expiration) && !args.includes("--reset-settings");
        if (checkLostSettings || roleFlag === undefined) {
          // set-url replaces the link's settings, so whatever this call omits would be silently removed.
          const before = await drive.shareStatus(setUrlPath); // a failed read refuses too: unknown settings are not safe to overwrite
          if (checkLostSettings) {
            const lost = [!password && before.sharePasswordProtected ? "password" : "", !expiration && before.shareUrlExpiresAt ? `expiration (${before.shareUrlExpiresAt})` : ""].filter(Boolean);
            if (lost.length) {
              console.error(`share set-url refused: ${setUrlPath} already has a public link, and this call does not pass its ${lost.join(" and ")}, which would be REMOVED (set-url replaces all link settings). Nothing was changed. Pass ${lost.length > 1 ? "them" : "it"} again, or pass --reset-settings to drop ${lost.length > 1 ? "them" : "it"} on purpose.`);
              process.exit(1);
            }
          }
          // An omitted role keeps the existing link's role: it is never changed silently.
          if (roleFlag === undefined && (before.shareUrl !== undefined || before.sharePasswordProtected !== undefined)) {
            if (before.shareUrlRole !== "viewer" && before.shareUrlRole !== "editor") {
              console.error("This path already has a public link whose role could not be read, so it cannot be kept. Pass --role viewer or --role editor.");
              process.exit(1);
            }
            roleRaw = before.shareUrlRole;
          }
        }
        const link = await drive.shareSetUrl(setUrlPath, roleRaw as "viewer" | "editor", password, expiration);
        print(link);
        if (link.outcomeUnverified) process.exitCode = EXIT_UNVERIFIED;
      } else if (sub === "remove-url") {
        const removeUrlPath = requirePath(rest[0], "share remove-url <path>");
        await drive.shareRemoveUrl(removeUrlPath);
        done(`Public link removed: ${removeUrlPath}`);
      } else if (sub === "leave") {
        const leavePath = requirePath(rest[0], "share leave <path>");
        await drive.shareLeave(leavePath);
        done(`Left shared folder: ${leavePath}`);
      } else {
        console.error(`Unknown share subcommand: ${sub}`);
        process.exit(1);
      }
      break;

    case "usage":
      print(await driveUsage(drive, {
        path: pathOrRoot(sub),
        top: intFlag("--top"),
        olderThanDays: intFlag("--older-than"),
        refresh: args.includes("--refresh"),
      }));
      break;

    case "duplicates":
      print(await driveFindDuplicates(drive, {
        path: pathOrRoot(sub),
        minSize: intFlag("--min-size"),
        verify: args.includes("--verify"),
        maxVerifyBytes: intFlag("--max-verify-bytes"),
        maxVerifyTotalBytes: intFlag("--max-verify-total-bytes"),
        limit: intFlag("--limit"),
        refresh: args.includes("--refresh"),
      }));
      break;

    case "checkup":
      await checkupCommand(sub);
      break;

    case "undo": {
      const roots = parseRemoteRoots(process.env.PROTON_DRIVE_REMOTE_ROOTS);
      process.exitCode = await undoCommand(drive, await openUndoJournal(drive), {
        list: args.includes("--list"), id: sub, confirm: args.includes("--confirm"), json: jsonMode,
        isPathAllowed: roots ? (p) => pathInRoots(p, roots, true) : undefined,
      }, process);
      break;
    }

    case "trash":
      if (sub === "empty") {
        if (!args.includes("--confirm")) {
          console.error("This will permanently delete ALL trash contents.\nPass --confirm to proceed.");
          process.exit(1);
        }
        await drive.emptyTrash();
        done("Trash emptied.");
      } else if (sub === "list" || sub === "ls") {
        print(await drive.listTrash());
      } else if (sub) {
        await drive.trash(requirePath(sub, "trash <path>"));
        done("Moved to trash.");
      } else {
        console.error("Usage: trash <path> | trash list | trash empty");
        process.exit(1);
      }
      break;

    case "sync-plan": {
      const direction = getFlag("--direction"), compare = getFlag("--compare"), ignore = getFlag("--ignore"), limit = getFlag("--limit");
      if (direction !== undefined && !["up", "down", "both"].includes(direction)) { console.error("--direction must be up, down or both"); process.exit(1); }
      if (compare !== undefined && !["size-mtime", "sha1"].includes(compare)) { console.error("--compare must be size-mtime or sha1"); process.exit(1); }
      if (!sub || !rest[0]) { console.error("Usage: sync-plan <local> <remote> [--direction X] [--compare X] [--ignore g1,g2] [--limit N]"); process.exit(1); }
      print(await syncPlan(drive, {
        localPath: sub, drivePath: rest[0], direction: direction as Direction | undefined, compare: compare as Compare | undefined,
        ignore: ignore?.split(","), limit: limit !== undefined ? Number(limit) : undefined,
      }));
      break;
    }

    case "bulk-move": {
      const dst = requirePath(sub, "bulk-move <dst-folder> <src>... [--confirm]");
      const srcs = validateRemotePathList(rest, "sources");
      const plan = planBulkMove(srcs, dst, await loadListing(drive, foldersToList(srcs, dst)));
      if (!args.includes("--confirm") || plan.problems.length) {
        print({ applied: false, ...plan });
        if (plan.problems.length) process.exit(1);
        console.error("Plan only. Pass --confirm to apply.");
        break;
      }
      try { await drive.bulkMove(srcs, dst); } finally { invalidatePaths([dst, ...srcs]); }
      done(`Moved ${srcs.length} item(s) to ${dst}.`);
      break;
    }

    case "bulk-trash": {
      const paths = validateRemotePathList(sub === undefined ? rest : [sub, ...rest], "paths");
      const plan = planBulkTrash(paths, await loadListing(drive, foldersToList(paths)));
      if (!args.includes("--confirm") || plan.problems.length) {
        print({ applied: false, ...plan });
        if (plan.problems.length) process.exit(1);
        console.error("Plan only. Pass --confirm to apply.");
        break;
      }
      await drive.bulkTrash(paths); // invalidates its own paths
      done(`Moved ${paths.length} item(s) to trash.`);
      break;
    }

    case "restore": {
      const restoreUid = getFlag("--uid");
      const restorePath = restoreUid && !sub ? undefined : requirePath(sub, "restore <path>|--uid <uid>");
      await drive.restore(restorePath, restoreUid);
      done("Restored.");
      break;
    }

    case "copy": {
      const copySrc = requirePath(sub, "copy <src> <dst>");
      const copyDst = requirePath(rest[0], "copy <src> <dst>");
      const rawCopyName = getFlag("--name");
      let copyName: string | undefined;
      try { copyName = rawCopyName !== undefined ? validateName(rawCopyName) : undefined; }
      catch (e) { console.error(e instanceof Error ? e.message : String(e)); process.exit(1); return; }
      await drive.copy(copySrc, copyDst, copyName);
      done(`Copied: ${copySrc} → ${copyDst}${copyName ? ` as '${copyName}'` : ""}`);
      break;
    }

    case "invitation":
      if (sub === "list" || sub === "ls") {
        print(await drive.listInvitations());
      } else if (sub === "accept") {
        const rawAcceptUid = rest[0];
        if (!rawAcceptUid) { console.error("Usage: invitation accept <uid>"); process.exit(1); }
        let acceptUid: string;
        try { acceptUid = validateFlagValue(rawAcceptUid, "uid"); }
        catch (e) { console.error(e instanceof Error ? e.message : String(e)); process.exit(1); return; }
        await drive.invitationAccept(acceptUid);
        done("Invitation accepted.");
      } else if (sub === "reject") {
        const rawRejectUid = rest[0];
        if (!rawRejectUid) { console.error("Usage: invitation reject <uid>"); process.exit(1); }
        let rejectUid: string;
        try { rejectUid = validateFlagValue(rawRejectUid, "uid"); }
        catch (e) { console.error(e instanceof Error ? e.message : String(e)); process.exit(1); return; }
        await drive.invitationReject(rejectUid);
        done("Invitation rejected.");
      } else {
        console.error("Usage: invitation list | invitation accept <uid> | invitation reject <uid>");
        process.exit(1);
      }
      break;

    case "album":
      if (sub === "list" || sub === "ls") {
        print(await drive.listAlbums());
      } else if (sub === "create") {
        const rawAlbumName = rest[0];
        if (!rawAlbumName) { console.error("Usage: album create <name>"); process.exit(1); return; }
        let albumName: string;
        try { albumName = validateName(rawAlbumName); }
        catch (e) { console.error(e instanceof Error ? e.message : String(e)); process.exit(1); return; }
        await drive.createAlbum(albumName);
        done(`Album created: ${albumName}`);
      } else if (sub === "update") {
        const albumPath = requirePath(rest[0], "album update <path> [--name] [--cover-photo-uid]");
        const rawNewName = getFlag("--name");
        const rawCoverPhotoUid = getFlag("--cover-photo-uid");
        if (!rawNewName && !rawCoverPhotoUid) {
          console.error("Usage: album update <path> [--name <name>] [--cover-photo-uid <uid>] (at least one required)");
          process.exit(1);
          return;
        }
        let newName: string | undefined;
        let coverPhotoUid: string | undefined;
        try {
          newName = rawNewName ? validateName(rawNewName) : undefined;
          coverPhotoUid = rawCoverPhotoUid ? validateName(rawCoverPhotoUid) : undefined;
        } catch (e) { console.error(e instanceof Error ? e.message : String(e)); process.exit(1); return; }
        await drive.updateAlbum(albumPath, newName, coverPhotoUid);
        done(`Album updated: ${newName ? `/albums/${newName}` : albumPath}`);
      } else if (sub === "delete") {
        const albumPath = requirePath(rest[0], "album delete <path> [--force] [--save] --confirm");
        if (!args.includes("--confirm")) {
          console.error(`This will delete album: ${albumPath}\nPass --confirm to proceed.`);
          process.exit(1);
        }
        await drive.deleteAlbum(albumPath, args.includes("--force"), args.includes("--save"));
        done(`Album deleted: ${albumPath}`);
      } else if (sub === "photos") {
        const albumPath = requirePath(rest[0], "album photos <path>");
        print(await drive.listAlbumPhotos(albumPath, args.includes("--load-details")));
      } else if (sub === "add-photo") {
        const albumPath = requirePath(rest[0], "album add-photo <album-path> <photo-path>");
        const photoPath = requirePath(rest[1], "album add-photo <album-path> <photo-path>");
        await drive.addPhotoToAlbum(albumPath, photoPath);
        done(`Added ${photoPath} to ${albumPath}`);
      } else if (sub === "remove-photo") {
        const albumPath = requirePath(rest[0], "album remove-photo <album-path> <photo-path>");
        const photoPath = requirePath(rest[1], "album remove-photo <album-path> <photo-path>");
        await drive.removePhotoFromAlbum(albumPath, photoPath);
        done(`Removed ${photoPath} from ${albumPath}`);
      } else {
        console.error("Usage: album list | album create <name> | album update <path> | album delete <path> | album photos <path> | album add-photo <album> <photo> | album remove-photo <album> <photo>");
        process.exit(1);
      }
      break;

    case "photo": {
      const conflictRaw = getFlag("--conflict") ?? "skip";

      if (sub === "timeline") {
        print(await drive.photoTimeline(args.includes("--load-details")));
      } else if (sub === "download") {
        if (rest.length < 2) { console.error("Usage: photo download <photo>... <local-folder> [--conflict X]"); process.exit(1); return; }
        const localFolder = rest[rest.length - 1];
        const photoPaths = rest.slice(0, -1).map((p) => requirePath(p, "photo download <photo>... <local-folder>"));
        let localFolderValidated: string;
        try { localFolderValidated = validateDownloadTarget(localFolder, photoPaths); }
        catch (e) { console.error(e instanceof Error ? e.message : String(e)); process.exit(1); return; }
        if (!["skip", "rename", "remove"].includes(conflictRaw)) {
          console.error(`Invalid --conflict value: ${conflictRaw}. Must be skip, rename, or remove.`);
          process.exit(1);
        }
        if (conflictRaw === "remove" && !args.includes("--confirm")) {
          console.error("Strategy 'remove' deletes the existing LOCAL file before downloading.\nPass --confirm to proceed.");
          process.exit(1);
        }
        printTransfer(await drive.photoDownload(photoPaths, localFolderValidated, conflictRaw as PhotoDownloadConflictStrategy));
      } else if (sub === "upload") {
        if (rest.length === 0) { console.error("Usage: photo upload <local>... [--conflict X]"); process.exit(1); return; }
        const localPaths: string[] = [];
        for (const p of rest) {
          try { localPaths.push(validateLocalPath(p, { scan: true, upload: true })); }
          catch (e) { console.error(e instanceof Error ? e.message : String(e)); process.exit(1); return; }
        }
        if (!["skip", "rename"].includes(conflictRaw)) {
          console.error(`Invalid --conflict value: ${conflictRaw}. Must be skip or rename.`);
          process.exit(1);
        }
        printTransfer(await drive.photoUpload(localPaths, conflictRaw as PhotoUploadConflictStrategy));
      } else {
        console.error("Usage: photo timeline [--load-details] | photo download <photo>... <local> | photo upload <local>...");
        process.exit(1);
      }
      break;
    }

    default:
      console.error(`Unknown command: ${cmd}`);
      usage();
      process.exit(1);
  }
}

/** True when started as a bin (cli.js directly, or index.js delegating `init`); false when a test imports the exports. */
function isEntryPoint(): boolean {
  try {
    const entry = realpathSync(process.argv[1]);
    const self = realpathSync(fileURLToPath(import.meta.url));
    return entry === self || entry === realpathSync(fileURLToPath(new URL("./index.js", import.meta.url)));
  } catch { return false; }
}

if (isEntryPoint()) run().catch((err) => {
  if (err instanceof DriveCliNotFoundError || err instanceof DriveNotAuthenticatedError) {
    console.error(err.message);
  } else if (err instanceof DriveCliError) {
    console.error(`CLI error: ${err.message}`);
    if (err.stderr) console.error(err.stderr);
  } else if (err instanceof DriveParseError) {
    console.error(`Parse error: ${err.message}`);
  } else if (err instanceof Error) {
    console.error(err.message);
  } else {
    console.error("Error:", String(err));
  }
  process.exit(1);
});
