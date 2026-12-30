// Regressions for the 1.14.2 review (worker A): H2, H3, H6, M1, M4, M10, M11 and the scope of the trash lock.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync, readFileSync, existsSync, chmodSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withServer, ACCEPT, text } from "./helpers/approval-harness.mjs";
import { FAKE_CLI, waitFor, sleep } from "./helpers/mcp-client.mjs";
import { driveSetup, file, folder, patchState, trashedUids } from "./helpers/drive-state.mjs";
import { ClaimLock } from "../dist/utils/claimLock.js";
import { DriveService } from "../dist/services/drive.js";
import { driveRecentChanges } from "../dist/services/changes.js";
import { clearContentIndex, contentIndexPath, driveContentIndex } from "../dist/services/contentIndex.js";

process.env.PROTON_DRIVE_DIALOG = "0";

// The drive-mode fake plus upload, copy and create-folder. An upload waits for `<log>.release` (UPLOAD_FAIL then makes it
// fail); with SLOW_TRASH a `filesystem trash` waits too and leaves a different item (SWAP_UID) under the same name.
const UPLOAD_CLI = `#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
const argv = process.argv.slice(2);
const [group, sub] = argv.filter((a) => a !== "--json");
const log = process.env.UPLOAD_LOG;
appendFileSync(log, argv.filter((a) => a !== "--json").join(" ") + "\\n");
const out = (v) => { process.stdout.write(JSON.stringify(v) + "\\n"); process.exit(0); };
const release = async () => { for (let i = 0; i < 300 && !existsSync(log + ".release"); i++) await new Promise((res) => setTimeout(res, 100)); };
// Another item now stands where uid SWAP_UID was: the old one is in the trash, a new uid has its name.
const swap = () => {
  if (!process.env.SWAP_UID) return;
  const state = JSON.parse(readFileSync(process.env.FAKE_STATE, "utf8"));
  const old = state.nodes[process.env.SWAP_UID];
  state.nodes.swapped = { ...old, uid: "swapped" };
  old.trashTime = "2026-12-30T10:00:00Z";
  writeFileSync(process.env.FAKE_STATE, JSON.stringify(state));
};
if (group === "filesystem" && sub === "upload") {
  await release();
  if (process.env.UPLOAD_FAIL) { process.stderr.write("upload boom\\n"); process.exit(1); }
  out({ transferredItems: 1, transferredBytes: 1, skippedItems: 0, failedItems: Number(process.env.UPLOAD_FAILED_ITEMS ?? 0) });
}
// A slow single trash that ends with another item under the name, as a replacing upload would leave it.
if (group === "filesystem" && sub === "trash" && process.env.SLOW_TRASH) { await release(); swap(); out([{ uid: process.env.SWAP_UID, ok: true }]); }
if (group === "filesystem" && (sub === "copy" || sub === "create-folder")) out([{ uid: "c1", ok: true }]);
const r = spawnSync(process.execPath, [process.env.REAL_FAKE, ...argv], { encoding: "utf8" });
process.stdout.write(r.stdout);
process.stderr.write(r.stderr);
process.exit(r.status ?? 1);
`;

const NODES = () => [
  folder("d1", "root", "d"),
  folder("d2", "root", "other"),
  file("f1", "d1", "u.txt"),
  file("f2", "d2", "free.txt"),
  file("f3", "d2", "also.txt"),
  file("t1", "root", "u.txt", { trashTime: "2026-11-19T10:00:00Z" }),
];

function uploadSetup(nodes, extra = {}) {
  const paths = {};
  const setup = (sb) => {
    const env = driveSetup(nodes)(sb);
    const bin = join(sb.dir, "upload-cli.mjs");
    writeFileSync(bin, UPLOAD_CLI);
    chmodSync(bin, 0o755);
    paths.log = join(sb.dir, "upload.log");
    paths.local = join(sb.dir, "work", "u.txt");
    mkdirSync(join(sb.dir, "work"), { recursive: true });
    writeFileSync(paths.local, "new");
    return { ...env, PROTON_DRIVE_BIN: bin, REAL_FAKE: FAKE_CLI, UPLOAD_LOG: paths.log, ...extra };
  };
  const lines = () => (existsSync(paths.log) ? readFileSync(paths.log, "utf8").split("\n").filter(Boolean) : []);
  return {
    setup,
    lines,
    release: () => writeFileSync(`${paths.log}.release`, ""),
    uploading: () => waitFor(() => lines().some((l) => l.startsWith("filesystem upload")), 20_000),
    upload: (ctx) => ctx.call("drive_upload", { localPath: paths.local, remotePath: "/my-files/d", fileConflictStrategy: "replace", confirmed: true }),
    ran: (cmd) => lines().filter((l) => l.startsWith(`filesystem ${cmd} `) || l === `filesystem ${cmd}`),
  };
}

describe("H2: the identity re-check happens inside the lock", () => {
  // While the question is open, a change that is not gated takes the approved path and ends with another file there.
  for (const [tool, args] of [
    ["drive_bulk_trash", { paths: ["/my-files/d/u.txt"], confirmed: true }],
    ["drive_bulk_move", { sources: ["/my-files/d/u.txt"], destinationFolder: "/my-files/other", confirmed: true }],
  ]) {
    it(tool, async () => {
      const cli = uploadSetup(NODES(), { SWAP_UID: "f1", SLOW_TRASH: "1" });
      let ctxRef, other;
      const replies = async () => {
        other = ctxRef.call("drive_trash", { path: "/my-files/d/u.txt" });
        await waitFor(() => cli.ran("trash").length === 1, 20_000);
        setTimeout(cli.release, 2500);
        return ACCEPT;
      };
      await withServer({ setup: cli.setup, fakeMode: "drive", replies }, async (ctx) => {
        ctxRef = ctx;
        const r = await ctx.call(tool, args);
        const o = await other;
        assert.ok(!o.isError, text(o));
        assert.equal(r.isError, true, text(r));
        assert.match(text(r), /Drive changed/);
        assert.equal(cli.ran("trash").length, 1, cli.lines().join("\n"));
        assert.deepEqual(cli.ran("move"), []);
      });
    });
  }
});

describe("the lock is scoped: a replacing upload holds back only what touches the same items", () => {
  const busyEnv = { PROTON_DRIVE_TRASH_WAIT_MS: "300" };
  const during = (check) => async () => {
    const cli = uploadSetup(NODES(), busyEnv);
    await withServer({ setup: cli.setup, fakeMode: "drive", replies: () => ACCEPT }, async (ctx) => {
      const up = cli.upload(ctx);
      assert.ok(await cli.uploading());
      const asked = ctx.asked;
      try { await check(ctx, cli, () => ctx.asked - asked); } finally { cli.release(); }
      assert.ok(!(await up).isError);
    });
  };
  const busy = (ctx, r) => {
    assert.equal(r.isError, true, text(r));
    assert.equal(ctx.lastAudit().code, "busy", text(r));
    assert.match(text(r), /still in progress.*Nothing was changed/s);
  };

  it("unrelated trash, bulk trash and move go on", during(async (ctx, cli) => {
    for (const [tool, args] of [
      ["drive_trash", { path: "/my-files/other/free.txt" }],
      ["drive_bulk_trash", { paths: ["/my-files/other/also.txt"], confirmed: true }],
    ]) {
      const r = await ctx.call(tool, args);
      assert.ok(!r.isError, text(r));
    }
    assert.equal(cli.ran("trash").length, 2);
  }));

  for (const [label, tool, args] of [
    ["the item being replaced", "drive_trash", { path: "/my-files/d/u.txt" }],
    ["its folder", "drive_bulk_trash", { paths: ["/my-files/d"], confirmed: true }],
    ["a move of it", "drive_bulk_move", { sources: ["/my-files/d/u.txt"], destinationFolder: "/my-files/other", confirmed: true }],
    ["a delete of the same name in the trash", "drive_delete", { path: "/trash/u.txt", confirmed: true }],
    ["a restore of the same name", "drive_restore", { path: "/trash/u.txt" }],
    ["empty-trash", "drive_empty_trash", { confirmed: true }],
    ["the item spelled with extra slashes", "drive_trash", { path: "//my-files//d///u.txt/" }],
  ]) {
    it(`${label} is busy, and nobody is asked first`, during(async (ctx, cli, asked) => {
      busy(ctx, await ctx.call(tool, args));
      assert.equal(asked(), 0, ctx.messages.at(-1));
      for (const cmd of ["trash", "move", "delete", "restore", "empty-trash"]) assert.deepEqual(cli.ran(cmd), []);
    }));
  }
});

describe("claims: canonical paths and the kept copies of a cleanup", () => {
  it("another spelling of a held path waits; an escaped slash stays part of the name", async (t) => {
    // AbortSignal.timeout does not keep the process alive; without this Node 22 ends the file while a waiter is pending.
    const alive = setInterval(() => {}, 1000);
    t.after(() => clearInterval(alive));
    const lock = new ClaimLock();
    const free = async (path) => {
      const release = await lock.acquire({ paths: [path] }, AbortSignal.timeout(50)).catch(() => undefined);
      release?.();
      return release !== undefined;
    };
    await lock.acquire({ paths: ["/my-files/a"] });
    await lock.acquire({ paths: ["/my-files/x\\//y"] });
    for (const path of ["//my-files//a//", "/my-files///a/b", "//", "/my-files/x\\///y"]) assert.equal(await free(path), path === "//", path);
    assert.equal(await free("/my-files/a\\/"), true, "the item 'a/' is not 'a'");
  });

  it("a cleanup whose kept copy is being replaced is busy, and nobody is asked first", async () => {
    const same = { size: 5000, sha1: "S1" };
    const cli = uploadSetup([
      folder("d1", "root", "d"), folder("d2", "root", "other"),
      file("f1", "d1", "u.txt", { ...same, mtime: "2020-01-01T00:00:00Z" }),
      file("f2", "d2", "copy.txt", { ...same, mtime: "2021-01-01T00:00:00Z" }),
    ], { PROTON_DRIVE_TRASH_WAIT_MS: "300" });
    await withServer({ setup: cli.setup, fakeMode: "drive", replies: () => ACCEPT }, async (ctx) => {
      const up = cli.upload(ctx);
      assert.ok(await cli.uploading());
      const asked = ctx.asked;
      try {
        const r = await ctx.call("drive_cleanup", { path: "/my-files", fixes: ["duplicates"], confirmed: true });
        assert.equal(r.isError, true, text(r));
        assert.equal(ctx.lastAudit().code, "busy", text(r));
        assert.equal(ctx.asked, asked);
        assert.deepEqual(cli.ran("trash"), []);
      } finally { cli.release(); }
      assert.ok(!(await up).isError);
    });
  });
});

describe("H3: snapshot and replacing upload are one step", () => {
  const snap = { PROTON_DRIVE_SNAPSHOT_BEFORE_OVERWRITE: "1" };

  it("a second replacement that is told busy has made no copy", async () => {
    const cli = uploadSetup(NODES(), { ...snap, PROTON_DRIVE_TRASH_WAIT_MS: "300" });
    await withServer({ setup: cli.setup, fakeMode: "drive", replies: () => ACCEPT }, async (ctx) => {
      const first = cli.upload(ctx);
      assert.ok(await cli.uploading());
      const second = await cli.upload(ctx);
      cli.release();
      assert.ok(!(await first).isError);
      assert.equal(second.isError, true);
      assert.equal(ctx.lastAudit() && ctx.audit().some((e) => e.code === "busy"), true, text(second));
      assert.equal(cli.ran("copy").length, 1, cli.lines().join("\n"));
    });
  });

  for (const [label, env] of [["a thrown upload error", { UPLOAD_FAIL: "1" }], ["failed items", { UPLOAD_FAILED_ITEMS: "1" }]]) {
    it(`${label} after a snapshot returns the snapshot path`, async () => {
      const cli = uploadSetup(NODES(), { ...snap, ...env });
      await withServer({ setup: cli.setup, fakeMode: "drive", replies: () => ACCEPT }, async (ctx) => {
        cli.release();
        const r = await cli.upload(ctx);
        assert.equal(r.isError, true, text(r));
        assert.match(text(r), /\/my-files\/d\/\.versions\/u\.txt\.\d{8}T/);
        assert.doesNotMatch(text(r), /Nothing was (changed|uploaded)/);
      });
    });
  }
});

describe("H6: album operations need a real listing and exactly one match", () => {
  const album = (name, extra = {}) => ({ uid: `a-${name}`, name, album: { photoCount: 0 }, ...extra });
  const service = (listing) => {
    const calls = [];
    const drive = new DriveService(async (args) => { calls.push(args); return args[0] === "album" && args[1] === "list" ? listing : []; });
    return { drive, changes: () => calls.filter((a) => !(a[0] === "album" && a[1] === "list")) };
  };
  const OPS = [
    ["delete with force", (d, p) => d.deleteAlbum(p, true, false)],
    ["delete", (d, p) => d.deleteAlbum(p, false, false)],
    ["update", (d, p) => d.updateAlbum(p, "B")],
    ["add", (d, p) => d.addPhotoToAlbum(p, "/photos/p.jpg")],
    ["remove", (d, p) => d.removePhotoFromAlbum(p, "/photos/p.jpg")],
    ["list photos", (d, p) => d.listAlbumPhotos(p)],
  ];
  for (const [label, op] of OPS) {
    it(`${label}: refused on a blank listing, no match, two matches and a path that is not an album`, async () => {
      for (const [listing, path] of [
        [null, "/albums/Trip"],
        [{}, "/albums/Trip"],
        [[], "/albums/Trip"],
        [[album("Other")], "/albums/Trip"],
        [[album("Trip"), album("Trip")], "/albums/Trip"],
        [[album("Trip")], "/albums/Trip/x"],
        [[album("a/b"), album("a/b")], "/albums/a\\/b"],
      ]) {
        const s = service(listing);
        await assert.rejects(op(s.drive, path), `${JSON.stringify(listing)} ${path}`);
        assert.deepEqual(s.changes(), [], `${JSON.stringify(listing)} ${path}`);
      }
    });
  }

  it("force overrides only the non-empty check", async () => {
    const s = service([album("Trip", { album: { photoCount: 3 } })]);
    await assert.rejects(s.drive.deleteAlbum("/albums/Trip", false, false), /still contains 3/);
    await s.drive.deleteAlbum("/albums/Trip", true, false);
    assert.deepEqual(s.changes(), [["album", "delete", "/albums/Trip", "--force"]]);
  });

  it("create is refused when the listing is not one", async () => {
    const s = service(null);
    await assert.rejects(s.drive.createAlbum("Trip"), /album list/i);
    assert.deepEqual(s.changes(), []);
  });
});

describe("M1: what cannot be restored from here is said before the approval", () => {
  const nodes = [
    folder("d1", "root", "docs"), folder("d2", "root", "inbox"),
    file("a", "d1", "x.txt"), file("b", "d2", "x.txt"), file("c", "d1", "old.txt"), file("d", "d1", "fine.txt"),
    file("t", "root", "old.txt", { trashTime: "2026-11-19T10:00:00Z" }),
  ];
  const paths = ["/my-files/docs/x.txt", "/my-files/inbox/x.txt", "/my-files/docs/old.txt", "/my-files/docs/fine.txt"];

  it("in the plan and in the question", async () => {
    await withServer({ setup: driveSetup(nodes), fakeMode: "drive", replies: () => ACCEPT }, async (ctx) => {
      const plan = JSON.parse(text(await ctx.call("drive_bulk_trash", { paths })));
      assert.equal(plan.manualRestoreOnly, 3);
      assert.match(plan.manualRestoreNote, /web or desktop app/);
      const r = await ctx.call("drive_bulk_trash", { paths, confirmed: true });
      assert.ok(!r.isError, text(r));
      assert.match(ctx.messages[0], /cannot be restored from here[^\n]*: 3/);
    });
  });

  it("a same-named item that reaches the trash while the question is open voids the approval", async () => {
    let ctxRef;
    const replies = () => { patchState(ctxRef, (n) => { n.t2 = file("t2", "root", "fine.txt", { trashTime: "2026-12-30T10:00:00Z" }); }); return ACCEPT; };
    await withServer({ setup: driveSetup(nodes), fakeMode: "drive", replies }, async (ctx) => {
      ctxRef = ctx;
      const r = await ctx.call("drive_bulk_trash", { paths, confirmed: true });
      assert.equal(r.isError, true, text(r));
      assert.deepEqual(trashedUids(ctx), ["t", "t2"]);
    });
  });
});

describe("M4: counts only from a result that can be counted", () => {
  const run = async (result) => {
    const drive = new DriveService(async () => result);
    return await drive.bulkTrash(["/my-files/a", "/my-files/b"]).then(() => assert.fail("accepted"), (e) => e.message);
  };
  it("a shapeless or oversized answer gives no count", async () => {
    for (const result of [{}, null, [{ ok: true }, { ok: true }, { ok: true }], [{ ok: true }]]) {
      const msg = await run(result);
      assert.doesNotMatch(msg, /\d+ of 2 items succeeded/, JSON.stringify(result));
      assert.match(msg, /unknown/i);
    }
  });

  it("a partial bulk trash returns the undo code and what was verified", async () => {
    const nodes = [file("a", "root", "a.txt"), file("b", "root", "b.txt")];
    await withServer({ setup: driveSetup(nodes, { FAKE_FAIL_TRASH_UIDS: "b" }), fakeMode: "drive", replies: () => ACCEPT }, async (ctx) => {
      const r = await ctx.call("drive_bulk_trash", { paths: ["/my-files/a.txt", "/my-files/b.txt"], confirmed: true });
      assert.equal(r.isError, true, text(r));
      assert.match(text(r), /1 of 2 item\(s\) verified in the trash \(undo code [A-Z2-9]{4}-[A-Z2-9]{4}\)/);
    });
  });

  it("a partial bulk move too", async () => {
    const nodes = [folder("d", "root", "d"), file("a", "root", "a.txt"), file("b", "root", "b.txt")];
    await withServer({ setup: driveSetup(nodes, { FAKE_FAIL_UIDS: "b" }), fakeMode: "drive", replies: () => ACCEPT }, async (ctx) => {
      const r = await ctx.call("drive_bulk_move", { sources: ["/my-files/a.txt", "/my-files/b.txt"], destinationFolder: "/my-files/d", confirmed: true });
      assert.equal(r.isError, true, text(r));
      assert.match(text(r), /1 of 2 item\(s\) verified at the destination \(undo code [A-Z2-9]{4}-[A-Z2-9]{4}\)/);
    });
  });
});

describe("M10: clearing the content index", () => {
  const sandbox = async (fn) => {
    const dir = mkdtempSync(join(tmpdir(), "pdm-ci-"));
    process.env.PROTON_DRIVE_INDEX_DIR = dir;
    const securityLog = join(dir, "security.log");
    const securityBin = join(dir, "security");
    writeFileSync(securityBin, `#!/bin/sh\necho "$@" >> "${securityLog}"\n`);
    chmodSync(securityBin, 0o755);
    const keys = { platform: "darwin", env: {}, securityBin };
    try { return await fn({ securityLog, keys }); } finally { delete process.env.PROTON_DRIVE_INDEX_DIR; rmSync(dir, { recursive: true, force: true }); }
  };

  it("refuses a path: it always removes the whole index", () => sandbox(async () => {
    writeFileSync(contentIndexPath(), "x");
    await assert.rejects(driveContentIndex({}, { action: "clear", path: "/my-files/A" }), /every indexed folder/);
    assert.ok(existsSync(contentIndexPath()));
  }));

  it("a file that could not be deleted keeps its key and is not reported as deleted", () => sandbox(async ({ keys, securityLog }) => {
    mkdirSync(contentIndexPath()); // unlink fails on a directory
    const r = await clearContentIndex({ keys, accountKey: async () => "account" }, {});
    assert.equal(r.deleted, false);
    assert.equal(r.keyRemoved, false);
    assert.match(r.note, /could not be deleted/);
    assert.equal(existsSync(securityLog), false, "the key was touched");
  }));

  it("is advertised as destructive", async () => {
    await withServer({}, async (ctx) => {
      const tool = (await ctx.client.listTools()).tools.find((t) => t.name === "drive_content_index");
      assert.equal(tool.annotations.destructiveHint, true);
      assert.match(tool.description, /all indexed folders/);
    });
  });
});

describe("M11: a truncated comparison does not move the baseline", () => {
  const node = (i) => ({ path: `/my-files/f${i}`, type: "file", size: i });
  const walk = (nodes) => async () => ({ root: "/my-files", nodes, complete: true, partial: false, skipped: [], fromCache: false, ageMs: 0 });

  it("keeps the old snapshot until a call shows everything", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pdm-snap-"));
    process.env.PROTON_DRIVE_INDEX_DIR = dir;
    process.env.PROTON_DRIVE_INDEX = "1";
    const call = (nodes, o) => driveRecentChanges({}, { path: "/my-files", ...o }, { walk: walk(nodes), accountKey: async () => "acc" });
    try {
      await call([node(1), node(2), node(3)], { snapshot: "save" });
      const cut = await call([], { snapshot: "save", limit: 2 });
      assert.equal(cut.saved, false);
      assert.match(cut.note, /not saved/i);
      assert.equal((await call([], { snapshot: "diff", limit: 500 })).removed.total, 3);
      assert.equal((await call([], { snapshot: "save", limit: 3 })).saved, true);
      assert.equal((await call([], { snapshot: "diff" })).removed.total, 0);
    } finally {
      delete process.env.PROTON_DRIVE_INDEX_DIR;
      delete process.env.PROTON_DRIVE_INDEX;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
