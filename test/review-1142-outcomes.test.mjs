// Second review of 1.14.2: unconfirmed CLI output shapes report "unverified", the undo journal survives a failed account
// listing, a half-done move says where the item is, and a caller behind the trash lock is told the server is busy.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { execFile } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FAKE_CLI, DIST_CLI, makeSandbox, fakeEnv } from "./helpers/mcp-client.mjs";
import { ACCEPT, withServer, text, TRASH_A } from "./helpers/approval-harness.mjs";

process.env.PROTON_DRIVE_BIN = FAKE_CLI;
const { DriveService } = await import("../dist/services/drive.js");
const { resetWalkCacheForTests } = await import("../dist/services/walk.js");
const { openUndoJournal } = await import("../dist/services/undoRecord.js");
const { DriveParseError, DriveCliError, DriveNotAuthenticatedError } = await import("../dist/utils/errors.js");

const NOT_A_SUMMARY = [null, [], {}, { transferredItems: 1 }, [{ uid: "a", ok: true }], "done", new DriveParseError("no JSON")];
const FAILURES = [{ ok: false }, [{ uid: "a", ok: false }], { failed: 1 }, { failedItems: 2 }];
const answering = (reply) => new DriveService(async () => { if (reply instanceof Error) throw reply; return reply; });
const PHOTO = [["photoUpload", (d) => d.photoUpload(["/a"])], ["photoDownload", (d) => d.photoDownload(["/photos/a"], "/b")]];

describe("photo transfers: an unconfirmed summary shape is unverified, not an error and not a success", () => {
  for (const [name, call] of PHOTO) {
    it(`${name}: a missing or unrecognised shape says so and claims no counts`, async () => {
      for (const reply of NOT_A_SUMMARY) {
        const r = await call(answering(reply));
        assert.equal(r.outcomeUnverified, true, String(reply));
        assert.match(r.note, /unverified/);
        for (const k of ["transferredItems", "skippedItems", "failedItems", "transferredBytes"]) assert.equal(k in r, false, k);
      }
    });
    it(`${name}: an explicit failure is an error`, async () => {
      for (const reply of FAILURES) await assert.rejects(() => call(answering(reply)), /failed/i, JSON.stringify(reply));
      await assert.rejects(() => call(answering(new DriveCliError("exit 1", ""))), /exit 1/);
    });
    it(`${name}: a full summary is returned as before`, async () => {
      const summary = { transferredItems: 1, transferredBytes: 2, skippedItems: 0, failedItems: 1 };
      assert.deepEqual(await call(answering(summary)), summary);
    });
  }
  it("filesystem upload and download stay strict", async () => {
    await assert.rejects(() => answering({}).upload("/a", "/b"), /outcome is unknown/);
    await assert.rejects(() => answering(null).download("/a", "/b"), /outcome is unknown/);
  });
});

describe("permanent delete: an unconfirmed result shape is unverified", () => {
  it("is confirmed only by one ok:true result", async () => {
    assert.equal(await answering([{ uid: "a", ok: true }]).deleteResolved("/trash/a"), true);
    for (const reply of NOT_A_SUMMARY.filter((r) => !Array.isArray(r) || r.length === 0)) {
      assert.equal(await answering(reply).deleteResolved("/trash/a"), false, String(reply));
    }
  });
  it("an explicit failure is an error", async () => {
    for (const reply of FAILURES) await assert.rejects(() => answering(reply).deleteResolved("/trash/a"), /failed/i, JSON.stringify(reply));
    await assert.rejects(() => answering(new DriveCliError("exit 1", "")).deleteResolved("/trash/a"), /exit 1/);
  });
});

describe("unverified outcomes reach the user", () => {
  for (const out of ["{}", "Deleted."]) {
    it(`drive_delete with CLI output ${out}`, () =>
      withServer({ env: { ...TRASH_A, FAKE_STDOUT: out }, replies: [ACCEPT] }, async (ctx) => {
        const r = await ctx.call("drive_delete", { path: "/trash/a.txt" });
        assert.ok(!r.isError, text(r));
        assert.match(text(r), /unverified/);
        assert.doesNotMatch(text(r), /Deleted: /);
      }));
  }
  it("photos_upload", () =>
    withServer({ env: { FAKE_STDOUT: "{}" } }, async (ctx) => {
      const file = join(ctx.dir, "work", "p.jpg");
      writeFileSync(file, "x");
      const r = await ctx.call("photos_upload", { localPaths: [file] });
      assert.ok(!r.isError, text(r));
      assert.match(text(r), /unverified/);
    }));

  const cli = (args, env) => {
    const sb = makeSandbox();
    writeFileSync(join(sb.dir, "p.jpg"), "x");
    return new Promise((resolve) => {
      execFile(process.execPath, [DIST_CLI, ...args(sb)], { env: fakeEnv("json", sb, env), timeout: 30_000 }, (err, stdout, stderr) => {
        sb.cleanup();
        resolve({ code: err?.code ?? 0, stdout, stderr });
      });
    });
  };
  it("the companion CLI says a delete is unverified", async () => {
    const r = await cli(() => ["delete", "/trash/a.txt", "--confirm"], { ...TRASH_A, FAKE_STDOUT: "{}" });
    assert.match(r.stdout, /unverified/);
    assert.doesNotMatch(r.stdout, /Deleted: /);
    const json = await cli(() => ["delete", "/trash/a.txt", "--confirm", "--json"], { ...TRASH_A, FAKE_STDOUT: "{}" });
    assert.equal(JSON.parse(json.stdout).outcomeUnverified, true);
    assert.equal("ok" in JSON.parse(json.stdout), false);
  });
  it("the companion CLI says a photo upload is unverified", async () => {
    const r = await cli((sb) => ["photo", "upload", join(sb.dir, "p.jpg")], { FAKE_STDOUT: "{}" });
    assert.match(r.stdout + r.stderr, /unverified/);
  });
});

describe("undo journal: a failed account listing falls back to the last known account", () => {
  const items = [{ uid: "f", name: { ok: true, value: "a" }, type: "file", parentUid: "root-a" }];
  it("opens after a non-auth failure, not after a sign-out, and not without an earlier answer", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rev1142o-"));
    const env = { PROTON_DRIVE_UNDO_DIR: join(dir, "undo") };
    let fail;
    const drive = new DriveService(async () => { if (fail) throw fail; return items; });
    try {
      resetWalkCacheForTests();
      fail = new DriveCliError("rate limited", "");
      assert.equal((await openUndoJournal(drive, env)).journal, null);
      fail = undefined;
      assert.ok((await openUndoJournal(drive, env)).journal);
      fail = new DriveCliError("rate limited", "");
      assert.ok((await openUndoJournal(drive, env)).journal);
      fail = new DriveNotAuthenticatedError("proton-drive auth login");
      assert.equal((await openUndoJournal(drive, env)).journal, null);
      fail = new DriveCliError("rate limited", "");
      assert.equal((await openUndoJournal(drive, env)).journal, null);
    } finally {
      resetWalkCacheForTests();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("move with a new name that stops half way says where the item is", () => {
  /** /my-files/src/a.txt, /my-files/dst; `fail(args, fs)` may throw for a call. `taken` puts another a.txt into dst. */
  const world = (fail, taken = false) => {
    const fs = { "/my-files/src": [["u1", "a.txt"]], "/my-files/dst": taken ? [["u9", "a.txt"]] : [] };
    const where = (path) => {
      const at = path.lastIndexOf("/");
      return [path.slice(0, at), path.slice(at + 1)];
    };
    return new DriveService(async (args) => {
      fail?.(args, fs);
      const [, op, a, b] = args;
      if (op === "list") return (fs[a] ?? []).map(([uid, name]) => ({ uid, name: { ok: true, value: name }, type: "file" }));
      const [parent, name] = where(a);
      const entry = fs[parent].find((e) => e[1] === name);
      if (!entry) throw new DriveCliError(`Node not found: ${a}`, "");
      if (op === "rename") { entry[1] = b; return {}; }
      fs[parent].splice(fs[parent].indexOf(entry), 1);
      fs[b].push(entry);
      return [{ uid: entry[0], ok: true }];
    });
  };
  const move = (d) => d.move("/my-files/src/a.txt", "/my-files/dst/b.txt");
  const boom = () => { throw new DriveCliError("boom", ""); };

  it("moved, rename failed", async () => {
    await assert.rejects(() => move(world((a) => a[1] === "rename" && boom())), /item is now at \/my-files\/dst\/a\.txt/);
  });
  it("moved, then the folder could not be listed: not renamed, and no claim it cannot check", async () => {
    let moved = false;
    const d = world((a) => { if (a[1] === "move") moved = true; else if (moved && a[1] === "list") boom(); });
    await assert.rejects(() => move(d), (e) => /not renamed/.test(e.message) && /\/my-files\/dst\b/.test(e.message) && !/is now at/.test(e.message));
  });
  it("renamed, move failed, rename back failed", async () => {
    let renames = 0;
    const d = world((a) => { if (a[1] === "move") boom(); if (a[1] === "rename" && ++renames === 2) boom(); }, true);
    await assert.rejects(() => move(d), /boom.*item is now at \/my-files\/src\/b\.txt/s);
  });
  it("renamed, move failed, renamed back", async () => {
    const d = world((a) => a[1] === "move" && boom(), true);
    await assert.rejects(() => move(d), /boom.*item is now at \/my-files\/src\/a\.txt/s);
  });
});

describe("a call behind the trash lock is told the server is busy", () => {
  it("is refused after a bounded wait, changes nothing, and works once the upload is done", () =>
    withServer({ env: { FAKE_UPLOAD_SLEEP_MS: "6000", PROTON_DRIVE_TRASH_WAIT_MS: "300" }, replies: () => ACCEPT }, async (ctx) => {
      const local = join(ctx.dir, "work", "u.txt");
      writeFileSync(local, "x");
      const upload = ctx.call("drive_upload", { localPath: local, remotePath: "/my-files/d", fileConflictStrategy: "replace" });
      const uploading = () => existsSync(ctx.sb.argvLog) && readFileSync(ctx.sb.argvLog, "utf8").includes('"upload"');
      for (let i = 0; i < 200 && !uploading(); i++) await new Promise((r) => setTimeout(r, 50));
      assert.ok(uploading(), "the upload never started");
      const busy = await ctx.call("drive_trash", { path: "/my-files/d/u.txt" }); // the item being replaced
      assert.equal(busy.isError, true, text(busy));
      assert.match(text(busy), /still in progress.*Nothing was changed/s);
      assert.equal(ctx.lastAudit().code, "busy");
      assert.equal(ctx.changes().some((a) => a[1] === "trash"), false);
      assert.ok(!(await upload).isError);
      assert.ok(!(await ctx.call("drive_trash", { path: "/my-files/d/u.txt" })).isError);
    }));
});
