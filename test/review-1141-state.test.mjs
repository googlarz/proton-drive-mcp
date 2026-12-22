// 1.14.2 review fixes: account-bound state, cache invalidation, listing metadata, planners and audits (correctness #5, #18, #20-#29; product H4, M3-M5, M9, M10).
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs, { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DriveService } from "../dist/services/drive.js";
import { walkTree, currentAccountKey, resetWalkCacheForTests, flushWalkIndexForTests, abortBackgroundRefreshes, settleIndexWrites } from "../dist/services/walk.js";
import { driveContentIndex } from "../dist/services/contentIndex.js";
import { driveSharingAudit, findDuplicateCandidates } from "../dist/services/analytics.js";
import { computeCheckup, checkupFindingPage } from "../dist/services/checkup.js";
import { runCheckup } from "../dist/services/cleanupRun.js";
import { diffTrees, syncPlan } from "../dist/services/plan.js";
import { readDriveContent } from "../dist/services/content.js";
import { driveReadMany } from "../dist/services/readMany.js";
import { sweepStaleTempDirs } from "../dist/utils/tempSweep.js";
import { registerTempDir, unregisterTempDir } from "../dist/utils/tempDirs.js";
import { DriveNotAuthenticatedError } from "../dist/utils/errors.js";
import { ACCEPT, withServer, text } from "./helpers/approval-harness.mjs";
import { driveSetup, file as stateFile, folder as stateFolder, patchState, readJournal } from "./helpers/drive-state.mjs";
import { loadOptional, skipUnlessOptional } from "./helpers/optional-deps.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const dirItem = (name, parentUid = "p", extra = {}) => ({ uid: `d-${name}`, parentUid, type: "folder", name: { ok: true, value: name }, isShared: false, isSharedByUrl: false, ...extra });
const fileItem = (name, parentUid = "p", extra = {}) => ({
  uid: `f-${name}`, parentUid, type: "file", name: { ok: true, value: name }, isShared: false, isSharedByUrl: false,
  modificationTime: "2026-01-02T00:00:00.000Z", activeRevision: { claimedSize: 2000, claimedModificationTime: "2025-05-05T00:00:00.000Z" }, ...extra,
});

/** A DriveService whose `filesystem list` answers come from `world.tree`; every other command goes to `world.other`. */
function world(tree, other = () => null) {
  const w = { tree, calls: [], delay: 0 };
  w.lists = () => w.calls.filter((a) => a[0] === "filesystem" && a[1] === "list").map((a) => a[2]);
  w.svc = new DriveService(async (args) => {
    w.calls.push(args);
    if (args[0] === "filesystem" && args[1] === "list") {
      const tree = w.tree; // the account this call was made in, also when it answers late
      if (w.delay) await sleep(w.delay);
      if (w.signedOut) throw new DriveNotAuthenticatedError("proton-drive auth login");
      const v = tree[args[2]];
      if (v === undefined) throw new Error(`Node not found: ${args[2]}`);
      return typeof v === "function" ? v() : v;
    }
    if (args[0] === "auth") { w.signedOut = true; return null; }
    return other(args);
  });
  return w;
}
const accountA = () => ({ "/my-files": [fileItem("a.pdf", "root-a")] });
const accountB = () => ({ "/my-files": [fileItem("b.pdf", "root-b")] });
const names = (r) => r.nodes.map((n) => n.path);

const fresh = () => { resetWalkCacheForTests(); for (const k of Object.keys(process.env)) if (k.startsWith("PROTON_DRIVE_WALK_") || k.startsWith("PROTON_DRIVE_INDEX") || k.startsWith("PROTON_DRIVE_CONTENT_INDEX")) delete process.env[k]; };
beforeEach(fresh);
afterEach(async () => { abortBackgroundRefreshes(); await flushWalkIndexForTests(); fresh(); });

describe("#5 / H4: logout and account switch", () => {
  it("logout drops the cached walk and the remembered account", async () => {
    const w = world(accountA());
    assert.deepEqual(names(await walkTree(w.svc, "/my-files")), ["/my-files/a.pdf"]);
    assert.equal(await currentAccountKey(w.svc), "root-a");
    await w.svc.authLogout();
    await assert.rejects(walkTree(w.svc, "/my-files"), DriveNotAuthenticatedError, "nothing is served from the cache after logout");
    await assert.rejects(currentAccountKey(w.svc), DriveNotAuthenticatedError);
    w.signedOut = false; w.tree = accountB();
    assert.equal(await currentAccountKey(w.svc), "root-b");
    assert.deepEqual(names(await walkTree(w.svc, "/my-files")), ["/my-files/b.pdf"]);
  });

  it("a walk still running at logout cannot fill the cache afterwards", async () => {
    const w = world(accountA());
    w.delay = 40;
    const early = walkTree(w.svc, "/my-files").catch((e) => e);
    await sleep(5);
    await w.svc.authLogout();
    await early;
    w.signedOut = false; w.tree = accountB(); w.delay = 0;
    await sleep(60);
    assert.deepEqual(names(await walkTree(w.svc, "/my-files")), ["/my-files/b.pdf"]);
  });

  it("a switch made outside this process is noticed by the next account-bound call and clears the cache", async () => {
    const w = world(accountA());
    await walkTree(w.svc, "/my-files");
    assert.equal(await currentAccountKey(w.svc), "root-a");
    w.tree = accountB();
    assert.equal(await currentAccountKey(w.svc), "root-b");
    assert.deepEqual(names(await walkTree(w.svc, "/my-files")), ["/my-files/b.pdf"]);
  });

  it("an emptied root keeps the account known in this session", async () => {
    const w = world(accountA());
    await currentAccountKey(w.svc);
    w.tree = { "/my-files": [] };
    assert.equal(await currentAccountKey(w.svc), "root-a");
  });

  it("the content index saves nothing when the account changes while files are read", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pdci-switch-"));
    Object.assign(process.env, { PROTON_DRIVE_INDEX_DIR: dir, PROTON_DRIVE_CONTENT_INDEX: "1", PROTON_DRIVE_CONTENT_INDEX_KEY: "ab".repeat(32) });
    try {
      let account = "acct-a";
      const node = { path: "/my-files/Docs/x.txt", uid: "u1", type: "file", size: 5, mtime: "2026-01-01T00:00:00Z", mediaType: "text/plain" };
      await assert.rejects(driveContentIndex({}, { path: "/my-files/Docs" }, {
        walk: async (_d, root) => ({ root, nodes: [node], complete: true, callsMade: 1, skipped: [], fromCache: false, ageMs: 0 }),
        accountKey: async () => account,
        load: async () => { account = "acct-b"; return { text: "words of the other account" }; },
      }), /account/i);
      assert.equal(fs.readdirSync(dir).length, 0);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it("server: the undo journal follows the signed-in account", async () => {
    const nodes = [stateFolder("d1", "root", "docs"), stateFile("f1", "d1", "one.txt"), stateFile("f2", "d1", "two.txt")];
    await withServer({ fakeMode: "drive", setup: driveSetup(nodes), replies: () => ACCEPT }, async (ctx) => {
      const first = JSON.parse(text(await ctx.call("drive_rename", { path: "/my-files/docs/one.txt", newName: "uno.txt" })));
      assert.equal(readJournal(ctx, first.undoId).account, "root");
      patchState(ctx, (all) => { for (const n of Object.values(all)) if (n.parentUid === "root") n.parentUid = "root2"; all.root.uid = "root2"; });
      const second = JSON.parse(text(await ctx.call("drive_rename", { path: "/my-files/docs/two.txt", newName: "dos.txt" })));
      assert.equal(readJournal(ctx, second.undoId).account, "root2");
    });
  });
});

describe("#18 / M3: sharing and album changes invalidate cached walks", () => {
  const shareWorld = () => {
    const tree = { "/my-files": [fileItem("secret.pdf", "root-a")] };
    return world(tree, (args) => {
      if (args[0] === "sharing" && args[1] === "set-url") { tree["/my-files"] = [fileItem("secret.pdf", "root-a", { isSharedByUrl: true })]; return { url: "https://x", role: "viewer" }; }
      if (args[0] === "sharing" && args[1] === "status") return { urlAccess: { url: "https://x", role: "viewer" } };
      return null;
    });
  };

  it("an audit right after set_url finds the link", async () => {
    const w = shareWorld();
    assert.equal((await driveSharingAudit(w.svc, { path: "/my-files" })).sharedNodes, 0);
    await w.svc.shareSetUrl("/my-files/secret.pdf", "viewer", "pw", "2030-01-01");
    assert.equal((await driveSharingAudit(w.svc, { path: "/my-files" })).sharedNodes, 1);
  });

  for (const [label, run] of [
    ["invite", (s) => s.shareInvite("/my-files/secret.pdf", "a@b.c", "viewer")],
    ["remove", (s) => s.shareRemove("/my-files/secret.pdf", [], true)],
    ["remove_url", (s) => s.shareRemoveUrl("/my-files/secret.pdf")],
  ]) {
    it(`${label} drops the cached walk, also when the CLI call fails`, async () => {
      const w = world({ "/my-files": [fileItem("secret.pdf", "root-a")] }, () => { throw new Error("boom"); });
      await walkTree(w.svc, "/my-files");
      await assert.rejects(run(w.svc), /boom/);
      assert.equal((await walkTree(w.svc, "/my-files")).fromCache, false);
    });
  }

  it("accepting an invitation and leaving a share drop cached shared-with-me walks", async () => {
    const w = world({ "/shared-with-me": [] });
    await walkTree(w.svc, "/shared-with-me");
    await w.svc.invitationAccept("u1");
    assert.equal((await walkTree(w.svc, "/shared-with-me")).fromCache, false);
    await w.svc.shareLeave("/shared-with-me/x");
    assert.equal((await walkTree(w.svc, "/shared-with-me")).fromCache, false);
  });

  it("an album change drops cached photo walks; reading does not", async () => {
    const w = world({ "/albums": [] }, (args) => (args[1] === "list" ? [] : null));
    await walkTree(w.svc, "/albums");
    await w.svc.listAlbums();
    assert.equal((await walkTree(w.svc, "/albums")).fromCache, true);
    await w.svc.createAlbum("Trip");
    assert.equal((await walkTree(w.svc, "/albums")).fromCache, false);
  });
});

describe("#20 / #21: revision identity and upload time", () => {
  it("#21: the walk reports the active revision's upload time, else the node's modification time", async () => {
    const w = world({ "/my-files": [
      fileItem("new.pdf", "r", { modificationTime: "2026-01-01T00:00:00Z", activeRevision: { uid: "rev2", claimedSize: 1, creationTime: "2026-12-01T00:00:00Z" } }),
      fileItem("old.pdf", "r", { modificationTime: "2026-02-02T00:00:00Z", activeRevision: { claimedSize: 1 } }),
    ] });
    const r = await walkTree(w.svc, "/my-files");
    assert.deepEqual(r.nodes.map((n) => [n.path, n.uploadedAt]), [["/my-files/new.pdf", "2026-12-01T00:00:00Z"], ["/my-files/old.pdf", "2026-02-02T00:00:00Z"]]);
  });

  for (const [what, change] of [["uid", { uid: "u2" }], ["revision", { revisionId: "rev2|2026-03-01" }], ["upload time", { uploadedAt: "2026-03-01T00:00:00Z" }]]) {
    it(`#20: a same-size replacement with a different ${what} is indexed again`, async () => {
      const dir = mkdtempSync(join(tmpdir(), "pdci-sig-"));
      Object.assign(process.env, { PROTON_DRIVE_INDEX_DIR: dir, PROTON_DRIVE_CONTENT_INDEX: "1", PROTON_DRIVE_CONTENT_INDEX_KEY: "ab".repeat(32) });
      try {
        let node = { path: "/my-files/Docs/x.txt", uid: "u1", revisionId: "rev1|2026-01-01", type: "file", size: 123, mtime: "2026-02-01T00:00:00Z", uploadedAt: "2026-02-01T00:00:00Z", mediaType: "text/plain" };
        const deps = { walk: async (_d, root) => ({ root, nodes: [node], complete: true, callsMade: 1, skipped: [], fromCache: false, ageMs: 0 }), accountKey: async () => "acct", load: async () => ({ text: "hello" }) };
        const run = () => driveContentIndex({}, { path: "/my-files/Docs" }, deps);
        await run();
        assert.equal((await run()).unchanged, 1);
        node = { ...node, ...change };
        assert.equal((await run()).indexed, 1);
      } finally { rmSync(dir, { recursive: true, force: true }); }
    });
  }
});

describe("#22: album deletion with an unknown photo count", () => {
  const albums = (photos) => world({}, (args) => {
    if (args[1] === "list") return [{ uid: "al", name: { ok: true, value: "Trip" }, album: {} }];
    if (args[1] === "photos") return photos;
    return null;
  });
  const deleted = (w) => w.calls.some((a) => a[0] === "album" && a[1] === "delete");

  it("is reported as unknown, not zero", async () => {
    assert.equal((await albums([]).svc.listAlbums())[0].photoCount, undefined);
  });
  for (const [label, photos] of [["has photos", [{ nodeUid: "p1" }]], ["cannot be listed", null]]) {
    it(`refuses without force when the album ${label}`, async () => {
      const w = albums(photos);
      await assert.rejects(w.svc.deleteAlbum("/albums/Trip", false, false), /photo/i);
      assert.equal(deleted(w), false);
    });
  }
  it("deletes when the photo list is explicitly empty", async () => {
    const w = albums([]);
    await w.svc.deleteAlbum("/albums/Trip", false, false);
    assert.equal(deleted(w), true);
  });
});

describe("#23 / M10: the sync plan does not claim what it could not compare", () => {
  const walk = (nodes) => ({ root: "/my-files/p", nodes, complete: true, callsMade: 1, skipped: [], fromCache: false, ageMs: 0 });
  const local = [{ path: "a", size: 2048, mtimeMs: Date.parse("2026-01-01T00:00:00Z") }];

  for (const compare of ["size-mtime", "sha1"]) {
    it(`${compare}: a Drive file without size, time or hash is unverified, not identical`, async () => {
      const d = await diffTrees(local, walk([{ path: "/my-files/p/a", uid: "u", type: "file" }]), { compare, hashLocal: async () => "aa" });
      assert.equal(d.identicalCount, 0);
      assert.deepEqual(d.unverified.map((i) => i.path), ["a"]);
    });
  }

  it("an unreadable local folder makes the plan incomplete and its Drive files are not called Drive-only", { skip: process.getuid?.() === 0 }, async () => {
    const dir = mkdtempSync(join(tmpdir(), "plan-unread-"));
    mkdirSync(join(dir, "locked"));
    writeFileSync(join(dir, "locked", "x"), "1");
    chmodSync(join(dir, "locked"), 0o000);
    try {
      const nodes = [{ path: "/my-files/p/locked/x", uid: "u", type: "file", size: 1 }, { path: "/my-files/p/other", uid: "o", type: "file", size: 1 }];
      const r = await syncPlan({}, { localPath: dir, drivePath: "/my-files/p", direction: "both" }, async () => walk(nodes));
      assert.equal(r.complete, false);
      assert.deepEqual(r.onlyDrive.map((i) => i.path), ["other"]);
      assert.deepEqual(r.unverified.map((i) => i.path), ["locked/x"]);
      assert.equal(r.counts.unverified, 1);
    } finally { chmodSync(join(dir, "locked"), 0o700); rmSync(dir, { recursive: true, force: true }); }
  });
});

describe("#24: duplicate grouping stays linear", () => {
  const many = (n) => Array.from({ length: n }, (_, i) => ({ path: `/my-files/f${i}`, uid: `u${i}`, type: "file", size: 5000 }));
  it("groups 60,000 same-size files quickly", () => {
    const nodes = many(60_000);
    const t = performance.now();
    assert.equal(findDuplicateCandidates(nodes, 1)[0].members.length, 60_000);
    assert.ok(performance.now() - t < 1500, `took ${performance.now() - t} ms`);
  });
  it("checkup handles a group larger than the argument limit", () => {
    const s = computeCheckup({ nodes: many(200_000), rootPath: "/my-files", trash: { count: 0, bytes: 0 }, opts: { now: Date.now(), sharing: false, scanInfo: { files: 0, folders: 0, bytes: 0, complete: true, ageMs: 0 } } });
    assert.equal(s.findings.find((f) => f.id === "duplicates").count, 199_999);
  });
});

describe("#25: a bulk change rewrites the saved index once", () => {
  it("bulkTrash of 20 items", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pdidx-batch-"));
    Object.assign(process.env, { PROTON_DRIVE_INDEX: "1", PROTON_DRIVE_INDEX_DIR: join(dir, "idx") });
    const realRename = fs.renameSync;
    try {
      const items = Array.from({ length: 30 }, (_, i) => fileItem(`f${i}`, "root-a"));
      // A change counts only when the CLI answers with one confirmed result per item.
      const w = world({ "/my-files": items }, (args) => args.slice(2).map(() => ({ ok: true })));
      await walkTree(w.svc, "/my-files");
      assert.equal(await settleIndexWrites(), true);
      let writes = 0;
      fs.renameSync = (from, to) => { if (String(to).endsWith("walk-index.json")) writes++; return realRename(from, to); };
      syncBuiltinESMExports();
      await w.svc.bulkTrash(items.slice(0, 20).map((i) => `/my-files/${i.name.value}`));
      assert.equal(writes, 1);
    } finally {
      fs.renameSync = realRename;
      syncBuiltinESMExports();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("#26: capped extraction ends the pagination", async () => {
  const need = await skipUnlessOptional("fflate");
  it("no nextOffset once the extracted text is exhausted", need, async () => {
    const fflate = await loadOptional("fflate");
    const bytes = Buffer.from(fflate.zipSync({ "word/document.xml": new TextEncoder().encode("<w:document><w:body><w:p><w:r><w:t>abcdefghij</w:t></w:r></w:p></w:body></w:document>") }));
    const drive = {
      info: async () => ({ type: "file", mediaType: "application/octet-stream", activeRevision: { claimedSize: 10 } }),
      download: async (_r, dir) => { writeFileSync(join(dir, "a.docx"), bytes); return { downloaded: 1, skipped: 0, failed: 0 }; },
    };
    const deps = { worker: { maxTextChars: 6 } };
    const first = await readDriveContent(drive, { path: "/my-files/a.docx", maxChars: 4 }, deps);
    assert.equal(first.nextOffset, 4);
    const last = await readDriveContent(drive, { path: "/my-files/a.docx", maxChars: 4, offset: 4 }, deps);
    assert.equal(last.truncated, true);
    assert.equal(last.nextOffset, undefined);
    assert.match(last.note, /capped/);
    const many = await driveReadMany(drive, { paths: ["/my-files/a.docx"] }, deps);
    assert.equal(many.results[0].truncated, true);
    assert.equal(many.results[0].nextOffset, undefined);
  });
});

describe("#27: the temp sweep removes only directories this server made", () => {
  it("leaves look-alike directories without the owner marker", async () => {
    const root = mkdtempSync(join(tmpdir(), "sweep-owner-"));
    try {
      const old = new Date(Date.now() - 2 * 3600_000);
      const make = (n) => { const d = join(root, n); mkdirSync(d); writeFileSync(join(d, "f"), "x"); utimesSync(d, old, old); return d; };
      const mine = make("pdmcp-read-Ab12Cd");
      registerTempDir(mine);
      const theirs = [make("pdmcp-read-archive"), make("pdmcp-read-backup")];
      await sweepStaleTempDirs(root);
      assert.equal(existsSync(mine), false);
      for (const d of theirs) assert.equal(existsSync(d), true, d);
      assert.deepEqual(fs.readdirSync(root).sort(), ["pdmcp-read-archive", "pdmcp-read-backup"], "the marker goes with its directory");
      unregisterTempDir(mine);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});

describe("#28: retries stay inside maxCalls", () => {
  it("several failing folders cannot exceed the budget", async () => {
    const fail = () => { throw new Error("flaky"); };
    const w = world({ "/my-files": ["a", "b", "c"].map((n) => dirItem(n, "r")), "/my-files/a": fail, "/my-files/b": fail, "/my-files/c": fail });
    const r = await walkTree(w.svc, "/my-files", { maxCalls: 5 });
    assert.equal(w.lists().length, 5);
    assert.equal(r.callsMade, 5);
    assert.equal(r.complete, false);
  });
});

const info = (o = {}) => ({ files: 0, folders: 0, bytes: 0, complete: true, ageMs: 0, ...o });
const summary = (nodes, extra = {}, opts = {}) => computeCheckup({ nodes, rootPath: "/my-files", trash: { count: 0, bytes: 0 }, opts: { now: Date.parse("2026-12-01"), sharing: true, scanInfo: info(), ...opts }, ...extra });
const finding = (s, id) => s.findings.find((f) => f.id === id);

describe("#29 / M9: folders with unscanned content are not empty", () => {
  const nodes = [
    { path: "/my-files/repo", uid: "r", type: "folder" }, { path: "/my-files/repo/.git", uid: "g", parentUid: "r", type: "folder" },
    { path: "/my-files/proj", uid: "p", type: "folder" }, { path: "/my-files/proj/node_modules", uid: "n", parentUid: "p", type: "folder" },
    { path: "/my-files/void", uid: "v", type: "folder" },
  ];
  it("neither the excluded folder nor its parent is reported", () => {
    assert.deepEqual(finding(summary(nodes), "empty-folders").samples, ["/my-files/void"]);
    assert.deepEqual(checkupFindingPage(nodes, "empty-folders", { now: 0, complete: true }).items.map((i) => i.path), ["/my-files/void"]);
  });
});

describe("M4: a checkup of a folder inside a shared place", () => {
  const tree = (flags) => ({
    "/my-files": [dirItem("Shared", "r", flags)],
    "/my-files/Shared": [dirItem("sub", "d-Shared")],
    "/my-files/Shared/sub": [fileItem("passport.pdf", "d-sub")],
  });
  const run = (flags, extra = {}) => {
    const w = world({ ...tree(flags), "/trash": [] }, (a) => (a[1] === "status" ? { urlAccess: { url: "https://x", role: "viewer" } } : null));
    return runCheckup(w.svc, { path: "/my-files/Shared/sub", sharing: true, skipTrash: false, ...extra });
  };

  it("sees the public link above it and the sensitive file it exposes", async () => {
    const s = await run({ isSharedByUrl: true });
    assert.equal(finding(s, "sensitive-exposed").count, 1);
    assert.deepEqual(finding(s, "public-links").samples, ["/my-files/Shared"]);
    const page = await run({ isSharedByUrl: true }, { finding: "sensitive-exposed" });
    assert.deepEqual(page.items.map((i) => i.path), ["/my-files/Shared/sub/passport.pdf"]);
    assert.equal(page.items[0].sharedVia, "/my-files/Shared");
  });

  it("says so when the sharing above it cannot be determined", async () => {
    const s = await run({ isShared: undefined, isSharedByUrl: undefined });
    assert.ok(s.caveats.some((c) => /folder above/i.test(c)), JSON.stringify(s.caveats));
  });
});

describe("M5: a failed sharing lookup is unknown, not 'no external access'", () => {
  const nodes = [{ path: "/my-files/s", uid: "s", type: "file", size: 1, isShared: true }];
  const audit = { items: [], errors: [{ path: "/my-files/s", error: "boom" }] };
  it("summary: warns and says how many checks failed", () => {
    const s = summary(nodes, { sharingAudit: audit });
    assert.equal(finding(s, "outside-access").severity, "warn");
    assert.ok(s.caveats.some((c) => /1 sharing status check.*unknown/i.test(c)), JSON.stringify(s.caveats));
  });
  it("detail: external is 'unknown'", () => {
    assert.equal(checkupFindingPage(nodes, "outside-access", { now: 0, sharingAudit: audit }).items[0].external, "unknown");
    assert.equal(checkupFindingPage(nodes, "outside-access", { now: 0 }).items[0].external, "unknown");
  });
  it("run: the errors reach the detail page", async () => {
    const w = world({ "/my-files": [fileItem("s.txt", "r", { isShared: true })] }, () => { throw new Error("status unavailable"); });
    const page = await runCheckup(w.svc, { path: "/my-files", finding: "outside-access", sharing: true, skipTrash: true });
    assert.equal(page.items[0].external, "unknown");
    assert.ok(page.caveats.some((c) => /sharing status check/i.test(c)), JSON.stringify(page.caveats));
  });
});
