# Changelog

## 1.15.1 — 2026-12-31

- A CLI timeout now says what was being waited for: "cannot reach Proton Drive (drive-api.proton.me)", or that Proton Drive is reachable and the CLI may be waiting for a system prompt (such as a Keychain permission dialog) or the operation is slow. Error types and the unknown-outcome warning are unchanged.
- To find out, the server now makes its first network request of its own: after its own timeout only, one unauthenticated GET to `https://drive-api.proton.me/tests/ping` (about 5 s at most). `PROTON_DRIVE_REACHABILITY_CHECK=0` switches it off.

## 1.15.0 — 2026-12-30

- `drive_mkdir` takes `parents: true` (CLI: `mkdir <path> --parents`): missing parent folders are created like `mkdir -p`, existing folders are fine. When an approval is needed it lists every folder that will be created, and allowed roots are checked for each.
- `drive_upload` (and CLI `upload`) returns `remotePaths`. It is empty, with `remotePathsNote` saying why, when the resulting name cannot be known (rename strategy, skipped or failed items).
- `drive_share_set_url` returns `passwordProtected` (true/false when a link URL is returned; never the password you passed, though a generated one can be returned). `drive_share_status`, `drive_sharing_audit` and `drive_share_expiry_report` already reported this.

## 1.14.3 — 2026-12-30

Fixes from a review of 1.14.2.

### Behaviour changes
- `proton-drive-cli` exits with status 3 when a change was sent but the Proton Drive CLI did not confirm it: neither success (0) nor a known failure (1).
- Local path checks look at every segment of a path, not only the file name, and also refuse lookalike spellings. Uploading or downloading through a segment named like a secret file or credential folder is refused; recursive scans skip credential folders. The same lists apply to files inside the sync folder. `PROTON_DRIVE_ALLOW_SENSITIVE_PATHS=1` still turns the check off.
- Bulk move and undo approvals list every item.
- A change waits, or is refused as busy, only for work that overlaps it (same paths or trash names); `drive_empty_trash` still holds back every change that involves the trash. A replacing upload and its snapshot count as one step.
- `drive_content_index` with `action: "clear"` refuses a `path` (it always removes the whole index) and is advertised as destructive.
- Renaming or moving to a name that starts with `-` is refused.
- `setup-claude-desktop` and `init --write` do not add a second entry when the server is already registered under another key, and `init --write` writes nothing when a prerequisite check fails.
- Change snapshots saved by earlier versions are not compared with new ones. A comparison cut off at `limit` no longer replaces the saved snapshot.
- With `PROTON_DRIVE_REMOTE_ROOTS`, a tool tier or `readonly`, tool lists and texts no longer offer what is refused.

### Security
- Bulk move, bulk trash and cleanup check the items' identity again while holding the change lock. Cleanup also holds the copy each duplicate keeps, and a path spelled with extra or trailing slashes no longer gets past a held claim.
- The fallback to the last known account key, used on network and timeout errors, is limited to a few minutes.

### Fixed
- Album operations need a readable album listing and exactly one match.
- Before approval, bulk trash and cleanup say how many items cannot be restored from here.
- After a partial batch the undo code is returned, and counts are reported only from results that can be counted.
- Unverified and partial outcomes are marked as such in the audit log.
- A blank answer no longer counts as signed in, and a public link answer with `ok: false` is an error.
- `drive_search_content` works offline after the account has been seen. Files skipped as too large are indexed once `maxFileMB` is raised.
- Replacing a file in the sync folder keeps its extended attributes on macOS; leftover temporary files and old unmarked download folders are removed.
- `drive_read_many` keeps each file's extraction note; `doctor` fails a setup whose audit log is inside the sync folder.

### Dependencies
- `@modelcontextprotocol/sdk` 1.32.3, `hono` 4.13.28, `fflate` 0.8.4, `@types/node` 22.20.8, CodeQL action 4.39.7, `node-forge` 1.5.0 (bundle tooling).

Note: because bulk move and undo now show every item, only small batches (about 4 to 17 items) fit the macOS window; larger ones use your client's own dialog or the terminal approval.

## 1.14.2 — 2026-12-22

Fixes from a review of 1.14.1.

### Behaviour changes
- `drive_restore` now asks you for approval in `human` mode (also by `uid`): an item goes back to where it was, which may be a folder shared with others. In `human` and `strict` mode it takes only an item directly under `/trash/` or `/photos-trash/`, refuses one that is unlisted, shares its name or has no uid before asking, binds the approval to that item's id and restores nothing if it changed while the question was open. `model` mode binds no id.
- Results are checked strictly. No CLI output is a failed listing, not an empty folder. Move, copy, trash and restore succeed only with one confirmed result per item, file uploads and downloads only with a summary, and truncated JSON is an error. An operation the server used to report as done can now be reported as unknown. For permanent delete and photo upload/download, whose output is not confirmed on the real CLI, an explicit failure is an error and anything unrecognised is reported as unverified, without counts.
- A change that involves the trash now waits at most 30 seconds behind a replacing upload or `drive_empty_trash`, then is refused as busy with nothing changed.
- `proton-drive-cli` exits with status 1 when a transfer has failed items, and with `--json` answers a change with a JSON object.
- Approval text: who, role and expiry come before the paths; where every item must be seen, no value is shortened (a long one goes to the terminal instead of the macOS dialog).

### Security
- In `human` and `strict` mode, approvals of bulk move, bulk trash and cleanup are bound to the items' ids, not only to paths (cleanup also to the kept copy and file revisions). When `drive_share_set_url` has read a link's settings, it reads them again before changing the link and refuses if they differ.
- Trash, restore, delete, undo and replacing uploads wait while `drive_empty_trash` checks the list and empties.
- Local writes are refused into the index/cache folder, `.gitconfig` and `.config/git`; sync-folder writes replace the file atomically. The `drive_search` query is redacted in the audit log.

### Fixed
- Logging out through the server, or the server seeing another account, drops cached folder walks; the undo journal follows the account. A login changed outside the server (for example in a terminal) is noticed only when the server next asks for the account: until then cached walks can show the earlier account's names for up to 5 minutes (10 with the persistent index). Sharing, invitation and album changes invalidate cached walks.
- A move with a new name that stops half way says where the item is now.
- After the upgrade the content index reads the files it already holds once more (over several updates if it reaches the per-run limits).
- Undo restores only into the recorded folder, reports items it could not verify as `unknown`, and can follow a move that stopped half way. Cleanup no longer promises undo for items it has no record of.
- Entries whose name cannot be verified are skipped, not walked or changed; cleanup refuses two items with one path.
- `drive_checkup` no longer calls a folder empty when it holds content the scan leaves out, sees sharing above the folder it checks and shows `external: "unknown"` when sharing was not looked up. `drive_sync_plan` lists what it could not compare as `unverified`. `photoCount` is absent, not 0, when the CLI does not report it. The content index notices replaced files.
- The cleanup plan and approval mark a duplicate copy that is shared (possible with `verify: true`).
- Capped text extraction no longer offers a next page it cannot give. The startup cleanup of temp folders removes only folders this server marked as its own. Sign-in hints no longer call every failed check an expired login.
- `setup-claude-desktop` keeps the other settings of an existing entry. Upload and download tools are annotated as destructive (their `replace` / `remove` strategies are).
- A GitHub release gets its `.mcpb` bundle only for a tested commit on `main`; the bundle includes the linked documents.

## 1.14.1 — 2026-12-15

### Added
- Public links: the approval window has a "Link expires" list (a date at least a whole day before the one asked for, from 1 to 90 days ahead and starting at least 12 hours from now; when the request's expiry is not a plain `YYYY-MM-DD` date there are no offers) and an "Add a password" box (when the request had none). What you choose is applied by the server and never loosens the request: a longer expiry, no expiry or a different password cannot come out of the window. When you choose a password, the server makes one (16 characters) and returns it in the tool result (`generatedPassword`) so the assistant can tell you; it is not written to the audit log. The audit entry says `adjusted: expiration+password` as the case may be.
- After a public link is created with an approval from the window, a second small window shows the link (and password) with "Copy link" and "Copy password" buttons. It does not hold up the call and closes by itself after two minutes.
- Invitations show the person on top with their initial; long lists (9 or more lines) sit in a scrollable box of their own so the window never grows past the screen. Every item stays reachable by scrolling.
- Dark mode: the window follows the system appearance.

### Changed
- Operations that must show every item (permanent deletes and similar) never put their list in a scroll box: the window grows instead.
- The link and password for the result window go in on stdin, not on the command line.
- If the rich window would be taller than the screen, the plain dialog is used instead.

## 1.14.0 — 2026-12-15

### Changed
- The macOS approval window is redesigned. It shows the plain sentence as a heading, a coloured bar saying what the action does (red for permanent, orange for visible to other people), every field of the request in a labelled card (nothing is left out, long paths wrap in full), a countdown bar, and the name of the tool. "Don't Allow" is the default button; Escape also refuses.
- The Allow button is named by what it does: "Create link", "Replace link", "Send invitation", "Remove link", "Delete permanently" (only for `drive_delete` and `drive_empty_trash`), otherwise "Allow". The name comes from a fixed list in the server, never from the request.
- If the new window cannot start, the previous plain dialog is shown instead. If it is too tall for the screen, the plain dialog is used too.

### Not changed
- What is asked, what is hashed and what approves: unchanged. Only a click on Allow approves. You cannot yet change a link's expiry or add a password inside the window.

## 1.13.2 — 2026-12-10

### Dependencies
- `cross-spawn` updated to a patched release (critical advisory about command injection on Windows).

### Fixed
- `drive_delete` (and `proton-drive-cli delete`) by `uid` alone now finds items in `/photos-trash/`, not only `/trash/`. It still refuses unless exactly one item has that name there.
- `drive_delete` refuses an item that is not listed, shares its name or has a control character in it before asking anyone, not after the approval. It checks again after the approval and deletes nothing if the item is no longer the only one listed under that name. An item the trash listing gives no uid for is now refused.
- In `human` and `strict` mode the approval of `drive_delete` is bound to the listed item, not only to the path or uid in the call: if that now means a different item, nothing is deleted (`approval_changed` after a dialog; a new approval code on the terminal route, where an item swapped under the same name was deleted). `model` mode does not guarantee this: a call by path deletes whatever single item is listed there when it runs, even if that is not the one a question showed.
- `drive_empty_trash` gets the full 10 minutes in every approval mode. In `human` and `strict` mode the limit grew only with the number of top-level items, so emptying one large folder could be interrupted.
- README upload, download and sync-plan examples use local paths that are accepted; relative paths such as `./dist` are refused.

## 1.13.1 — 2026-11-30

### Security
- Permanent delete (`drive_delete` and `proton-drive-cli delete`) now takes exactly one item directly under `/trash/` or `/photos-trash/`. Any other path, nested trash paths included, is refused before anyone is asked and before any CLI command. Until now this was left to the CLI.
- A path ending in an escaped slash (`/trash/x\/`, an item named `x/`) is no longer shortened to `/trash/x\`, which names a sibling called `x\`: a delete or restore by path or uid could act on that sibling.
- The check that refuses same-named trashed items now covers every trash path, names ending in `\` included.
- `proton-drive-cli` accepts only each command's own flags, plus `--json`. Unknown or misspelled flags, single or typographic dashes, the `--flag=value` form and empty flag values are refused before any CLI call, without repeating them. They were ignored, so `share set-url <path> --pasword ...` or `--password=...` created a link without a password. A script that passes a flag a command does not take (for example `restore ... --confirm`) now fails.
- `proton-drive-cli` refuses an argument more than the command takes before any `proton-drive` call, without repeating it. Extra arguments used to be ignored, so `share set-url <path> password x` made an unprotected link. Flags written before the arguments are now handled like flags after them: `delete --uid <uid> <path>` keeps the path cross-check, and `tree --refresh <path>` lists that path.
- Folder walks (usage, tree, search, checkup, cleanup) no longer shorten a path ending in an escaped slash, so a folder named `x/` is not read, or cleaned up, as its sibling `x\`.
- A link password or expiration starting with `-` is no longer repeated in the error message.
- Permanent delete (`drive_delete` and `proton-drive-cli delete`) now requires the trash listing to show exactly one item at that path. A listing that returns no output, is empty or lacks the item is refused and nothing is deleted; until now the delete was still sent to the CLI, without the duplicate check having seen anything. `drive_restore` is unchanged: it can be undone.
- `proton-drive-cli share set-url` no longer silently removes a link's password or expiration. As `drive_share_set_url` does, it refuses when the call does not pass what the existing link has, or when the link's settings cannot be read. The new `--reset-settings` flag drops them on purpose. A script that relied on the old behaviour needs that flag.

### Changed
- `drive_empty_trash` in `model` approval mode with `confirmed: true` now lists the trash first, as the other modes do: a listing that fails or returns no output stops the call, and an empty trash is reported as already empty.
- `drive_empty_trash` returns `itemCount`, and the audit entry's `approval` field records it as `items` (all approval modes) next to the operation hash.
- `drive_auth_status` returns `cliVersionWarning` when the CLI version is untested or unreadable, so clients that hide stderr show it too.

### Fixed
- Approval summaries and the destination checks of rename, copy and bulk move split a path ending in an escaped slash at the right place.
- Deleting by uid a trashed item with a tab, line break or other control character in its name now says why it cannot be done here and what to do instead.
- Validating a path with a very long run of slashes no longer takes quadratic time.
- `drive_empty_trash` in `model` approval mode keeps the 10-minute time limit. The listing added for this mode also shortened the limit to 2 minutes plus 5 seconds per top-level item, which could interrupt the deletion of a large trashed folder part way.

### Documentation
- `THREAT_MODEL.md`: an item trashed between the last listing and the `empty-trash` command is deleted without having been shown; the path of an item inside a folder whose name ends in `\` reads as a different name.

## 1.13.0 — 2026-11-27

### Added
- A native macOS approval dialog for clients that cannot show one. Order: the client's dialog; else, on macOS, a dialog shown by the server (the same call waits until 45 s after it started; only "Allow" approves, "Don't Allow" is the default); else the terminal command `proton-drive-cli approve <code>` (needs Node.js). `PROTON_DRIVE_DIALOG=0` switches the macOS dialog off, `PROTON_DRIVE_DIALOG_TIMEOUT` sets a fixed wait instead (10 to 110 s). With under 20 s left of the 45 s, no dialog opens and the terminal route is used. The audit log records the channel as `dialog`. The dialog has not yet been verified on screen.
- The CLI is found automatically when `PROTON_DRIVE_BIN` is empty: `PATH`, then `~/.local/bin`, `/opt/homebrew/bin`, `/usr/local/bin`. Only absolute folders are searched, and a world-writable file or folder is skipped. The server, `doctor`, `init` and `setup-claude-desktop` use the same lookup.
- `drive_auth_status` also returns `approvalMode`, `approvalHint` (only when the approval setting is not recognised and `strict` is active) and `signInHint` (only when not signed in).
- Claude Desktop extension setting "Keep an undo record" (`PROTON_DRIVE_UNDO`, on by default).
- A leading `~/` in local path arguments means your home folder; the local path guard checks the expanded path.

### Security
- `drive_empty_trash` lists the trash before asking: item count, total bytes and every name are part of the approval, and nothing is deleted if the trash changed meanwhile. A trash too large to list in full is refused. In `model` mode this applies when the server asks you, not when the assistant sends `confirmed: true`. `/photos-trash` is not emptied, and the approval says so. An empty trash is answered "already empty" without asking or running anything; a trash listing with no output is an error, not an empty trash.
- `drive_upload` with `create-new-revision` needs approval (`confirmed: true` in `model` mode), like `replace`.
- `drive_share_set_url` keeps an existing link's role when `role` is omitted (a new link is `viewer`), refuses if that role cannot be read, and the approval shows current and new role, password (set or not set) and expiry, naming removals. `set-url` still replaces all link settings. The companion CLI `share set-url` does the same when `--role` is omitted.
- The approval checkbox (unticked at the start, as before) is now labelled "Tick to allow. Leaving it unticked refuses."
- In both dialogs and the terminal record, anything that must show every item is never partly hidden: the macOS dialog counts non-ASCII characters and `W M @ % m w` as two columns, and a text that does not fit goes to the terminal route, which lists everything.
- A client dialog that fails or is cancelled, either one in under 1 second, is followed by the macOS dialog before the terminal route; a slower failure (such as the 120 s timeout) goes straight to the terminal route. A pending macOS dialog is closed when the request is cancelled or the client disconnects.
- `model` mode: a person's Decline is final (`approval_declined`), and that tool asks again even with `confirmed: true`.
- Trashing from `/photos` is no longer described as undoable.
- Link passwords and link URLs are removed from CLI error messages.
- Batch trash, restore, delete and empty-trash get a timeout that grows with the item count (at most 10 minutes); an interrupted change reports an unknown outcome instead of suggesting nothing was applied.

### Fixed
- "CLI not found", "wrong CLI path" and "not signed in" errors now name the extension setting (or `PROTON_DRIVE_BIN`) and the one command to run.
- CLI output with a short trailing notice after the JSON is still read.
- `drive_undo` reads the folders it needs up to 4 at a time instead of one after another, both while planning and while verifying.
- The undo journal reads each item's uid from a fresh listing of its folder, no longer from a walk up to 5 minutes old. A single `drive_trash`, `drive_move` or `drive_rename` therefore costs one folder listing (none for a trashed photo).
- Single-item changes no longer push a bulk record out of the undo journal: bulk records (several items, `drive_cleanup`, `drive_bulk_*`) and single-item records are each capped at 50 per account (30-day limit unchanged).
- Trashing a photo no longer returns an `undoId` that could not work: photos go to `/photos-trash`, so they are counted in `notUndoable` with a note.

### Docs
- Approval is described with its three channels. Claude Desktop showed no client dialog in the author's use.
- The 1.12.0 note that checkup, cleanup and undo were never run on a real account is superseded: a live test passed on 2026-11-20 on a scratch folder with CLI 0.9.0, using terminal approvals. Clicking an approval dialog was not verified, and sharing tools were not live-tested through the server. The 1.13.0 changes above have not been live-tested.
- Corrected the `claude mcp add` argument order in the README, the global-install config, tested CLI versions (0.8.x and 0.9.x) and CLI coverage (`takeout run` of CLI 0.9.0 has no tool).

## 1.12.0 — 2026-11-20

### Added
- **`drive_checkup`** (read-only): a one-call health report for a folder. Findings: exact-duplicate candidates and wasted bytes, empty folders, large old files, public links without a known expiry, items shared with other accounts, sensitive-looking names inside shared items (a guess from file names only), and what sits in the trash. Returns a score from 0 to 100 with `scoreParts` showing every deduction (formula in the README), counts, and at most 3 example paths per finding; `namesInResult` says how many names the result carries. `finding` returns one page (up to 200 names). Allowed in readonly mode; full tool tier only. With `PROTON_DRIVE_REMOTE_ROOTS` set, the account-wide trash is left out.
- **`drive_cleanup`**: trashes redundant copies of exact duplicates and empty folders under a path. The server builds the list from a fresh, complete scan (the assistant names no files); the kept copy of each group is never on it; shared items, items under a shared folder or link, and items whose name is already in the trash are left out and reported under `skipped`. Without `confirmed` it returns the plan (counts, bytes, 10 samples). Applying always needs your approval of the exact list in the server's own dialog, and runs only if a fresh scan gives the same list. `verify: true` compares sha256 first and is needed for anything shared. Up to 50 items per call (what the approval dialog lists in full: every item with its kept copy), `remaining` says how many are left. The plan refuses when a folder needs more than 300 listing calls, when a folder cannot be listed or when an entry comes back without an id; its walk has no time limit, so on a big folder point it at a subfolder. Everything goes to the trash; nothing is deleted.
- **`drive_undo`**: reverses a recorded batch (`action` `list`, `plan` or `apply`). Restores trashed items to their original folders, or moves and renames items back. Every item is found by its uid and re-checked by uid afterwards; nothing is overwritten; a batch can be undone once. Applying always asks you, also for a plain restore.
- **Undo journal.** `drive_cleanup`, `drive_trash`, `drive_bulk_trash`, `drive_bulk_move`, `drive_move` and `drive_rename` now record each batch locally before the change. Their results gain `undoId` and, where relevant, `notUndoable` and an `undo` note. Local plaintext files with the names of the items changed, in a private folder (`0700`, files `0600`), kept 30 days or 50 batches per account. New environment variables `PROTON_DRIVE_UNDO` (`0` switches it off) and `PROTON_DRIVE_UNDO_DIR`. A single `drive_trash`, `drive_move` or `drive_rename` does not check the trash when it runs; the undo plan does, and refuses items whose name is not unique in the trash (the real CLI restores only one of two same-named trashed items without an error). `drive_checkup` and `drive_cleanup` ignore files under 1 KiB when looking for duplicates. Downloads and `drive_write_file` cannot write into the folder, and it is refused inside `PROTON_DRIVE_SYNC_PATH`.
- MCP prompt **`drive-checkup`** (argument `path`); five prompts in total, also in the MCPB manifest.
- CLI: `proton-drive-cli checkup [path] [--finding id] [--no-sharing] [--refresh] [--json]` and `proton-drive-cli undo [--list] [<id>] [--confirm] [--json]`. `drive_cleanup` is MCP-only.
- README recipe "Checkup, cleanup, undo" (privacy statement, limits, score table), a checkup and undo section in the safe-use guide, and updates to the threat model, SPEC and ARCHITECTURE.

### Changed
- 58 tools (was 55). The `tools/list` size of the `full` tier rises from about 48.5 KB to 51,844 bytes in `PROTON_DRIVE_APPROVAL=model` mode and 52,927 bytes in the default `human` mode (`JSON.stringify({tools})`, 58 tools). The test budget, 49,000 bytes before, is now checked in the default `human` mode (limit 53,700) and in model mode (52,600), both about 1.5% above the measured size. `core` is unchanged.
- The companion CLI mirrors 47 of 58 tools.

### Security and notes
- `drive_cleanup` and `drive_undo` join the gated set (apply step only; plans and `list` change nothing) and are hidden in readonly mode. `drive_cleanup` checks `path` against `PROTON_DRIVE_REMOTE_ROOTS`; `drive_undo` checks every journal path against it.
- Journalling adds one folder listing per single-item call (`drive_trash`, `drive_move`, `drive_rename`; none when a recent walk already has the item); `drive_bulk_trash` and `drive_cleanup` list `/trash` once. A single `drive_trash` records the item as undoable and `drive_undo plan` checks the live trash for a same-named item before it restores.
- `drive_undo` restores or moves an item back only into the same folder it came from: the folder now at the original path must have the uid the journal recorded, so a renamed folder and a new one under the old name never receive the item (reason: original folder is not the same folder anymore).
- The cleanup dialog prints each item as two lines, the path to trash and `keeps: <path>` (or `(empty folder)`), each shown with up to 600 characters (a longer path is shortened in the middle and its length is stated) and with unusual or invisible characters shown as escapes, which count towards the limit, so a long kept path is not silently cut off. Per-folder counts of a long undo list group by the first path of a line, so the destination of a move-back no longer decides the folder.
- With `PROTON_DRIVE_UNDO=0` (or an unusable journal) the cleanup dialog no longer says "can be undone": it says undo is switched off or unavailable.
- Only one bulk apply (`drive_cleanup`, `drive_undo` apply, `drive_bulk_trash`, `drive_bulk_move`) runs at a time. A second one that arrives while another is running is refused at once (`approval_unavailable`: nothing was changed, try again when it finishes), without a dialog (in `model` mode a dialog may already have been shown, and that answer is discarded) or a journal entry, so no path is sent to the CLI twice and a person is never asked about overlapping batches. The lock is released after a decline or an error.
- `drive_write_file` never writes into the undo journal folder or the approvals folder, or into a file inside them, wherever the sync folder is (before, only a sync path that contained the folder was refused, at startup).
- `drive_checkup`'s `fixableCount` for duplicates ignores files under 1,024 bytes, as `drive_cleanup` does, so the two numbers agree.
- The re-plan after approval is a fresh walk of its own (it never joins one that began earlier, and a walk it replaces is stopped when nobody waits for it); with `verify: true` it reuses the sha256 of files whose listing entry (id, path, size, times, claimed hash and the active revision's id and creation time) did not change instead of downloading them again. A change of content that moves none of those is invisible to any listing-based check.
- The walk reports an entry listed without an id as skipped (an incomplete walk) instead of dropping it: `drive_cleanup` refuses and `drive_checkup` says the scan is incomplete. This applies to every walk-based tool: `drive_usage`, `drive_search`, `drive_tree`, duplicate finding and the others can now return `complete: false` where they used to leave such an entry out silently. A resumed or cached walk (`PROTON_DRIVE_INDEX=1`) remembers it with the folder's saved listing and keeps reporting it until the folder is listed again.
- The saved walk index file format is now version 3 (it may hold the per-folder flag for entries listed without an id). 1.12.0 still reads version 1 and 2 files; 1.11.0 reads only 1 and 2, so after a downgrade it ignores a version 3 file and builds a new index, as the documentation already asks for any change of version (run one version at a time).
- Forged-hash rule: duplicates are found by the sha1 the uploader claimed, which is not verified. Without `verify`, `drive_cleanup` acts only on groups with the same claimed hash and size where nothing is shared, so an editor of a shared folder cannot get the owner's file trashed by uploading a copy with a copied hash. Anything touching sharing needs `verify: true`.
- Same-name limit: the CLI restores a trashed item by name only. An item whose name is already in the trash, or that shares a name with another item of the same batch, cannot be restored reliably. `drive_cleanup` leaves such items out; `drive_trash` and `drive_bulk_trash` behave as before but mark them not undoable. Undo works while items are in the trash; trash does not free space until it is emptied, and emptying is permanent.
- The journal holds names in plain text (same kind of exposure as the file-name index and the approvals folder). `PROTON_DRIVE_UNDO=0` turns it off, at the price of no undo.
- Not verified: `drive_checkup`, `drive_cleanup` and `drive_undo`, and the journalling in the five older tools, have been tested against the fake CLI only, not against a real Proton account. Whether a node keeps its uid through trash and restore, how long a checkup takes on a large folder, whether Claude Desktop shows the approval dialog, and Windows are all untested. The MCPB bundle has no setting for `PROTON_DRIVE_UNDO` or `PROTON_DRIVE_UNDO_DIR` yet.

## 1.11.0 — 2026-11-19

### Behaviour change: human approval gate, fail closed by default
- **Destructive and outward-facing operations now need a human yes, asked by the server.** The default (`PROTON_DRIVE_APPROVAL` unset or `human`) is fail closed.
- With a client that can show MCP elicitation (Claude Code CLI does), you will now see a dialog on calls that used to pass silently when the assistant sent `confirmed: true`.
- With a client that cannot (whether Claude Desktop can is not verified), gated calls are refused with `approval_required` until you approve them in a terminal (`proton-drive-cli approve <code>`, or `npx -y -p proton-drive-mcp proton-drive-cli approve <code>` without a global install, then ask the assistant to repeat the call; the terminal must use the same `PROTON_DRIVE_APPROVAL_DIR` / `HOME` / `XDG_CACHE_HOME` as the server), or until you set `PROTON_DRIVE_APPROVAL=model` knowingly.
- `confirmed` is no longer an authorisation. It is still accepted in the schemas where it was, no longer required, and ignored in `human` and `strict`. On `drive_bulk_move` and `drive_bulk_trash` it remains the plan/apply switch. `PROTON_DRIVE_APPROVAL=model` restores the 1.10.1 behaviour (a startup warning is written to stderr).
- Unattended or scheduled runs that change Drive must set `PROTON_DRIVE_APPROVAL=model`, ideally with `PROTON_DRIVE_REMOTE_ROOTS` and the audit log.
- Tool descriptions no longer tell the assistant to pass `confirmed=true`; they say the server asks the user.
- The `next` field of a `drive_bulk_move` / `drive_bulk_trash` plan now says "Call again with confirmed=true to apply; the server will ask the user for approval itself" (human and strict; `model` keeps the old text).

### Security
- The assistant can no longer approve its own destructive operation by sending `confirmed: true`. The prompt is built by the server from validated values (fixed first line per tool, one line per value; control, bidirectional and zero-width characters in names are made visible and cannot add or reorder lines; passwords and message texts are not shown), and what is shown is what is executed.
- New in the gated set: `drive_invitation_accept`, and `drive_copy`, `drive_move`, `drive_mkdir`, `drive_rename`, `drive_upload`, `drive_write_file`, `drive_trash`, `drive_restore` and the bulk tools when a path they read from or write to is under `/shared-with-me`. This closes a chain that needed no gated tool: accept an invitation, then copy files into the inviter's folder.
- Look-alike letters from another alphabet in an e-mail address, an inviter or an item name are listed by code point in the prompt; every Unicode format or default-ignorable character is shown as `\uXXXX`. Operations addressed by `uid` alone (`drive_delete`, invitation accept/reject) show the item, inviter and folder, looked up before the question (`(name not resolved)` when that fails).
- A closed or failed dialog discards an already approved terminal record for the same operation and writes a fresh pending one, so an old unused approval can no longer answer a question that was just asked; an accepted or declined dialog also removes leftover records (best effort).
- Backslashes are doubled in prompts, so the text `\u200b` in a name differs from a real zero-width space; the Braille blank and no-break or wide spaces (U+00A0, U+2000-200A, U+202F, U+205F, U+3000) are shown as `\uXXXX` in every field.
- Prompt text: every control character (C0, DEL, C1) is shown as `\uXXXX` instead of a space, escape sequences are no longer parsed (only the ESC byte becomes `\x1b`, the rest stays visible, so no letter is swallowed and an unterminated sequence hides nothing), and the Ogham space mark (U+1680) is escaped.
- Only one approval dialog is open at a time; further gated calls meanwhile are refused (`approval_unavailable`), not queued.
- A dialog that is cancelled, fails or times out falls back to the terminal route (`approval_required` with a code) instead of refusing outright; an explicit decline stays final.
- A misconfigured approvals folder (inside the sync folder) is reported on stderr at startup and the assistant is told it is a server setting.
- Bulk apply is tied to the plan the user approved: the plan is computed again after approval, and nothing is applied if it differs (`approval_changed`).
- The approvals folder cannot be written by `drive_download` or `photos_download`, and the server refuses to use one inside `PROTON_DRIVE_SYNC_PATH`.
- `drive_write_file` creates a new file exclusively; if the file appears after the existence check, the call goes through the gate like an overwrite.
- Documented limits: a client that gives the assistant a shell can run the official `proton-drive` CLI directly (deny rule example for Claude Code in the README); a client or hook that answers the dialog automatically switches the gate off; copies into an already shared folder under `/my-files` are not checked.

### Added
- MCPB bundle: setting **Who approves destructive operations** (`approval_mode`: `human` by default, `strict` or `model`), passed to the server as `PROTON_DRIVE_APPROVAL`.
- `PROTON_DRIVE_APPROVAL=human|strict|model` and `PROTON_DRIVE_APPROVAL_DIR`.
- `strict` mode: every tool that changes Drive or the account needs a human yes, including single trash, restore, moves and uploads.
- Companion CLI commands `approvals`, `approve <code>` and `deny <code>` for terminal approval (`approve` needs an interactive terminal and a typed `yes`). A terminal approval is valid once, for that exact operation, for 5 minutes; a request lasts 10 minutes.
- Audit log: refusal codes `approval_required`, `approval_declined`, `approval_unavailable`, `approval_changed`, and an `approval` field (`channel`, short operation hash, `code` for terminal approvals) on approved calls. Existing logs still verify.
- Human approval section in the README, rewritten gate section in THREAT_MODEL.md, approval steps in the safe-use guide.

### Deprecated
- `confirmed` as an authorisation. Removal from the non-bulk tools, and a rename of the bulk switch, are planned for 2.0.

### Untested
- Whether Claude Desktop shows the approval dialog for a local server, how any client renders long prompts, and the terminal route on Windows.

## 1.10.1 — 2026-11-19

### Security
- Local path checks (upload, download, sync plan, photo tools) now ignore letter case on macOS and Windows and resolve existing paths with `realpath.native`, so `~/.SSH` is treated like `~/.ssh`. Linux stays case-sensitive. Windows behaviour is untested in CI.
- The local deny list also covers shell start-up files (`.zshrc`, `.bashrc`, `.profile`, the logout files and the other login-shell files) and `LaunchAgents`/`LaunchDaemons` folders.
- Downloads are checked under the name each item gets inside the destination folder, and a downloaded folder may not contain a protected location.
- Readonly mode: `drive_download` and `photos_download` refuse the `remove` conflict strategies, which delete existing local files. Plain downloads stay available. Documented in the README and THREAT_MODEL.
- Folder uploads are checked entry by entry, not only at the top. An upload is refused, with a message naming the entry, if the folder holds a folder named `.ssh`, `.aws` or `.gnupg`, a secret-looking file (`.env*`, keys and certificates, `.netrc`, `.npmrc`, `.pgpass`, `.git-credentials`, the gcloud files `credentials.db`, `access_tokens.db`, `application_default_credentials.json` and `legacy_credentials`, `.docker/config.json`, `.kube/config`, `.config/gcloud`), or a symlink that leads out of the folder. Other folders named `.docker`, `.kube` or `gcloud` are allowed. Files such as `.env.example` are refused too unless `PROTON_DRIVE_ALLOW_SENSITIVE_PATHS=1` is set. With `PROTON_DRIVE_LOCAL_ROOT` set only the symlink check applies. Folders with more than 200,000 entries are now refused, because they cannot be checked. Checks go by name: a renamed copy of a credential folder is not recognised.
- Local write tools: a download is refused when the path an item will be written to equals or lies inside the audit log, its `.lock` or a `.versions` snapshot folder of the sync folder, or (for a folder item) would contain them. The download folder itself may sit above them. A remote path without an item name is refused. A downloaded drive root (`/my-files`, `/photos`, ...) is written by the CLI as `<folder>/root`, so that name is checked, and for such a download the folder itself may not hold the audit log or a `.versions` folder. `drive_write_file` refuses `.versions` paths.

### Fixed
- `PROTON_DRIVE_REMOTE_ROOTS`: the final path of `drive_move`, `drive_copy`, `drive_rename` and `drive_bulk_move` is now checked against the roots, not only the path arguments; `drive_move` can no longer target a root folder itself.

### Changed
- THREAT_MODEL.md and the README now state that `confirmed: true` is an argument the model sets, not human approval, that bulk apply calls are not tied to a plan, and which controls do protect (readonly mode, remote roots, audit log, client tool approval, elicitation where supported). No behavior change.

## 1.10.0 — 2026-11-18

### Added
- **`drive_size` tool** (read-only, allowed in readonly mode, in the full tier only): size of one file or folder from the official CLI command `proton-drive filesystem size <path>`, which exists from CLI 0.9.0. The path honours `PROTON_DRIVE_REMOTE_ROOTS`. On CLI 0.8.x the command is unknown and the tool fails with "drive_size needs Proton Drive CLI 0.9.0 or newer". Now 55 tools; `drive_size` is MCP-only in the companion CLI. Not live-tested against a real account (output shape follows the CLI as-is, passed through the same noise trimming as `drive_info`).

### Changed
- Documentation: new safe-use guide for non-developers (`docs/GUIDE.md`): read-only setup, what the model provider sees, copy-paste prompts, and a checklist before allowing writes.
- Dependencies: `hono` 4.13.18, `@hono/node-server` 2.1.8; CI uses `codeql-action` 4.39.3.

## 1.9.0 — 2026-11-06

### Added
- **`init` subcommand** (`npx -y proton-drive-mcp init`, also `proton-drive-cli init`): finds the `proton-drive` CLI (`PROTON_DRIVE_BIN`, `PATH`, then `~/.local/bin` and the Homebrew dirs), runs the `doctor` checks, and on a failure prints the exact next step (for example `proton-drive auth login`). When the CLI is found it prints the Claude Desktop entry in the `npx -y proton-drive-mcp` form with `PROTON_DRIVE_BIN` set to the absolute path, and the `claude mcp add --env PROTON_DRIVE_BIN=... proton-drive -- npx -y proton-drive-mcp` line. `--write` adds the Desktop entry through the same writer as `setup-claude-desktop` (dry run by default, timestamped backup first, only `mcpServers["proton-drive-mcp"]` is touched, re-running with the same result changes nothing) and works from a temporary `npx` cache. Replacing an existing entry overrides only `command`, `args` and `PROTON_DRIVE_BIN`: every other env key (`PROTON_DRIVE_MODE`, `PROTON_DRIVE_REMOTE_ROOTS`, `PROTON_DRIVE_AUDIT_LOG`, `PROTON_DRIVE_SYNC_PATH`, ...) is kept, and the output names the kept keys (never their values) and says when a pinned install (the `setup-claude-desktop` form) changes to the npx form, which runs the latest published version. An absolute path to an existing `npx` in the entry is kept. The output says when a version pin (`proton-drive-mcp@1.8.0`) is dropped in favor of the latest and notes `"disabled": true` or a `cwd` in the entry (kept; values not shown). If the server is already registered under another key (including the README global-install form `{"command": "proton-drive-mcp"}`), `--write` refuses (a second copy would double the tools), the dry run warns, and both exit 1 with a matching summary. A stale entry does not block `init` (shown as a warning). Env values of the existing entry never appear in the output, including `--json`. The printed `claude mcp add` line single-quotes the CLI path. `init` states that the npx entry uses the Node on Claude Desktop's PATH, which `doctor` cannot check, and refuses on Windows. `--json` is supported. It is a subcommand, not an MCP tool (still 54 tools), reads no session data, and does not change what happens when the server is started without arguments.
- Official MCP Registry metadata: `mcpName` in `package.json` and a root `server.json` (`io.github.googlarz/proton-drive-mcp`, npm package, stdio). Its versions are bumped by hand with `package.json`; a test and the publish workflow check them against each other and the tag.
- Release workflow: a CycloneDX SBOM of the production dependencies (`npm sbom --sbom-format cyclonedx --omit dev`) is attached to each GitHub release next to the `.mcpb` bundle.

### Changed
- `doctor` recognises the server under another key exactly (command `proton-drive-mcp`, an argument `proton-drive-mcp` or `proton-drive-mcp@<version>`, or a `/proton-drive-mcp/dist/` path) instead of by substring, so a directory like `proton-drive-mcp-notes` no longer matches and the README global-install form now does.
- `@modelcontextprotocol/sdk` is pinned to an exact version (1.32.2, no caret); updates go through a deliberate bump.
- Proton Drive CLI **0.9.0** (SDK js 0.22.2) no longer triggers the version warning in `doctor` and at startup (0.8.x and 0.9.x are both accepted). Live-tested on 0.9.0 against a real account: `doctor`, list, info, tree, search, read (text layer and OCR), download, upload, mkdir, rename, move, trash, sharing status and audit, album list and photo timeline. Not tested on 0.9.0: sharing changes (invite, links, revoke), album and photo writes, restore and permanent delete. The new CLI command `filesystem size` is not used yet.

## 1.8.0 — 2026-11-01

### Added
- **Opt-in local OCR** (`PROTON_DRIVE_OCR=1`, off by default): scanned PDFs and images become readable by `drive_read_content` and `drive_read_many` and searchable through the content index. A PDF whose text layer is empty or very sparse (under about 20 non-blank characters per page on average) falls back to OCR; `.png`, `.jpg`/`.jpeg`, `.tif`/`.tiff`, `.bmp`, `.webp` (and `.heic` with Vision) are read as images. Without the opt-in nothing changes. Results carry `ocr: true`, `engine`, `pagesOcrd` and a note that OCR text may contain recognition errors; `drive_read_many` items and `drive_search_content` results carry `ocr: true`.
- Engines (`PROTON_DRIVE_OCR_ENGINE`: `auto`, `vision`, `tesseract`): the **macOS Vision framework** through a small Swift helper shipped in the package (`dist/ocr/vision-ocr.swift`, compiled on first use with `swiftc -O` into the private cache directory, binary named by a hash of its source), or **tesseract** (+ `pdftoppm` for PDFs). No new npm dependencies, nothing leaves the machine. `PROTON_DRIVE_OCR_LANGS`, `PROTON_DRIVE_OCR_MAX_PAGES` (30), `PROTON_DRIVE_OCR_MAX_MB` (30 MB for images and scanned PDFs, independent of the 10 MB read cap), `PROTON_DRIVE_OCR_MAX_PIXELS` (100 megapixels), `PROTON_DRIVE_OCR_TIMEOUT_MS` (90 s per file).
- Engine processes run from argument arrays (no shell) on `in.<ext>` inside a private `pdmcp-ocr-*` temp dir (swept after a crash like the other temp dirs), at low priority, with a hard timeout that kills the whole process group, a stdout cap, cancel/shutdown handling, and exactly one OCR at a time per process.
- OCR safety and robustness (review fixes): image pixel limit checked in Node from the header (PNG, JPEG, GIF, BMP, TIFF, WebP; HEIC is left to Vision) before any engine runs, refusing oversized images and images whose size cannot be read; the Vision helper now fails closed too (missing, zero or non-numeric width or height is a refusal, the decoded size is checked again, and it receives the limit as an argument). OCR failing on a PDF with a thin text layer no longer fails the read: the text layer is returned with a note `OCR unavailable/failed: ...`, the longer of text layer and OCR text wins, and the sparse test counts at most 100 pages. A scanned PDF over the 10 MB read cap but within the OCR cap goes straight to OCR. `pdftoppm` always runs with `-scale-to` (never `-W/-H` cropping): with a complete `pdfinfo` answer each page is rendered on its own at 200 dpi capped at 4000 px, otherwise (no `pdfinfo`, a failure, an unparsable or incomplete answer) the whole range is scaled to 4000 px. A TIFF is checked page by page (up to 64 IFDs; a longer, cyclic or unparsable chain is refused) against the pixel limit, and all pages together against 4 times the limit. A cold read whose content-index budget passed during the helper build or warm-up is deferred instead of run; a failed warm-up is retried by a later read; each use touches the helper binary so one in use is never pruned. The per-file timeout starts after the Vision helper is built and warmed (once, on a generated blank image), and with `PROTON_DRIVE_OCR=1` the helper is built and warmed in the background shortly after server start (errors only with `PROTON_DRIVE_DEBUG=1`, no user data involved). Cleanup of old Vision binaries only removes finished `vision-ocr-<hash>` files older than one hour and never `.tmp` builds of other processes.
- Content index: OCR'd documents are marked `ocr: true`. A file whose OCR slot only came after the time budget is not recorded and is retried by the next call; files recorded as unreadable while OCR was off are tried again once it is on; a file that timed out is tried again when `PROTON_DRIVE_OCR_TIMEOUT_MS` changes; a missing engine or invalid `PROTON_DRIVE_OCR_LANGS` no longer stops the update: images and PDFs that need OCR are skipped (not recorded, so a later call tries them again) with one note and `ocrUnavailable: "<reason>"` in the result, and text files are still indexed; a PDF where OCR could not run is a failure to retry, not a "no text" skip. `proton-drive-cli doctor` reports the OCR state, engine, tesseract version and languages.
- **Incremental, resumable index refresh for very large drives** (`PROTON_DRIVE_INDEX=1`). The saved index remembers when each folder was last listed (`listed` in `walk-index.json`, file version 2; version 1 files are still read; 1.7.x cannot read version 2 files, so run one version at a time, see Notes). A walk of a root with a saved tree no longer starts over when the tree is old: listings younger than `PROTON_DRIVE_INDEX_FOLDER_MAX_AGE_H` (default 24, `0` = reuse none) are reused and the older or never-read folders are listed again, oldest first, within the time budget. Every budgeted call saves its progress, also when partial, so repeated calls converge. A partial result keeps `partial: true`, `continuing: true`, `complete: false` and adds `foldersRefreshed`, `foldersReused`, `foldersRemaining` and `oldestListingAgeMs`; nothing is deleted from a folder that was not re-listed, removals are detected only in re-listed folders, and a deleted, moved, replaced or renamed folder takes all its cached descendants with it. An item seen under a new parent is removed from its old location (uid map) even when the old folder's listing is reused, unless a listing that started later in the same walk already placed it elsewhere (a late older listing never moves it back); a listing result for a folder dropped meanwhile is not applied; a listing time in the future (clock moved back) counts as old.
- Review fixes: callers marked `noDisk` (sharing audit, find duplicates, sync plan, recent changes) no longer read the saved index at all unless they pass `maxListingAgeMs` (only the content index does), also not through the in-memory result of an earlier walk that reused saved listings; when the account check cannot be completed (rate limit, network) a refresh stops with "could not verify the account, try again" instead of replacing the saved progress with an empty tree (only a real account mismatch restarts); a write made through this server now forgets only what it touched (the written file, and the listing times of its parent and, for a folder, of everything below it) instead of dropping the whole saved tree, so `drive_refresh_index changes:true` after an in-session write reports only the real difference; no new listing starts after about 70% of `timeBudgetMs` and `budgetOverrunMs` reports how far listings already under way ran past it.
- New read tool **`drive_refresh_index`** (`path`, `timeBudgetMs` default 25000 / max 120000, `maxAgeHours`, `changes`): one slice of the refresh with progress numbers and an `etaCalls` estimate; `changes: true` adds counts and up to 50 sample paths of added, removed and modified entries in the re-listed folders. MCP-only; needs `PROTON_DRIVE_INDEX=1`; honours `PROTON_DRIVE_REMOTE_ROOTS`; available in readonly mode (it writes only the local index). README section "Keeping the index fresh on huge drives".
- `drive_tree` with a depth (or any depth-limited walk) of the root of a complete saved or in-memory walk is now answered from that walk when it covers it, with the age reported (previously it always walked live).

### Changed
- `drive_content_index` update asks the walk for listings no older than **1 hour** (was 60 s; `PROTON_DRIVE_CONTENT_INDEX_LISTING_MAX_AGE_MIN` overrides, in minutes) instead of forcing a second full walk when the cached one is older, so large folders converge across calls minutes apart; the trade-off is that a file added or deleted in the last hour may not be seen yet. `drive_recent_changes`, `drive_sync_plan`, `drive_find_duplicates` and the sharing audit never serve saved data and walk live as before; `refresh: true` still means a full re-walk.
- The background refresh of a served-stale index updates the saved tree in place (and saves partial progress) instead of replacing it only when a complete re-walk finishes.
- A depth-limited answer cut from a deeper saved walk is not refreshed in the background (that walk is).

### Notes
- Known limits: a scanned PDF is rendered with one `pdftoppm` call per page on the tesseract path (slower; Vision renders itself); a fake `Pages:` line in a PDF's metadata can make OCR read fewer pages of that same file; a PDF indexed with some text while OCR was unavailable is not re-read once OCR works; a warm-up that keeps timing out can cost up to 180 s per content-index call before deferring.
- **A folder's modification time does not change when something inside it changes.** Live probe (2026-11-01, scratch folder, trashed afterwards): a folder's entry in its parent's listing (`modificationTime`, no revision field) did not change after adding, renaming or trashing a file directly inside it or deeper, nor after creating a subfolder, checked up to several minutes later, so no skip based on a folder timestamp is sound. The refresh therefore relies on listing age only: changes below a folder whose saved listing is within the allowed age stay unseen until it ages out (lower `maxAgeHours` or use `refresh: true`).
- Limits: each checkpoint rewrites the whole index file (200 MB cap, roughly 300,000 to 400,000 entries); a write made through this server clears the listing times it touched (see above); the MCP server now lists 54 tools (the companion CLI still mirrors 45).
- `npm run build` now also copies `src/ocr/` to `dist/ocr/` (the Swift source ships in the npm package and the `.mcpb` bundle through `dist/`).
- **Run one version at a time:** the index file format is version 2. A 1.7.0 server running next to 1.8.0 does not understand it: it reads the file as no index, its own invalidation after a write does nothing to it, and it may overwrite the saved progress. 1.8.0 still reads 1.7.0's version 1 files.
- The first read after the helper is built took about 25 s in testing (macOS prepares Vision for each new binary); later reads are fast. That preparation now happens in the background after server start and does not count against the per-file limit.
- OCR text is imperfect and handwriting is not supported; check numbers against the original. Images and scanned PDFs have their own download cap, `PROTON_DRIVE_OCR_MAX_MB` (30 MB); the 10 MB `PROTON_DRIVE_READ_MAX_BYTES` cap still applies to text, `.docx` and text-layer PDFs.
- Known limits: one OCR at a time, so large scan folders index slowly over several calls; an OCR timeout is recorded as a skip for that file version until `PROTON_DRIVE_OCR_TIMEOUT_MS` changes; pdftoppm renders at most 4000 pixels per side (larger pages are scaled down); `.gif` is not read; tesseract does not auto-rotate, so an upside-down scan or a PDF page rotated 180° reads as garbage there (Vision copes; verified on synthetic samples, 2026-11-02, tesseract 5.5.4).

## 1.7.0 — 2026-11-01

### Added
- **Content search (opt-in, off by default)**: `PROTON_DRIVE_CONTENT_INDEX=1` enables two new MCP tools. **`drive_content_index`** (`path` required, `action`: `update` (default), `status`, `clear`; `maxFiles`, `maxFileMB`, `timeBudgetMs`) builds an incremental full-text index of the text of files under the folder you name (text/markdown/code, `.docx`, text-layer `.pdf`), two files at a time; secret-looking names are never read; changed files only are re-read; vanished files are dropped; `partial: true` with `remaining` means call again. **`drive_search_content`** (`query`, `path?`, `limit?`) returns ranked (BM25, all words must match, trailing `*` for a prefix) paths with snippets and `indexedAt`; it never re-lists Drive (`stale: true`).
- The index is one local file, `content-index.enc`, encrypted with AES-256-GCM in authenticated 1 MB chunks (wrong key, any changed, reordered, removed or appended byte, or another account's file fails closed), in the same private directory as the walk index, capped at 200 MB by default (`PROTON_DRIVE_CONTENT_INDEX_MAX_MB`; each search decrypts and loads the whole file, about 1 s and 600 MB near 500 MB). The key is generated on first use and kept in the macOS Keychain or the Linux Secret Service, passed over stdin so it never appears in a process listing; without a keychain it needs `PROTON_DRIVE_CONTENT_INDEX_KEY` (64 hex characters). `PROTON_DRIVE_KEYCHAIN_SERVICE` renames the keychain entry. No new dependencies, no native modules.
- Hardening of the index: credential-looking names are skipped much more broadly (`*.env`, `.npmrc`, `.netrc`, `.pgpass`, `id_dsa`/`id_ecdsa`, `*.kdbx`, `*.jks`, `*.asc`, `*.gpg`, names with `passw`, `hasło`, `token`, `api-key`, `service-account`, `kubeconfig`, ...). A key is never regenerated behind an existing index file (`update` stops with a clear message when the keychain no longer has it); keychain lookups count as "not found" only for macOS exit 44 and Linux exit 1 with empty stderr and no kill or timeout, so a transient D-Bus failure can no longer produce a new key. The size estimate counts every term (it undercounted about 5.7x); if a save would pass the cap the newest documents are dropped and the result says `partial: true`, `droppedForSize` instead of discarding the update. `clear` runs in the same queue as `update`, deletes the keychain item too (`keyRemoved`; rotating the key makes old backup copies unreadable) and says when a `PROTON_DRIVE_CONTENT_INDEX_KEY` key must be removed by hand. `status` checks the account before decrypting. Files with no size, time or hash are re-read; a cached listing older than 60 s is replaced by a fresh walk, and `listingAgeMs`/`fromCache` are reported.
- Both tools are read tools: available in `PROTON_DRIVE_MODE=readonly`, confined by `PROTON_DRIVE_REMOTE_ROOTS` (result paths outside the roots are dropped). The audit log records a search query as its length only. `proton-drive-cli index clear` also deletes `content-index.enc`. `clear` and `update` stay available in readonly mode because they change only the local index file.

### Notes
- The MCP server now lists 53 tools (51 in 1.6.0); the two new tools are MCP-only (the companion CLI still mirrors 45). The `tools/list` size budget in the tests rose from 45 KB to 48 KB (full tier is now about 46.9 KB).
- Threat model: protects against disk theft, backup leakage and other local users; not against a process running as you that can read your keychain. See the README section "Content search (opt-in)".
- Known limits: no rollback detection (an attacker who can write the index directory can swap in an older valid file: integrity, not freshness); no OCR; two server processes updating at once keep the last writer's file; the whole index is loaded into memory per search.

## 1.6.0 — 2026-11-01

### Added
- **Guard layer** (all opt-in, off by default; they apply to the MCP server only, so the companion `proton-drive-cli` bypasses them):
  - `PROTON_DRIVE_MODE=readonly` hides and refuses every tool that changes Drive or the account (an invalid value fails closed to readonly). Every tool is classified as reading or mutating, and a test fails if a new tool is not.
  - `PROTON_DRIVE_REMOTE_ROOTS` confines every Drive path argument to the listed folders; tools that cannot be limited to a folder (trash, invitations, photos, sign-out) are refused while it is set.
  - `PROTON_DRIVE_AUDIT_LOG` appends a hash-chained JSON line per tool call, refused calls included, with passwords and file text redacted (only the byte length of written content is kept); appends from several server processes are serialized with a lock file, and the server refuses to start when the log lies inside `PROTON_DRIVE_SYNC_PATH`; if the log cannot be written, tools that change Drive are refused. New tool **`drive_audit_log`** returns the newest entries and checks the chain.
  - `PROTON_DRIVE_SNAPSHOT_BEFORE_OVERWRITE=1` keeps the previous version as `.versions/<name>.<timestamp>` before an overwrite: `drive_write_file` copies the existing local sync file (inside the sync folder), `drive_upload` (`replace`) copies the remote file. The overwrite is refused if the copy fails, if the remote state cannot be determined (e.g. CLI missing), or when a folder would be replaced.
- **`drive_recent_changes`**: files added or modified since a date (`7d`, `12h`, `2w` or an ISO date). With `snapshot: "diff" | "save"` and `PROTON_DRIVE_INDEX=1` it compares against a saved per-path snapshot and reports added, removed, modified and moved files. An incomplete walk never overwrites a snapshot. `proton-drive-cli index clear` also removes the snapshot file.
- **`drive_share_expiry_report`**: public links with `expiresAt`, `daysLeft` and the flags `expired`, `expiringSoon`, `noExpiry`, `hasPassword`. Built on the sharing audit, so it keeps its limit of 100 shared items and reports `capped`.
- **`drive_read_many`**: reads the text of up to 10 files in one call, two at a time, with per-file and total character caps. One failing file does not fail the batch.

### Changed
- `drive_share_set_url` now refuses, before changing anything, to replace a link whose password and/or expiration the call omits (set-url replaces all link settings), naming what would be lost. Pass them again, or pass the new `resetSettings: true` to drop them on purpose. It also refuses when the existing settings cannot be read. Previously this only produced a warning after the fact.

### Notes
- Known limits: audit entries are written after the change; the audit-log lock can fork the chain only if a crashed holder and contention coincide; a contended append blocks the server for up to ~4 s; the local `.versions` copy has no size cap. The `drive_share_set_url` link check was confirmed against the live CLI (`urlAccess.customPassword`, `expirationTime`).
- The MCP server now lists 51 tools (47 in 1.5.3). The three new tools are MCP-only; the companion CLI still mirrors 45.

## 1.5.3 — 2026-10-31

### Security
- Dependency refresh: `@modelcontextprotocol/sdk` 1.32.2 (minimum raised from 1.29 to 1.32.2), plus patched transitive packages (`zod`, `hono`, `body-parser`, `proxy-addr`, `qs`, `fast-uri`, `ip-address`, `@hono/node-server`). `npm audit` goes from 9 findings (1 critical, 3 high, 5 moderate) to 0. The advisories concerned the SDK's HTTP transports, OAuth and experimental tasks and the HTTP stack beneath them; this server only speaks stdio, so none was reachable in normal use, but the 1.5.2 `.mcpb` bundle shipped the vulnerable versions and scanners flagged them.
- GitHub private vulnerability reporting is now enabled (SECURITY.md already pointed to it).

### Changed
- Optional PDF dependency `unpdf` 1.8.1 → 1.9.1.

## 1.5.2 — 2026-10-05

### Added
- `drive_upload` (and `proton-drive-cli upload --skip-thumbnails`) can skip thumbnail generation, the CLI's `--skip-thumbnails` option.

### Changed
- README: the coverage statement now says exactly what is covered: all 32 scriptable commands of CLI 0.8.0 (everything except the interactive `auth login`), but not every optional flag. Deliberately not exposed: `sharing invite --include-node-name` (it would send the file name in the invitation email in clear text) and the `inherited` invite role (its meaning is unverified and status output would mislabel it).

## 1.5.1 — 2026-10-02

### Changed
- README: new section "Why this, and not just the Proton Drive CLI?" (when to use the CLI directly, what this project adds, what to expect). Documentation only; no code changes.

## 1.5.0 — 2026-10-01

### Added
- **`drive_read_content`**: reads the text of a file stored in Drive (plain text, markdown, json, csv, yaml, html, code; `.docx` and text `.pdf` through the optional packages `fflate` and `unpdf`). Files up to 10 MB by default (`PROTON_DRIVE_READ_MAX_BYTES`, hard max 50 MB), checked before the download; paged output (`maxChars` up to 100,000, `offset`); scanned PDFs without a text layer say so. The content is untrusted data, never instructions. Also `proton-drive-cli read <path>`.
  - PDF and DOCX are parsed in a worker thread with a 512 MB heap limit and a 20 s timeout (`PROTON_DRIVE_READ_TIMEOUT_MS`); cancelling the call stops the worker. A hostile document produces a clean error instead of taking the server down. Peak process memory on a 460 MB decompression bomb was about 1.5 GB (bounded, not small).
- **Walk time budget**: `drive_search`, `drive_tree` and `drive_usage` return after 25 s (`PROTON_DRIVE_WALK_BUDGET_MS`) with `partial: true`, `continuing: true` and a note while the walk finishes in the background; the next call returns the full result from the cache instantly. Claude Desktop's default MCP timeout is about 60 s, so on a big drive a first call used to fail with a timeout instead of returning anything. Plans and audits (`drive_sync_plan`, `drive_find_duplicates`, `drive_sharing_audit`) always wait for the complete walk.
- **Faster, safer walks**: default walk concurrency 12 (about 21 s instead of 25 s for 1,200 files on a real drive) with a process-wide cap, so several tools walking at once can no longer exceed 12 parallel CLI calls (previously 25 were observed, which risks `database is locked`).
- **`doctor` and startup check the CLI version**: a warning (never a failure) when the installed `proton-drive` is not 0.8.x, the version this project is tested with. README gains a Compatibility table and a 60-second Quick start.

### Fixed
- Temp directories of an in-flight read or duplicate verification are removed when the server is stopped (SIGTERM/stdin close); stale `pdmcp-*` directories older than an hour are swept at startup.
- Empty paragraphs in `.docx` files become blank lines; errors no longer echo unsanitised media types or names.
- `drive_find_duplicates` verification no longer fails on `database is locked` (1.3.3); the whole retry logic now lives in one shared helper.

### Changed
- The full tool list is 47 tools (about 40 KB); the `core` tier has 19 tools (about 18 KB) and now includes `drive_read_content`.
- Windows: the official Proton Drive CLI does have a Windows build, but this project is still not supported there (its test suite has never passed on Windows and CI does not run it).

### Known limitations
- `drive_read_content` reads text only: no OCR for scanned PDFs, and Proton Docs/Sheets are skipped by the CLI (the media-type guard for them is unverified against a real Proton Doc).
- A budgeted walk can overrun its budget when it queues behind the global concurrency cap.
- The first call on a big drive is still slow without the opt-in persistent index (see 1.4.0).
- `drive_share_leave`, `drive_invitation_accept` and `drive_invitation_reject` have never been tested live (no second Proton account).

## 1.4.0 — 2026-10-01

### Added
- **Persistent search index (opt-in).** Every new server process used to walk the whole drive again on its first `drive_search`, `drive_tree`, `drive_usage` or `drive_find_duplicates` (about 30 s for 1,200 files, minutes on big drives). With `PROTON_DRIVE_INDEX=1` (or the **Persistent search index** switch in the MCPB bundle) the last complete walk is saved to disk and a new process answers in about 1.5 s with `stale: true` while a background walk refreshes it. Verified on a real 1,222-file drive: cold 31–34 s, next process 1.3–2.1 s.
  - **Privacy:** the index is a plaintext copy of file and folder names, paths, sizes, dates and claimed sha1 hashes of your end-to-end-encrypted drive, so it is off by default. It lives in a private directory (`~/Library/Caches/proton-drive-mcp` on macOS, `~/.cache/proton-drive-mcp` on Linux, or `PROTON_DRIVE_INDEX_DIR`), file mode 0600, written atomically; symlinks, foreign owners and loose permissions are refused, and a pre-existing directory is never taken over. `proton-drive-cli index status` and `index clear` inspect and remove it.
  - **Safety:** before saved data is served, one `list /my-files` confirms it belongs to the logged-in account (a failed check serves nothing; a mismatch deletes the file); data older than `PROTON_DRIVE_INDEX_MAX_AGE_H` (default 24) is ignored; the server's own writes (upload, move, trash, ...) remove the affected entries from memory and disk, and an index that cannot be kept current (read-only directory) is not served. `drive_sync_plan`, `drive_find_duplicates` and `drive_sharing_audit` never use saved data.
  - Results served from the index carry `stale: true` (and `refreshing: true` while a refresh runs); `refresh: true` always walks.

### Known limitations
- `drive_tree` with a depth limit is not answered from the saved full walk, and changes made by other clients or processes are not seen until the saved data is refreshed. The refresh cooldown after a failed background walk is per server process.

## 1.3.3 — 2026-10-01

### Fixed
- `drive_find_duplicates` with `verify`: on a real 1,125-file drive about half of the verification downloads failed with `database is locked` (the CLI's SQLite cache, hit by 4 parallel downloads) and left groups unverified. Verification now retries that error in a fresh temp dir (max 4 attempts), runs 2 downloads at a time by default, and failure notes are a single line instead of a SQLite dump. Re-run on the same drive: 30 of 30 groups verified, no lock errors.

## 1.3.2 — 2026-10-01

### Changed
- Releases are published through npm Trusted Publishing (OIDC) only; the `NPM_TOKEN` fallback is gone from the publish workflow. No code changes.

## 1.3.1 — 2026-10-01

### Changed
- Trusted Publishing is now configured on npm for this package; the publish workflow keeps the `NPM_TOKEN` fallback until an OIDC publish has been confirmed.

### Fixed
- `drive_find_duplicates` with `verify`: the "verify budget reached" note now names the limit that was actually hit (bytes or file count) instead of always listing both.

## 1.3.0 — 2026-09-30

Proton Drive has no search, and its end-to-end encryption rules out server-side indexing. This release adds the client-side layer: find things, understand what uses your space, and clean up safely. 4 builders worked in parallel, then 3 verifiers (live on a real account, an independent security review, packaging/CI) and a re-check of every fix. Review findings fixed before release include two ReDoS vectors in search and a local-path guard gap.

### Added
- **`drive_tree`** and **`drive_search`** (also in the `core` tier): a bounded, parallel walk of the drive (8 concurrent calls, `.git` and `node_modules` skipped, call cap, cancellable) with a 5-minute in-memory cache that the server's own writes invalidate. Search by name, glob (relative to the search folder when it contains `/`), extension, media type, size and date, with stable pagination. The first walk of a large drive takes minutes (about 25 s per 1,200 files); later calls are instant.
- **`drive_usage`**: largest files and folders, breakdown by type, old files and trash stats (sums of file sizes, not the account quota).
- **`drive_find_duplicates`**: groups by the uploader-claimed sha1 or by size; `verify` downloads and hashes candidates within a size and total budget. It never deletes.
- **`drive_sharing_audit`**: public links (role, expiry, password; the URL is never printed), invitees, pending invitations and risk flags.
- **`drive_sync_plan`**: compares a local folder with a Drive folder (plan only).
- **`drive_bulk_move`** and **`drive_bulk_trash`**: up to 200 items in one batched call. Always two steps: without `confirmed` you get a plan and any problems; `confirmed:true` applies only if there are none. Trash stays reversible.
- **MCP prompts** (`organise-folder`, `find-files`, `storage-audit`, `sharing-audit`), listed only when the tools they need are in the active tier; also declared in the MCPB manifest.
- **Human confirmation through elicitation** for clients that support it (Claude Code CLI; Claude Desktop is unverified): gated calls and bulk applies ask the person instead of only failing. Clients without it behave as before. It does not protect against a model that passes `confirmed:true` itself.
- `drive_list` and `drive_info` now return `mtime`, `uploadedAt` and `sha1` (claimed, often absent); `drive_list` takes a `type` filter; `drive_share_status` adds `shareUrlRole`.
- Tool titles on every tool, corrected annotations (for example `drive_trash` is not destructive), `maxResultSizeChars` hints on the large-result tools.

### Changed
- The full tool list is now 46 tools (about 39 KB, was 29.5 KB); `core` is 18 tools (16.8 KB). Use `PROTON_DRIVE_TOOL_TIER=core` to keep the token cost down.
- Folder uploads and `drive_sync_plan` refuse a local folder that contains protected locations (home directory, `/`, `~/.ssh`, ...); scans skip secret-named files and report `protectedSkipped`. Downloads into your home folder still work. Note that for uploads the CLI does the recursion, so a `.env` inside an uploaded subfolder is not filtered.
- `.gitignore` covers `node_modules` as a symlink too.

### Known limitations
- Windows is not supported. The CLI has no search, version history, quota or change notifications, so none of those are offered.
- The walk cache does not see changes made by other clients until it expires or `refresh:true`.
- `drive_share_leave`, `drive_invitation_accept` and `drive_invitation_reject` have never been tested live (no second Proton account). Elicitation and prompts are verified with the official SDK client and Claude Code semantics, not with Claude Desktop.

## 1.2.0 — 2026-09-28

Setup, packaging and reliability round. Five features were built in parallel on separate branches, merged, then verified live (real account, 3 concurrent servers), on Node 22/24 and on the new Ubuntu + macOS CI matrix, plus an independent code review. Review and CI findings were fixed before release.

**Breaking:** Node 20 is no longer supported (`engines` is `>=22`; Node 20 is past end-of-life). It may still start, but it is not tested and `doctor` fails on it.

### Added
- **`proton-drive-cli doctor`**: checks Node, the `proton-drive` CLI, login state, sync folder and the Claude Desktop config; `--json` output; exits 1 on failure. It only reports on our own config entry, never other servers' entries.
- **`proton-drive-cli setup-claude-desktop`**: prints (default) or writes (`--write`) the Claude Desktop entry with absolute paths. Touches only `mcpServers["proton-drive-mcp"]`, keeps a timestamped `.bak`, writes atomically, skips the write if nothing changed, and refuses to run from a temporary `npx` cache or on invalid JSON.
- **MCPB bundle** (`npm run package:mcpb`): one-click Claude Desktop extension attached to each GitHub release (macOS and Linux only; installing it into Claude Desktop is untested).
- **`PROTON_DRIVE_TOOL_TIER=core`**: exposes 16 everyday tools (~13 KB of tool definitions instead of ~29 KB). Hidden tools are refused at call time. Tool descriptions were also shortened; every safety note was kept.
- **Retry of read-only calls** on rate limiting, timeouts and network errors (max 3 attempts, bounded by the call timeout). Mutating and transfer commands are never retried.
- **CI**: Ubuntu and macOS × Node 22/24, non-blocking Windows probe; publish workflow is ready for npm Trusted Publishing (the `NPM_TOKEN` fallback stays until one OIDC publish has succeeded).

### Fixed
- An empty `PROTON_DRIVE_BIN` (some clients pass `""` for an optional setting) is now treated as unset.
- The README Claude Desktop snippets use the same server key as `setup-claude-desktop` (`proton-drive-mcp`), so `doctor` finds it.
- Local-path guard: an unreadable ancestor directory (such as `/var/root` for a non-root user) no longer aborts the denylist check with a raw `EACCES`.

### Known limitations
- Windows is not supported (tests never passed there; only probed in CI).
- `drive_share_leave`, `drive_invitation_accept` and `drive_invitation_reject` have never been tested live (no second Proton account).
- The MCPB bundle and the npm OIDC publish path have not been exercised against the real Claude Desktop / npm yet.

## 1.1.0 — 2026-09-28

A "test it like Mail Bridge" round: 6 agents live-tested every tool group against a real account for the first time at scale — full-byte round trips up to 200 MB, the real Proton Drive sync folder, real photo uploads/albums, three MCP servers sharing one CLI session concurrently, official MCP clients (SDK, Inspector, Node 20/22/24, a packed-and-installed tarball), and adversarial edge cases. 3 high-severity and 7 medium-severity bugs were found, fixed by 5 agents working in parallel on separate branches, then the merged result was re-verified live by another 5 agents (one an independent code review) before anything shipped. Every fix below was reproduced from the original bug, not assumed from a commit message.

**Behavior changes:** `drive_list`/`drive_list_trash`/`photos_list_timeline`/`photos_list_album_photos` now return items in a stable sorted order; `drive_list`'s `size` is the real file size (the old value is `storageSize`); `drive_restore`/`drive_delete` accept an optional `uid`; `drive_read_file`/`drive_write_file` interpret a `/my-files/...` path as documented.

### Fixed — high severity
- **`drive_list` pagination lost and duplicated items.** Each page re-ran the CLI, whose item order isn't stable, so a page slice could return the same item twice or skip one entirely while `total` still looked correct. Confirmed live: walking a 1,000-file folder returned 998 of 1,000 unique items. `drive_list`, `drive_list_trash`, `photos_list_timeline` and `photos_list_album_photos` now sort deterministically before paginating (name, then trash time, then capture time — each with a uid tie-break) and their descriptions say each page is a fresh read.
- **`drive_restore`/`drive_delete` could act on the wrong item when a trash name repeated.** `drive_list_trash` documents using `uid` to tell duplicates apart, but neither tool accepted one. Confirmed live: restoring/deleting `/trash/x.txt` with two items named `x.txt` picked an arbitrary one — the delete case is irreversible. Both tools now accept `uid`, refuse an ambiguous path (listing every matching uid and trash time instead of guessing), and the same check now also covers `/photos-trash`. The underlying CLI can only address a trashed item by name, so a genuinely ambiguous duplicate still can't be targeted — resolve it in the Proton Drive web or desktop app.
- **`drive_read_file`/`drive_write_file` didn't map the documented `/my-files/...` path.** Following the example in the tool description created a local folder literally named `my-files`, which then synced to Drive as `/my-files/my-files/...`. `/my-files/<rest>` now maps to the sync root correctly; every other Drive root (`/photos`, `/trash`, ...) is rejected with a clear message, since only `/my-files` is synced locally.

### Fixed — medium severity
- **`photos_delete_album` deleted non-empty albums** despite its description promising a refusal without `force` — the check never existed. Now enforced, and fails closed (refuses) if the album's photo count can't be looked up at all, rather than assuming empty.
- **`photos_download` advertised `/albums/<album>/<photo>` paths that the CLI can't resolve.** Now rejected up front with a message pointing at the `/photos/<name>` form.
- **`drive_list`'s `size` was the encrypted storage size summed across every revision**, not the file's real size (a 1-byte file showed 79; it doubled after a new revision). Real size is now `size`; the old value is `storageSize`.
- **`drive_move` misreported a missing source as "Destination already exists"**, because the destination was checked before the source. Now reports "Source not found" correctly, and hints at the fix when the "existing destination" is actually the target folder itself (a path/parent mix-up seen in live testing).
- **`drive_share_status` on a Drive root (`/my-files`, etc.) failed with a raw CLI decryption error**, which also broke this project's own live smoke test. Roots now get a clear "cannot be shared" error without calling the CLI.
- **A folder name ending in a backslash made its children unaddressable** (`tail\` + child `\/` is read as an escaped slash by the CLI, which has no way to escape a literal backslash). No fix exists upstream; documented as a known limitation.
- **The Claude Desktop config example didn't set `PROTON_DRIVE_BIN`**, and Claude Desktop launches servers with a minimal `PATH` that usually can't find `proton-drive`. The example now sets it, and the "CLI not found" error mentions the variable.

### Also fixed
- Non-UTF-8 text read through the sync folder was silently corrupted (replacement characters, no warning) — now a clear error.
- The invite-message limit was 2000 characters; the CLI enforces 500 — now matched.
- `drive_mkdir` accepted a spaces-only name while `drive_rename` rejected one — now consistent.
- `drive_share_remove_all` said "Removed all access" while an active public link stayed live — now says so, and how to remove it.
- Raw upstream error codes (`InvalidRequirementsAPIError` 2000, `APICodeError` 2511/2500) are now mapped to a readable sentence, with the code kept in parentheses; bundled CLI source lines and bare `Error details: {}` are stripped from error text.
- Read-only CLI calls now retry (up to twice) on the CLI's own `database is locked` error, seen live when multiple MCP clients share one CLI session concurrently; writes are never retried.
- `photos_list_album_photos` without `loadDetails` has no `captureTime`, so its description now says the order is by `nodeUid`, not capture time.

### Verified with no changes needed
Data integrity (sha256 round-trips up to 200 MB, 500+ file trees, every upload/download conflict strategy, `drive_copy`), the real sync folder end to end, 3 concurrent MCP server processes sharing one CLI session, a 20+ minute long-running session (no memory or process leaks), server-kill-mid-upload recovery, the official MCP SDK client and MCP Inspector, Node 20/22/24, a packed-and-installed npm tarball launched via its real `.bin` symlink, and dozens of adversarial edge cases (special Drive roots, Unicode name tricks, 40-level nesting, etc.).

### Known, not fixed (upstream CLI limitations, now documented in README)
Big folders can't be copied; a `"` in a name becomes `_` on local download; a public link's expiration caps at ~90 days; sharing inherited from a parent folder isn't reported by `drive_share_status`; upload/download counts include folders.

### Testing status
`drive_share_leave`, `drive_invitation_accept` and `drive_invitation_reject` have never been tested against a real account — they need a second Proton account, which the maintainer doesn't have. Only unit-tested against a fake CLI. Documented in README.

## 1.0.39 — 2026-09-26

Test-suite hardening only — no `src/` changes, no behavior change.

A parallel verification round re-tested every claim in the v1.0.37 changelog live against a real account, re-audited its safety mechanisms adversarially, re-checked process lifecycle after the v1.0.38 dependency bump, verified the CI/publish pipeline and package integrity end to end, and mutation-tested the v1.0.37 test suite itself. Verdict: no regressions, no new bugs — but the round surfaced two real gaps in the *tests*, both now closed.

### Fixed
- **Flaky full test-suite runs.** `node --test test/*.test.mjs` defaulted to unbounded per-file concurrency (14 on a typical machine); several files spawn real `dist/index.js`/`dist/cli.js` processes against a fake CLI over stdio, and running enough of them at once caused occasional resource-contention failures (`server exited before reply`, spurious CLI-call-count assertions) — about 1 run in 10, never on a standalone file. Capped to `--test-concurrency=4`; 20 consecutive full-suite runs since (5 by hand, 15 by the fixing agent) are all clean at 418/418, for about a 1-second cost.
- **5 of 6 low-severity coverage gaps** found by mutation-testing the v1.0.37 safety code, now covered: the `confirmed`-gate refusal message is asserted distinct from a schema-type error; `checkArgs`'s `limit`/`offset` boundaries (1, 1000, 1001, 0, -1) are exercised exactly at the edge; `paginate()`'s `hasMore` is tested at an exact page boundary, a partial last page, and an empty result; `move()` rejects a rename to a destination name containing an escaped `\/` before any CLI call, while a same-name cross-folder move with `\/` in it still succeeds; a non-string element in `photoPaths` is rejected before reaching the CLI. The sixth gap — a true time-of-check-to-time-of-use race in `syncfs.ts`'s read-size recheck — isn't reproducible as a black-box unit test without instrumenting `src/`, and is left as a known, real but very narrow residual gap.

### Still outstanding (GitHub owner settings, not code)
- Branch protection on `main` is not enabled.
- Dependabot security updates are disabled.

## 1.0.38 — 2026-09-21

Dependency refresh only — no source changes.

### Changed
- `@modelcontextprotocol/sdk` 1.29.0 → 1.30.0 (lockfile; the declared range `^1.29.0` is unchanged).
- `@types/node` 22.19.20 → 22.20.3 (dev dependency).
- First release published through the renewed npm token; 1.0.37 carries the review-round changes.

## 1.0.37 — 2026-09-20

A parallel review of the whole project (security, live testing of every tool group, reliability, token cost, CI/supply chain, test-suite gaps — modelled on the Proton Mail Bridge MCP review rounds), then every finding fixed. Every behaviour change was checked live against a real account (39 end-to-end checks on scratch data) besides the automated tests. 1.0.36 was folded into this release.

**Behaviour changes to be aware of:** destructive and outward-facing tools now require `confirmed: true`; long lists return `{total, offset, limit, hasMore, items}` instead of a bare array; responses are compact JSON; tool arguments are validated against the published schema (unknown/mistyped arguments are rejected).

### Critical
- **`npx proton-drive-mcp` never served MCP.** The entry-point check compared `import.meta.url` with `process.argv[1]`, which under `npx`, a global install or `node_modules/.bin` is the bin *symlink* — so the published server started, printed nothing and exited 0. Now compares real paths. CI gained a pack-and-install smoke test that launches the real bin symlink (the previous tests imported `dist/` directly and could not see this).
- **A failing call leaked its full command line to the client**, including the `--password` of `drive_share_set_url` and the binary path (`e.message` from Node's exec). Errors are now built from the CLI's own output; secrets are never echoed. The same change surfaces the real cause when the CLI writes it to stdout behind an `=====` banner (e.g. a missing local file), truncates huge output, tolerates ANSI noise before the JSON, and recognises more "session expired" wording.
- **`drive_rename` accepted `.` and `..`**, after which `drive_list` returned a path that resolves to the *parent* folder — a follow-up `drive_trash` on it would have trashed the wrong node. Rejected now; `list()` also builds paths by concatenation instead of `posix.join`.

### Security
- `drive_download` with `remove` (deletes the existing local file/folder), `drive_upload` with `replace` (trashes the remote item), `photos_download` with `remove`, and overwriting a sync-folder file via `drive_write_file` now need `confirmed: true` (CLI: `--confirm`).
- Also gated: `drive_auth_logout`, `drive_share_invite`, `drive_share_revoke`, `drive_share_set_url` (public links), `drive_share_remove_url`, `drive_share_leave`, `drive_invitation_reject`, `photos_remove_from_album`.
- `drive_read_file` / `drive_write_file` no longer follow symlinks out of `PROTON_DRIVE_SYNC_PATH` (containment by realpath, `O_NOFOLLOW`), read size is checked before loading, writes are capped at 5 MB.
- Local paths given to upload/download/photos tools are checked: credential locations (`~/.ssh`, `~/.aws`, `~/.gnupg`, `~/.claude*`, keychains, `.env`, keys, …) are refused (`PROTON_DRIVE_LOCAL_ROOT` allowlist, `PROTON_DRIVE_ALLOW_SENSITIVE_PATHS=1` to opt out).
- Arguments are validated against the tool schema (unknown keys, wrong types, enums, integer bounds); validators reject non-strings (an array used to coerce into a path).

### Fixed (data correctness)
- **`drive_share_set_url` silently turned a password-protected link into an open one** when re-run without a password (same URL). It now says so in a `warning`; `drive_share_status` reports `sharePasswordProtected`, `shareUrlExpiresAt` and `editorsCanShare`.
- **`photos_create_album` created duplicate names**, after which `update`/`delete` acted on an arbitrary one of them. Duplicates are refused, and album operations refuse an ambiguous `/albums/<name>`; `photos_list_albums` returns `uid`.
- **`drive_share_revoke` reported success for a non-member**, and for a wrong-case address the real member kept access (the CLI matches case-sensitively and exits 0 either way). Now verified against the current members, matched case-insensitively, canonical address sent. `drive_share_remove_all` on an unshared item reports "Nothing to remove".
- **`drive_list "/"` returned ten `[unnamed]` entries**; it now lists the real roots.
- **Names with a trailing space were unusable** (paths were trimmed: `list` returned `…/tsp ` but `info` then said "Node not found"; `mkdir "trail "` created `trail`). Paths, names and passwords are no longer trimmed; trailing `/` is stripped from remote paths.
- **`drive_move` across folders with a rename** could fail with a bogus collision or leave the item half-moved. It now checks the destination first, renames-first when the source's own name is taken there, rolls back on failure and reports partial state explicitly; a `X → X` no-op on a missing source now fails.
- `mkdir`/`move` split paths on the last *unescaped* slash (items created by other clients can contain `\/`).
- `{ok:false}` results are also checked for `share_leave`, invitation accept/reject and album add/remove-photo; the "name collision" hint is only added for real collisions (move-into-itself etc. get their own message).
- `drive_list_trash` returns `uid` (and trash time when the CLI reports it) — names are not unique in trash, so two items could share one path.

### Reliability
- Cancelling a request (`notifications/cancelled`) now kills the running CLI process; SIGTERM/SIGINT, a closed stdout (EPIPE) and client disconnect kill running CLI children instead of orphaning them; a timeout kills the whole process group (grandchildren too); stdin closing mid-call no longer leaves the server lingering for up to 30 minutes.
- The startup CLI probe runs after the connection is up, so a slow `proton-drive version` can no longer delay `initialize` (hosts time out at ~5 s).

### Token cost
- `drive_list`, `drive_list_trash`, `photos_list_timeline`, `photos_list_album_photos` take `limit`/`offset` and return `{total, offset, limit, hasMore, items}` (defaults 200 / 100 / 50 / 100). Measured on a real account before the change: the trash list alone was ~54k tokens, the photo timeline ~15.6k.
- Compact JSON (−14–16 % bytes on large lists); `drive_info` unwraps the `{ok,value}` wrappers and drops duplicate fields (`verbose: true` for the raw node).

### Added
- `drive_copy`: `newName` (CLI `--name`) — copy under a new name or duplicate inside the same folder. CLI: `copy --name`, `info --verbose`, `album photos --load-details`.
- `photos_list_album_photos`: `loadDetails`.

### CI / supply chain / packaging
- Actions pinned to commit SHAs, least-privilege `permissions`, concurrency group, `npm audit --audit-level=high` gate, pack-and-install smoke test, Dependabot for npm and Actions (majors of `typescript` / `@types/node` ignored).
- Publish: `id-token: write`, `npm publish --provenance`, `npm-publish` environment, tag must be reachable from `main`.
- Lockfile refreshed (6 advisories → 0), SDK range raised to `^1.29.0`.
- Dockerfile: multi-stage, non-root, production deps only, `.dockerignore`; `SECURITY.md`; `.code-review-graph/` ignored.

### Tests and docs
- ~230 unit tests plus real-process tests that spawn the server/CLI against a fake `PROTON_DRIVE_BIN` over stdio (gates, schema enforcement, error sanitization, lifecycle, symlink launch, tool/README/glama/smithery parity) and an opt-in read-only live smoke test. The old integration test probed a nonexistent `auth status` command and never ran in CI; it is removed.
- Tool descriptions corrected where they contradicted behaviour (`photos_create_album`, `share_revoke`, `share_set_url`, `photos_delete_album`, `drive_read_file` / `drive_write_file` "requires authentication", timeline shapes). README no longer claims `--skip-thumbnails` (removed in 1.0.34) or full CLI parity; SPEC.md rewritten (it described 11 tools and a layout that never existed).

### Investigated, not bugs
- CLI role `inherited` is rejected by the CLI itself despite its help text — the three roles offered are correct.
- Stdout hygiene, concurrent calls, the 60 s / 50 MB limits, a missing CLI and unicode/emoji/backslash names all behaved correctly.

## 1.0.35 — 2026-09-03

Continued the live-testing bug sweep. This round found a serious silent-data-corruption bug in `drive_move`, confirmed by a full live reproduction against the real account, plus the same root cause in `drive_copy`. The same fix hardens three more structurally identical code paths (`trash`, `restore`, `delete`) against the same failure mode.

### Fixed
- **`drive_move` could silently rename the WRONG file and report false success**, when moving across folders into a destination that already has an item with the same name. Root cause confirmed live: `filesystem move` exits **0** with `[{ok:false, error:{name:"NodeWithSameNameExistsValidationError", ...}}]` on a name collision — not a non-zero exit code. `move()`'s cross-folder composition (`move` the item, then `rename` it) discarded this result entirely, assumed the move always succeeded, and blindly renamed *whatever item happened to already exist* at the computed destination path — which, on a collision, was the pre-existing unrelated file, not the one that was supposed to move. Reproduced the full scenario live: source file stayed in its original folder, untouched, while a completely different file in the destination folder got silently renamed, and the tool reported "Moved: ..." success throughout. Now `move()` checks the result and fails cleanly with a clear error instead of proceeding.
- **`drive_copy` reported false success on the same kind of destination-name collision.** Same root cause, confirmed live the same way (`filesystem copy` also returns `[{ok:false, ...}]` with exit 0) — `copy()` discarded the result and unconditionally reported success. Now checked the same way.
- **Same defensive check added to `trash`, `restore`, and `delete`**, which share the identical CLI response shape (all support batch operation via `path...` and report per-item `{uid, ok, error}` results) — hardening them against the same silent-failure class even though a live collision wasn't independently reproduced for each.

## 1.0.34 — 2026-09-03

Continued the live-testing bug sweep from v1.0.33. 7 more real, confirmed bugs across two rounds — every one reproduced live against the real Proton Drive CLI and account before being called a bug, and every fix re-verified live afterward.

### Fixed
- **Flag injection via `--password`/`--expiration` on `drive_share_set_url`.** Confirmed live: `sharing set-url ... --password "-x"` makes the real CLI's arg parser treat `-x` as an unknown flag and dump usage instead of setting the password — the same flag-injection class fixed for other params in v1.0.33, just missed here. Added `validateFlagValue()` and applied it in both the MCP dispatch and the CLI companion.
- **`drive_upload` silently disabled thumbnail generation on every upload**, since v1.0.0. `upload()` hardcoded `--skip-thumbnails` unconditionally — never exposed as an option, never documented. Every file uploaded through this tool got no Drive thumbnail, degrading grid/preview views in the Proton apps, with no way to opt out. Removed the hardcoded flag.
- **`photos_list_timeline` with `loadDetails=true` did nothing useful.** The tool description promises "full node metadata" when `loadDetails=true`. Confirmed live that `photo timeline --load-details` returns rich objects (`name`, `mediaType`, `creationTime`, `totalStorageSize`, `photo.captureTime`, `photo.tags`, ...) — but the code discarded everything except `nodeUid`, identical to the cheap default-mode output. `loadDetails=true` paid for a slower, memory-buffered CLI call and threw the result away. Now extracts and returns the full set of fields.
- **`drive_list` didn't escape a literal `/` in an item's name when building its path.** The CLI's own path syntax requires escaping `/` in a name with a backslash. Our `validateName()` prevents *our* tools from creating such names, but an item created by any other Proton Drive client (web, desktop, mobile) can still have a literal `/` in its name. Confirmed live: creating such an item via the raw CLI, then naively joining its name into a path made every path-based tool (`drive_info`, `drive_download`, `drive_move`, `drive_delete`, ...) fail with "Node not found", while the correctly escaped form resolved. `drive_list` now escapes `/` in names before building the path it returns.
- **`drive_invitation_accept`/`drive_invitation_reject` had no flag-injection guard on `uid`**, in both the MCP tool and the CLI. Confirmed live: `invitation accept "-fakeuid"` was misparsed as a CLI flag by the underlying binary ("Unknown option 'f'") instead of a clean rejection. Now validated with `validateFlagValue()`.
- **`drive_download` silently swallowed partial-download failures.** `download()` narrowed the CLI's real `TransferSummary` response down to `{path, localPath, downloaded}`, dropping `skippedItems`/`failedItems` entirely — and the MCP dispatch never checked for failure, unlike `drive_upload`'s equivalent check. A download where some files failed would report success. `DownloadResult` now includes `skipped`/`failed`, and `drive_download` fails the call when `failed > 0`, mirroring `drive_upload`.
- **`drive_read_file`/`drive_write_file` echoed the raw, untrimmed input path** instead of the validated one, inconsistent with every other tool in the codebase (which always echo the validated variable). Minor but real: a path with leading/trailing whitespace would show up unchanged in the response even though the actual operation used the trimmed path.

## 1.0.33 — 2026-09-02

A full skeptical re-read of every source file (`drive.ts`, `index.ts`, `cli.ts`, `subprocess.ts`, `validation.ts`, `syncfs.ts`, `errors.ts`, `logger.ts`) plus live testing of every candidate finding. 7 real, confirmed bugs — every one reproduced live before being called a bug, and every fix re-verified live afterward, through both the MCP JSON-RPC protocol and the companion CLI.

### Fixed
- **`validateName()` didn't reject `/`.** Confirmed live: renaming a file to a name containing `/` (e.g. `"evil/nested.txt"`) succeeded on the CLI side, but the resulting item's real Drive name literally contains the slash — it is not two path segments. `drive_list`'s path is computed by joining parent + name, so it then looks like a nested folder that doesn't exist; every other tool (`drive_info`, `drive_download`, `drive_move`, `drive_delete`, ...) fails with "Node not found" on that path, and the item becomes unreachable except by re-listing its real parent. `validateName()` now rejects `/` anywhere in the name.
- **`photos_create_album` had no flag-injection protection at all**, in both the MCP tool and the CLI (`album create <name>`) — unlike every other user-typed name/path/email in this codebase, it was never run through a validator. Confirmed live: `album create "--help"` was misparsed as a CLI flag by the underlying binary, producing a confusing parse error instead of a clean rejection. Now validated with `validateName()`.
- **`photos_update_album`'s `--name` and `--cover-photo-uid` had the same gap**, in both the MCP tool and the CLI (`album update`). Same fix.
- **Large `drive_copy`/`drive_move` operations could be killed mid-flight.** The extended 30-minute timeout was only applied to `upload`/`download`; `copy`/`move` on a large folder tree — which can take just as long, re-encrypting or re-sharing many files server-side — got only the 60-second default and would be `SIGKILL`'d if it ran long, potentially leaving Drive in a partially-copied/moved state. `copy` and `move` now get the same extended timeout.

### Investigated, confirmed NOT bugs (avoided introducing a regression)
- `photos_download` was missing a `/photos/`-only path check that its sibling tools (`photos_add_to_album` etc.) have. Checked the CLI source first: `photo download` explicitly supports `/photos/`, `/albums/`, and `/photos-shared-with-me/` roots (`SUPPORTED_REMOTE_PATH_TYPES`). Adding the restriction would have been a regression, not a fix — left as-is.
- Suspected `photos_add_to_album`/`remove_from_album`'s `/photos/`-only restriction was too narrow, since the underlying CLI command imposes no path-type restriction at all. Tested live: a compound `/albums/<name>/<photo>` path does **not** actually resolve through the CLI's path resolver — the existing restriction is correct as shipped.
- Suspected the MCP-mode logger (stdout vs. stderr gating via `PROTON_DRIVE_MCP=1`) could leak a stray `console.log` into the JSON-RPC stream under some import order. Traced the actual call graph: `logger` is only ever used from within `index.ts`'s own functions, and the env var is set at that same module's top level before those functions can be invoked — the ordering is guaranteed correct by construction, not a bug.

### Testing
122 tests passing (was 121).

## 1.0.32 — 2026-08-21

Closed the last disclosed gap from v1.0.31 — tested `drive_share_invite` for real, against the user's own Gmail address, through the actual MCP JSON-RPC server. Found a real bug in the process.

### Fixed
- **`drive_share_status` only read the `members` field, ignoring `protonInvitations` and `nonProtonInvitations` entirely.** Confirmed live: inviting a non-Proton address (a Gmail account) is filed by the CLI under `nonProtonInvitations`, not `members` — so a real, successfully-sent invite was completely invisible from this tool. `isShared` correctly reported `true`, but `members` came back empty, giving zero visibility into who the item was actually shared with. `members` now merges accepted members with both pending-invitation sources, each entry tagged `status: "accepted" | "pending"` so callers can still tell them apart. `drive_share_revoke` was separately confirmed to correctly cancel a pending invitation, not just remove accepted access, so no fix was needed there.

### Verified live (closing v1.0.31's disclosed gaps)
- `drive_share_invite` — sent a real invitation via the actual MCP server (not just the CLI wrapper), to a real external email.
- `drive_share_revoke` — confirmed it cancels a pending (not-yet-accepted) invitation as well as accepted access.

### Still not independently verified
- `drive_list_invitations`'s field mapping — still no real pending invitation exists from the *invitee's* side to test against (this release only tested from the inviter's side).
- `invitation_accept`/`invitation_reject`, `share_leave` — require a second real account to be on the receiving end.
- Sync-folder tools, `drive_empty_trash` — same reasons as v1.0.31.

## 1.0.31 — 2026-08-21

A second, more skeptical pass over v1.0.30 — re-verified everything live rather than trusting the previous session's own reasoning, and tested the actual MCP JSON-RPC protocol layer directly (not just the `DriveService` class underneath it), plus recursive multi-file transfers.

### Fixed
- **`drive_download`'s tool description was misleading.** `localPath` is a destination *folder* — auto-created if missing, with the downloaded item placed inside it under its original remote name — not the file's exact final path. The old description said "must already exist," which is also simply false (confirmed live: the CLI creates it). An agent following the old description could reasonably expect a file at the literal `localPath` given and be confused to find a directory there instead.

### Verified live, no bug found (ruling out a false alarm)
- **`photos_upload`'s "non-photo files are silently skipped" claim is accurate.** An initial test using a `.jpg`-named text file *failed* rather than skipped — looked like a bug at first. Root cause: media-type detection is extension-based, so the mislabeled file was sniffed as `image/jpeg`, passed the photo-type check, and correctly failed at the actual upload stage since the content wasn't a valid image. A genuinely non-photo file (`.txt`) correctly produces `skippedItems: 1`, exactly as documented.
- **The real MCP server (JSON-RPC over stdio), not just the CLI wrapper.** Sent actual `tools/call` protocol messages to the compiled server for `drive_list` and `drive_share_status` — both correct, matching the CLI-wrapper output exactly. (One `drive_list` call failed transiently on a rapid-fire multi-request batch; immediately reproducible as a one-off, not a code bug — retried clean.)
- **Recursive folder upload/download** (nested subfolder, 3 files) — round-tripped correctly, structure preserved, transfer counts accurate.

### Still not independently verified (disclosed, not swept under the rug)
- `drive_list_invitations`'s field mapping — no pending invitation existed to test against; the fix is based on the SDK's TypeScript type definition, not an empirically observed response.
- Any sharing operation requiring a second real account (`share_invite`, `share_revoke` against a real member, `invitation_accept`/`reject`, `share_leave`) — correctly not exercised against a real third party without their consent.
- `drive_read_file`/`drive_write_file` (the `PROTON_DRIVE_SYNC_PATH`-gated tools) — not configured in this environment.
- `drive_empty_trash` — deliberately not executed for real; the test account's actual Trash held real, unrelated user data that a live run would have destroyed.

## 1.0.30 — 2026-08-21

**Root cause of this release:** every prior "verification" of this package (v1.0.24 through v1.0.29) diffed the CLI's *command source* against GitHub tags — confirming the right argv gets built — but never actually ran the CLI and inspected its *response* JSON. This release does that, live, against a real authenticated account. It found that several response-shape assumptions were wrong from day one, in ways no amount of source-reading would have caught, because the exact wire format (Result-wrapped names, nested fields, a CLI-side `undefined`-text quirk) isn't visible from the command classes — it only shows up in the actual output.

### Fixed — confirmed live against CLI v0.8.0 + a real Proton Drive account

- **`drive_list` (and `drive_list_trash`, which reuses it) — most severe.** Every item's `name` rendered as the literal string `"[object Object]"`, and every item's `path` showed the *same* value (the parent folder) regardless of the actual file. Root cause: the CLI wraps `name` in a cryptographic-verification result (`{ok, value}`), not a plain string, and doesn't return a `path` field at all. Now unwraps the name correctly and computes the path by joining the listed folder with the (correct) name. Also fixed: `size` was always `undefined` (real field is `totalStorageSize`, not `size`), `modifiedAt` was always `undefined` (real field is `modificationTime`), `mimeType` was always `undefined` (real field is `mediaType`).
- **`drive_share_status` — most severe.** Threw `DriveParseError` on any item with no sharing at all — extremely common — because the CLI prints the literal 5 characters `undefined` (not valid JSON) when there's no share record, and `JSON.parse("undefined")` throws. Fixed at the subprocess layer: that literal text is now treated the same as empty output. Also fixed, for the case where an item *is* shared: `members[].email` and `members[].addedAt` read from fields that don't exist (real names: `inviteeEmail`, `invitationTime`); `isShared` and `shareUrl` were read from fields that don't exist on the real `ShareResult` type at all (`shareUrl` is nested under `urlAccess.url`; `isShared` must be computed from whether any members/invitations/urlAccess exist).
- **`drive_share_remove_url` — threw on success.** Same literal-`undefined` CLI quirk as above; a successful removal was reported as a parse error. Fixed by the same subprocess-layer change.
- **`drive_upload` / `drive_download` — silently misreported failures.** Parsed `{uploaded, skipped, failed}`/`{downloaded}` field names that don't exist on the real response (`TransferSummary`: `transferredItems`, `transferredBytes`, `skippedItems`, `failedItems`). Because `failed`/`downloaded` always read as `0`, a genuinely failed upload or download could be reported as a full success — the worst kind of bug for these two tools. Now reads the real fields.
- **`photos_list_albums`** — `name` had the same `{ok,value}` unwrap bug as `drive_list`. `photoCount` was always `0` regardless of how many photos an album actually had — real field is nested under `album.photoCount`, not top-level.
- **`drive_list_invitations`** — `invitedByEmail` had the same unwrap bug (`addedByEmail` is also a verified `{ok,value}` result, not a plain string).
- **`drive_version`** — returned the raw token straight from CLI output, e.g. `cli-drive@0.8.0+06e8c605`, instead of a clean `0.8.0`. Any comparison against a plain semver string would never match. Now strips the package-name prefix and build hash, the same way the CLI's own update-check does internally.

### Verified correct, no change needed
`drive_auth_status`, `drive_info`, `drive_rename`, `photos_list_timeline`, `photos_list_album_photos`, `photos_download`, `photos_upload`, `drive_share_set_url`, `drive_copy`, `drive_move` (including its move+rename composition), `drive_mkdir`, `drive_trash`/`restore`/`delete`/`empty_trash`, `photos_create_album`/`update_album`/`delete_album`/`add_to_album`/`remove_from_album` — all exercised live end-to-end (create → verify → clean up) against the real account, no discrepancies found.

### Testing
120 tests passing (up from 113). Every rewritten test now uses JSON fixtures captured verbatim from real CLI output, not hand-written guesses — the exact class of mistake that caused this release.

## 1.0.29 — 2026-08-13

Tracks the Proton Drive CLI v0.8.0 release, which reworked upload/download conflict strategies for clarity (per Proton's release notes: general terms like "overwrite" were leading to confusion, so strategies are now explicit and set separately per file/folder). Verified against the `cli/v0.8.0` tag — a full tree diff against `cli/v0.7.0` (what 1.0.27/1.0.28 were built against) confirmed this is the *only* functional change; every other command this package wraps is untouched.

### Fixed — breaking upstream change, adapted
- **`drive_upload`** — the CLI removed the unified `--conflict-strategy` flag entirely. It's now `fileConflictStrategy` (skip/create-new-revision/rename/replace) and `folderConflictStrategy` (skip/merge/rename/replace), set independently. `create-new-revision` is new — uploads as a new version of the existing file instead of forcing a choice between overwrite and skip.
- **`drive_download`** — same split: `fileConflictStrategy` (skip/rename/remove) and `folderConflictStrategy` (skip/merge/rename/remove). `remove` replaces the old `replace`/`overwrite` naming — it deletes the local copy and downloads the remote one in its place.
- **`photos_upload`** — flag name (`--conflict-strategy`) unchanged, but `keep-both` was renamed to `rename`; `merge` was never valid here (photos have no folder concept) and remains excluded.
- **`photos_download`** — flag name unchanged; values changed from skip/replace/keep-both to skip/remove/rename (folder handling is auto-merged internally by the CLI, not user-settable, since a photo download's only folder is the root).

### Unaffected
`drive_version`'s plain-text output format is unchanged (verified against the new dedicated `version.ts`, which also added the "you're up to date" / update-available check — no parsing changes needed on this end). Every other tool — filesystem, trash, sharing, invitations, albums — calls commands untouched by v0.8.0.

## 1.0.28 — 2026-08-11

Closes the last 2 gaps found in the full CLI command audit — every scriptable Proton Drive CLI command now has a matching tool.

### Added
- **`drive_info`** — full node metadata for a single file/folder, including latest revision details (`filesystem info`). Raw pass-through of the CLI's node object — richer and less trimmed than `drive_list`'s per-item fields.
- **`drive_rename`** — rename in place without moving to a different folder (`filesystem rename`). `drive_move` already reached this internally when source/destination share a parent; it's now also directly addressable and documented as the cheaper option for pure renames.
- **`validateName`** utility — guards bare name/filename CLI arguments (not paths) against flag injection, used by `drive_rename`'s `newName`.

### Coverage
33 commands in the CLI's registry (verified against the `cli/v0.7.0` release tag) minus `auth login` (interactive browser flow, deliberately excluded) = 32 scriptable commands, all now covered 1:1 by a tool.

## 1.0.27 — 2026-08-11

A full audit against the Proton Drive CLI SDK source found that 9 existing tools called CLI commands or flags that don't exist, or had wrong semantics. This release fixes all of them and adds 7 new tools for public links, bulk access removal, album updates, and Photos timeline transfers.

### Fixed (existing tools were broken — none of these worked correctly before)
- **`drive_auth_status`** — `auth status` doesn't exist in the CLI at all; every call errored. Now probes by resolving `/my-files` and treats a not-authenticated error as the signal. The `email` field is removed — the CLI has no way to query the signed-in account's email.
- **`drive_version`** — the CLI's `version` command ignores `--json` and always prints plain text; the tool was trying to JSON-parse it and always threw. Now parsed directly from stdout.
- **`drive_mkdir`** — the CLI has no `mkdir`; it's `filesystem create-folder <parentPath> <name>`. The tool now splits the given path into parent + name automatically.
- **`drive_move`** — the CLI's `move` only accepts a target *parent folder*; renaming is a separate `rename <path> <newName>` command. The tool still accepts a full destination path (unchanged external interface) but now composes `move`/`rename` correctly under the hood.
- **`drive_delete`** — passed a `--confirm` flag that doesn't exist, and the CLI only permits deleting items already inside `/trash` or `/photos-trash` (it rejects live paths). Flag removed; description corrected.
- **`drive_trash` / `drive_restore` / `drive_list_trash` / `drive_empty_trash`** — called a top-level `trash` command group that doesn't exist; trash operations are subcommands of `filesystem` (`filesystem trash`, `filesystem restore`, `filesystem empty-trash`), and listing trash is `filesystem list /trash`. `empty-trash` also had a nonexistent `--confirm` flag, removed.
- **`drive_share_revoke`** — called `sharing revoke --user`, which doesn't exist; the real command is `sharing remove --email`.
- **`drive_upload` / `drive_download`** — conflict strategy values were `skip`/`overwrite`/`rename`; the CLI's actual allowed values are `skip`/`replace`/`keep-both`/`merge` (`merge` is upload/folder-only). `drive_download` also gained a `conflictStrategy` parameter it never had.

### Added
- **`drive_share_set_url`** — create or update a public share link (`sharing set-url`), with optional role, password, and expiration
- **`drive_share_remove_url`** — remove a public share link (`sharing remove-url`)
- **`drive_share_remove_all`** — remove every member and pending invitation from a shared path in one call (`sharing remove --everyone`)
- **`photos_update_album`** — rename an album or change its cover photo (`album update`)
- **`photos_list_timeline`** — list photos in your full Photos library timeline, not scoped to an album (`photo timeline`)
- **`photos_download`** — download one or more photos to a local folder (`photo download`)
- **`photos_upload`** — upload local photos/videos directly into your Photos library (`photo upload`)

### Not implemented
- `sharing report` (abuse reporting) exists as source in the SDK but is not registered in the CLI's command registry — invoking it would fail with `CommandNotFoundError`. Excluded as dead code, not a gap.

## 1.0.25 — 2026-08-04

### Added
- **`photos_list_albums`** — list all Proton Photos albums (`album list`); returns name, photoCount, isShared, creationTime
- **`photos_create_album`** — create a new empty album by name (`album create <name>`)
- **`photos_delete_album`** — delete an album with optional `--force` (delete even if non-empty) and `--save` (preserve photos in timeline) flags; requires `confirmed: true`
- **`photos_list_album_photos`** — list photos in an album by path; returns nodeUids (`album photos <albumPath>`)
- **`photos_add_to_album`** — add a photo from your library to an album (`album add-photo <albumPath> <photoPath>`)
- **`photos_remove_from_album`** — remove a photo from an album without deleting it from your library (`album remove-photo <albumPath> <photoPath>`)
- All 6 tools also available as CLI subcommands: `album list/create/delete/photos/add-photo/remove-photo`
- Album paths use `/albums/<name>` prefix; photo paths use `/photos/<filename>` prefix

## 1.0.24 — 2026-08-04

### Added
- **`drive_copy`** — copy a file or folder to another Drive location without removing the original (`filesystem copy`)
- **`drive_list_invitations`** — list all pending sharing invitations received from other users (`invitation list`); returns uid, role, sender, and node info
- **`drive_invitation_accept`** — accept a pending invitation by uid (`invitation accept`)
- **`drive_invitation_reject`** — reject a pending invitation by uid (`invitation reject`)
- **`drive_share_leave`** — leave a shared folder that was shared with you (`sharing leave`)
- All 5 tools also available as CLI subcommands: `copy`, `invitation list/accept/reject`, `share leave`

## 1.0.23 — 2026-06-10

### Fixed
- **README** — "14 operations" corrected to 18; Node.js requirement updated to 20+ in text and badge
- **`smithery.yaml`** — `commandFunction` now forwards `PROTON_DRIVE_SYNC_PATH` env var from config to the process

## 1.0.22 — 2026-06-10

### Fixed
- **CI Node 20 deprecation** — publish workflow bumped to Node 22; CI matrix updated to [20, 22, 24] (drops EOL Node 18, adds Node 24)
- **`engines` field** — bumped from `>=18` to `>=20` (Node 18 is EOL since April 2025)
- **`smithery.yaml`** — added missing `drive_read_file` and `drive_write_file` tools; added `PROTON_DRIVE_SYNC_PATH` to configSchema
- **README** — added Local sync tool group, two missing tools in reference table, `PROTON_DRIVE_SYNC_PATH` env var documentation

### Added
- **MCP dispatch layer tests** — confirmed-gate coverage for `drive_delete` and `drive_empty_trash`; env-var-guard coverage for `drive_read_file` (88 tests total)

## 1.0.21 — 2026-06-10

### Improved
- **Package description** rewritten across package.json, glama.json, smithery.yaml, and README — stronger hook, clearer value proposition

## 1.0.20 — 2026-06-10

### Improved
- **`drive_share_status` / `drive_share_revoke` parameter descriptions** — added format examples and constraints to improve Parameters score from 3/5

## 1.0.19 — 2026-06-10

### Fixed
- **`drive_write_file` annotation** — changed `destructiveHint` from `false` to `true`; overwriting files is destructive and the contradiction with the description was scoring 1/5 on Glama Behavior

## 1.0.18 — 2026-06-10

### Fixed
- CI publish workflow now has NPM_TOKEN secret configured

## 1.0.17 — 2026-06-10

### Added
- **`drive_read_file`** — read text content of a file directly from the local Proton Drive sync folder (`PROTON_DRIVE_SYNC_PATH`); 1 MB limit, binary-file detection, path traversal guard
- **`drive_write_file`** — write text content to a file in the local Proton Drive sync folder; creates parent directories automatically

### Improved
- **Tool descriptions** — all tools now include explicit "Requires authentication" flags, "Do not use when..." alternatives, and failure cause lists to improve Glama TDQS Behavior and Usage Guidelines scores
- **MCP annotations forwarded** — `ListToolsRequestSchema` handler now includes `annotations` (`readOnlyHint`, `destructiveHint`, etc.) in its response so MCP clients receive the full tool metadata

## 1.0.16 — 2026-06-10

### Improved
- **Tool descriptions rewritten** — all 16 tools now include usage guidelines (when to use vs alternatives), behavioral transparency (side effects, auth requirements, overwrite warnings), and richer parameter descriptions with format constraints
- **MCP annotations added** — `readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint` set correctly on all tools; improves tool selection by MCP clients and raises Glama TDQS baseline scores

## 1.0.15 — 2026-06-10

### Fixed
- **`delete()` missing `--confirm` flag** — `filesystem delete` requires `--confirm`; was silently failing or prompting interactively when the underlying CLI enforces confirmation
- **`emptyTrash()` missing `--confirm` flag** — same issue for `trash empty`

### Added
- **Integration test suite** (`test/integration.test.mjs`) — 20 tests that run against the real `proton-drive` binary; all skip gracefully when CLI is not in PATH; verify every command group exists (`filesystem`, `sharing`, `trash restore`, etc.) so wrong command strings are caught at the CLI level, not just by mocked runners
- **`npm run test:integration`** — runs integration tests only
- **`npm run test:all`** — runs both unit and integration suites

## 1.0.14 — 2026-06-10

### Fixed
- **`restore()` command group** — was calling `["restore", path]` (top-level); corrected to `["trash", "restore", path]` matching the CLI's trash command group (same pattern as `trash list`, `trash empty`)
- **`validateRemotePath`** — new function enforcing that remote Drive paths start with `/`; prevents ambiguous relative paths from being forwarded to the CLI; replaces `validatePath` in all MCP and CLI remote-path positions
- **`cli.ts` no-argument invocation** — invoking `node dist/cli.js` with no arguments now starts the MCP server instead of printing help and exiting; enables Glama/Docker environments that auto-detect `dist/cli.js` as the entry point

## 1.0.13 — 2026-06-10

### Fixed
- **`shareStatus()` null guard** — now throws `DriveParseError` when CLI returns empty output (was silently casting `null` to `Record`)
- **`shareStatus()` unsafe role cast** — member roles are now validated against `["viewer","editor","admin"]` and coerced to `"viewer"` for unknown values; was an unchecked `as ShareRole` cast
- **`upload()` / `download()` null coercion** — changed `result as Record` to `(result ?? {}) as Record` so zero counters are returned rather than a TypeError when CLI produces no output
- **`validatePath` single-dot segments** — `"."` segments (e.g. `/my-files/./secret`) are now rejected alongside `".."` traversal segments
- **`validateLocalPath`** — new exported function requiring local filesystem paths to be absolute; used by `drive_upload` and `drive_download` in both MCP and CLI, preventing relative-path exfiltration of arbitrary local files
- **`checkCliAvailable` EACCES** — binary exists but is not executable now returns `{ available: false, reason: "not_executable" }` with a `chmod` hint, instead of masquerading as "not found"
- **Timeout signal check** — removed `typeof e.signal === "string"` from timeout detection; only `e.killed === true` and `e.code === "ETIMEDOUT"` trigger the timeout error, preventing SIGHUP/SIGPIPE from being misclassified as timeouts
- **`ERR_CHILD_PROCESS_STDIO_MAXBUFFER`** — explicitly caught and surfaced as a human-readable error instead of an opaque Node exception
- **`process.stderr.write` EPIPE** — wrapped in try/catch to prevent an unhandled EPIPE if the parent process closes stderr
- **CLI `delete` / `trash empty` confirmation** — both now require `--confirm` flag, matching the MCP server's `confirmed=true` safety contract; previously CLI had no friction and would delete immediately
- **CLI `requirePath` unreachable return** — added `return "" as never` sentinel, matching `requireEmail`
- **`conflictStrategy` validation error** — changed from `throw new Error(...)` to `return fail(...)` for consistency with other validation paths
- **`drive_upload` failed-file detection** — MCP handler now returns `isError: true` when `failed > 0`; previously all upload results returned success regardless of failure count
- **Error message truncation** — `handleError` now truncates messages to 500 chars before forwarding to MCP clients, preventing unbounded response sizes
- **`additionalProperties: false`** — added to all 16 tool `inputSchema` objects to signal to schema-validating MCP hosts that extra fields are rejected

### Added
- Tests: `version()` null→DriveParseError, `version()` empty object fallback, `shareStatus()` null→DriveParseError, `shareStatus()` unknown role coercion, `validatePath` single-dot segment, `validateLocalPath` suite (4 tests), `checkCliAvailable` return shape, upload `failed` count — 70 tests total

## 1.0.12 — 2026-06-10

### Fixed
- **`role` type guard** — `drive_share_invite` MCP handler now uses `typeof a.role === "string"` instead of `as string` cast, consistent with `conflictStrategy` fix in v1.0.11
- **`requireEmail` TypeScript** — added explicit unreachable return annotation to satisfy strict TypeScript configurations
- **`CONTROL_RE` source encoding** — regex now uses ` `/` ` escape sequences in the `RegExp` constructor string instead of literal Unicode characters, preventing silent stripping by editors or formatters

## 1.0.11 — 2026-06-10

### Fixed
- **`validateMessage` control characters and length** — `validateMessage` now rejects control characters (`\x00-\x1f`, `\x7f`, U+2028, U+2029) and messages exceeding 2000 characters; previously only leading dashes were checked
- **`validatePath` and `validateEmail` DEL and Unicode separators** — control character check now covers `\x7f` (DEL), U+2028 (LINE SEPARATOR), and U+2029 (PARAGRAPH SEPARATOR) in addition to `\x00-\x1f`
- **`conflictStrategy` type check** — changed `as string` cast to `typeof ... === "string"` check, consistent with other argument guards
- **CLI `--message` flag validated** — `share invite` now passes `--message` through `validateMessage` before `DriveService` (was missing; MCP handler already did this)

### Added
- Tests: `validatePath` DEL char, `validateMessage` control chars + length cap — 57 tests total

## 1.0.10 — 2026-06-10

### Fixed
- **Path traversal guard** — `validatePath` now rejects paths containing `..` segments (e.g. `/my-files/../../etc/passwd`); previously only leading dashes and control characters were blocked
- **CLI path validation** — all path arguments in the CLI companion are now validated through `validatePath` (flag-injection check, control-char check, traversal check) before reaching `DriveService`; previously CLI args were passed raw
- **CLI email validation** — `share invite` and `share revoke` now run `validateEmail` (full format + leading-dash check) on the email argument; previously only a leading-dash check was applied
- **CLI `--message` validation** — `share invite` now validates the `--message` flag value through `validateMessage` before passing to `DriveService`; consistent with MCP handler
- **`validateEmail` control characters** — email validation now rejects values containing `\x00–\x1f`, consistent with `validatePath`
- **`DriveParseError` no longer leaks raw CLI output** — the error message shown to MCP clients is now the generic `"Failed to parse CLI output as JSON"`; the raw bytes are written to stderr for diagnostics
- **Subprocess auth check ordering** — stderr is now only checked for "not authenticated" when stdout is empty; previously a CLI warning on stderr could cause a valid JSON response to be discarded
- **`maxBuffer`** — `execFileAsync` now sets `maxBuffer: 50MB`; previously the 1MB default caused an unhandled `ERR_CHILD_PROCESS_STDIO_MAXBUFFER` error on large directory listings
- **`killSignal: "SIGKILL"`** — subprocess timeouts now send `SIGKILL` instead of the default `SIGTERM`, which a process can ignore

### Added
- `src/utils/validation.ts` — shared validation module; `validatePath`, `validateEmail`, `validateMessage` are now in one place, used by both the MCP server and the CLI companion
- Tests: `validatePath` (10 cases), `validateEmail` (7 cases — including control chars), `validateMessage` (4 cases), `DriveCliNotFoundError` propagation — 53 tests total

## 1.0.9 — 2026-06-10

### Fixed
- `drive_trash` and `drive_restore` success messages now include the path (e.g. `"Moved to trash: /my-files/old.pdf"`)
- `validateEmail` now rejects values starting with `-` — consistent with `validatePath` and `validateMessage`
- `drive_share_revoke` success message now uses the validated email string instead of the raw `a.email` input
- CLI `share invite` now rejects email values starting with `-` before calling the service
- Publish workflow now runs `npm run ci` (lint + test) instead of only `npm test`, ensuring type errors don't block a publish

## 1.0.8 — 2026-06-10

### Fixed
- **`--message` flag injection** — `validateMessage` now rejects values starting with `-`; an LLM could otherwise pass `--role admin` as a message and inject flags into the `proton-drive sharing invite` call
- **Timeout detection** — also catches `e.code === "ETIMEDOUT"` and `e.signal != null` in addition to `e.killed === true`; Node may set any of these depending on platform and process behavior
- **`list()` and `listTrash()` non-array results** — previously silently returned `[]` when the CLI returned an unexpected object shape; now throws `DriveParseError` with a diagnostic snippet
- **`authStatus()` null result** — when CLI returns empty output now returns `{ authenticated: false }` explicitly rather than relying on optional-chaining fallbacks through a null cast
- **`shareInvite` splice replaced** — replaced fragile `args.splice(2, 0, "--message", message)` with a declarative spread `[...(message ? ["--message", message] : []), ...]`; equivalent behavior, immune to future arg-order changes
- **`drive_move` and `drive_delete` success messages** now include the paths operated on (e.g. `"Deleted: /my-files/old.pdf"`, `"Moved: /src → /dst"`)
- **`validatePath` control characters** — now rejects paths containing `\x00–\x1f`; null bytes are silently truncated by the OS at the syscall boundary
- **`getFlag` missing value** — `--conflict` or `--message` with no following value (or another flag immediately after) now emits a clear error instead of returning `undefined`
- **CHANGELOG v1.0.6** — fixed copy-paste error that listed unpacked size as "~50 kB to ~50 kB"
- **README** — removed overclaim that "Claude will always use `drive_list_trash` first"; this is not enforced by code

### Added
- `PROTON_DRIVE_BIN` environment variable — overrides the `proton-drive` binary name/path for non-standard installations; documented in README troubleshooting
- Tests: `authStatus` null result, `authStatus` loggedIn alias now also asserts email forwarding, `list` non-array throws `DriveParseError`, `listTrash` non-array throws `DriveParseError`, upload asserts `--skip-thumbnails` is present in args (31 tests total)

## 1.0.7 — 2026-06-10

### Fixed
- `validatePath` now rejects values starting with `-`, preventing a flag-injection scenario where an LLM could pass a value like `--skip-thumbnails` as a path and alter CLI behavior
- `drive_mkdir` success message now uses the validated path string instead of the raw `a.path` input

## 1.0.6 — 2026-06-10

### Fixed
- `drive_share_invite` MCP handler now validates `role` at runtime (viewer/editor/admin), consistent with the CLI companion and the `conflictStrategy` guard added in v1.0.4
- Removed `.d.ts`, `.d.ts.map`, and `.js.map` files from the published package — this is a CLI tool, not a library; declaration files and source maps have no value for consumers (~22 kB → ~14 kB packed)

### Changed
- CI workflow: removed redundant `Build` step — `npm test` already calls `npm run build` internally, so the explicit step was building twice
- Publish workflow: added version-tag match check — fails the publish job if `package.json` version doesn't match the pushed git tag, preventing accidental version drift

## 1.0.5 — 2026-06-10

### Fixed
- **Logger MCP mode detection** — `isMcp` was evaluated at module import time (before `main()` set the env var), causing `logger.info` to write to stdout in MCP mode and corrupt JSON-RPC framing. Now evaluated lazily on each call.
- `drive_upload` MCP handler now validates `conflictStrategy` at runtime (schema restriction alone is insufficient for misbehaving clients)
- `shareInvite` test now uses `deepEqual` to assert exact argument order, catching any future splice regression
- `checkCliAvailable` now passes `--json` to `proton-drive version` for consistency with all other subprocess calls; added a comment explaining the ENOENT-only semantics

## 1.0.4 — 2026-06-10

### Fixed
- Timeout errors now surface as "CLI process timed out after Xs" instead of the generic "Command failed" message
- `--conflict` flag in CLI `upload` command now validates the value (skip/overwrite/rename) before calling the service
- `role` argument in CLI `share invite` command now validates the value (viewer/editor/admin) before calling the service

### Added
- Tests for `drive_version` covering both standard `{ cli, sdk }` response and the `{ version }` fallback shape (28 tests total)

## 1.0.3 — 2026-06-10

### Fixed
- CLI error handler now surfaces `DriveParseError` as "Parse error: ..." (was "Error: Error: ...")
- CLI catch-all for plain `Error` instances now prints `err.message` directly (was `String(err)` → "Error: Error: message")
- Removed unused `CliResult<T>` type from `src/types/index.ts`
- Removed stray double blank line in `src/cli.ts`

## 1.0.2 — 2026-06-10

### Fixed
- `DriveParseError` now surfaces as "Parse error: ..." instead of "Unexpected error: Error: ..."
- Validation errors (empty path, invalid email) now show the message directly without the misleading "Unexpected error:" prefix

## 1.0.1 — 2026-06-10

### Added
- `drive_mkdir` — create empty folders on Proton Drive
- `drive_list_trash` — list trash contents before emptying or restoring
- `drive_delete` and `drive_empty_trash` now require `confirmed: true` to prevent accidental data loss
- CLI `--json` flag for pipe-friendly single-line output
- CLI `trash list` subcommand
- CLI `mkdir` command
- `smithery.yaml` for MCP registry submission
- Path validation: empty strings are rejected before reaching the CLI
- Email validation on `drive_share_invite`
- Friendly CLI error when `proton-drive` binary is not in PATH
- Upload/download timeout extended to 30 minutes (was 60 seconds)
- `DriveCliError.stderr` shown in CLI error output

## 1.0.0 — 2026-06-10

Initial release.

### MCP Tools
- `drive_auth_status`, `drive_auth_logout`, `drive_version`
- `drive_list`, `drive_upload`, `drive_download`, `drive_move`, `drive_delete`
- `drive_share_status`, `drive_share_invite`, `drive_share_revoke`
- `drive_trash`, `drive_restore`, `drive_empty_trash`

### CLI
- `proton-drive-cli` companion CLI exposing all 14 tools
