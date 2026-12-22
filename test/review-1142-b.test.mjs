// Regression tests for the 1.14.1 review findings (correctness #2-#4, #9-#12, #14-#17; product M1, M2, M6, M11).
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FAKE_CLI } from "./helpers/mcp-client.mjs";
import { ACCEPT, withServer, text } from "./helpers/approval-harness.mjs";
import { driveSetup, file, folder, trashedUids, readJournal, seedJournal } from "./helpers/drive-state.mjs";

process.env.PROTON_DRIVE_BIN = FAKE_CLI;
const { DriveService } = await import("../dist/services/drive.js");
const { walkTree, currentAccountKey, resetWalkCacheForTests } = await import("../dist/services/walk.js");
const { planCleanup } = await import("../dist/services/cleanup.js");
const { planUndo, applyUndo } = await import("../dist/services/undo.js");
const { beginBatch } = await import("../dist/services/undoRecord.js");
const { createUndoJournal } = await import("../dist/utils/undoJournal.js");
const { snapshotBeforeOverwrite } = await import("../dist/services/snapshot.js");
const { runDrive } = await import("../dist/utils/subprocess.js");

const sandbox = async (fn) => {
  const dir = mkdtempSync(join(tmpdir(), "rev1142b-"));
  try { return await fn(dir); } finally { rmSync(dir, { recursive: true, force: true }); }
};
const item = (uid, name, extra = {}) => ({ uid, name: { ok: true, value: name }, type: "file", ...extra });
const dirItem = (uid, name, extra = {}) => item(uid, name, { type: "folder", ...extra });
const UNVERIFIED = { ok: false, error: { name: "InvalidNameError" } };

/** A tiny in-memory Drive behind the runner interface: `nodes` uid -> {parent, name, type}; the root is "root" = /my-files. */
function memDrive(nodes, hooks = {}) {
  const calls = [];
  const live = () => Object.entries(nodes).filter(([, n]) => !n.trashed);
  const pathOf = (uid) => (uid === "root" ? "/my-files" : `${pathOf(nodes[uid].parent)}/${nodes[uid].name}`);
  const at = (p) => (p === "/my-files" ? "root" : live().find(([u]) => u !== "root" && pathOf(u) === p)?.[0]);
  const listed = (uid, n) => ({ uid, parentUid: n.parent, name: { ok: true, value: n.name }, type: n.type ?? "file" });
  const run = async (args) => {
    calls.push([...args]);
    const early = hooks.before?.(args, nodes);
    if (early !== undefined) return early;
    const [group, sub, ...rest] = args;
    let out = [];
    if (group === "filesystem" && sub === "list") {
      const p = rest[0];
      if (p === "/trash") out = Object.entries(nodes).filter(([, n]) => n.trashed).map(([u, n]) => listed(u, n));
      else {
        const dir = at(p);
        if (!dir) throw new Error(`Item not found: ${p}`);
        out = live().filter(([, n]) => n.parent === dir).map(([u, n]) => listed(u, n));
      }
    } else if (sub === "info") {
      const u = at(rest[0]);
      if (!u) throw new Error(`Node not found: ${rest[0]}`);
      out = listed(u, nodes[u]);
    } else if (sub === "move") {
      const dst = at(rest.at(-1));
      out = rest.slice(0, -1).map((p) => { const u = at(p); nodes[u].parent = dst; return { uid: u, ok: true }; });
    } else if (sub === "rename") {
      const u = at(rest[0]);
      nodes[u].name = rest[1];
      out = listed(u, nodes[u]);
    }
    hooks.after?.(args, nodes);
    return out;
  };
  return { drive: new DriveService(run), calls, nodes };
}

describe("#2 no output is never an empty folder", () => {
  it("list throws when the CLI prints nothing", async () => {
    await assert.rejects(() => new DriveService(async () => null).list("/my-files/full"), /no output/i);
  });

  it("a walk reports the folder as skipped and incomplete", async () => {
    resetWalkCacheForTests();
    const drive = new DriveService(async (args) => (args.at(-1) === "/my-files" ? [dirItem("d1", "full", { parentUid: "root" })] : null));
    const w = await walkTree(drive, "/my-files", { refresh: true, noDisk: true, budgetMs: 0 });
    assert.equal(w.complete, false);
    assert.deepEqual(w.skipped.map((s) => s.path), ["/my-files/full"]);
  });
});

describe("#3 unverified names and duplicate paths", () => {
  it("list marks an entry whose name could not be verified", async () => {
    const [f] = await new DriveService(async () => [{ uid: "u1", name: UNVERIFIED, type: "file" }]).list("/my-files");
    assert.equal(f.nameUnavailable, true);
  });

  it("a walk neither lists into an unnamed folder nor calls the tree complete", async () => {
    resetWalkCacheForTests();
    const seen = [];
    const drive = new DriveService(async (args) => {
      seen.push(args.at(-1));
      return args.at(-1) === "/my-files" ? [{ uid: "d1", parentUid: "root", name: UNVERIFIED, type: "folder" }] : [];
    });
    const w = await walkTree(drive, "/my-files", { refresh: true, noDisk: true, budgetMs: 0 });
    assert.equal(w.complete, false);
    assert.deepEqual(seen, ["/my-files"]);
    assert.equal(w.nodes.length, 0);
  });

  it("the cleanup planner refuses two items with one path", () => {
    const node = (uid) => ({ uid, path: "/my-files/x", type: "file", size: 5000, parentUid: "root" });
    const plan = planCleanup({ nodes: [node("a"), node("b")], rootPath: "/my-files", fixes: ["duplicates"], trashNames: new Map(), complete: true, rootShared: false });
    assert.equal(plan.ok, false);
    assert.match(plan.reason, /same path/);
  });

  it("restore and delete refuse a trashed item with an unverified name", async () => {
    const drive = new DriveService(async () => [{ uid: "u1", name: UNVERIFIED, type: "file" }]);
    await assert.rejects(() => drive.restore(undefined, "u1"), /name/i);
    await assert.rejects(() => drive.resolveDeleteTarget(undefined, "u1"), /name/i);
  });
});

describe("#15 restore needs exactly one listed match", () => {
  it("refuses a path the trash listing does not show", async () => {
    const calls = [];
    const drive = new DriveService(async (args) => { calls.push(args); return []; });
    await assert.rejects(() => drive.restore("/trash/a.txt"), /does not show/);
    assert.equal(calls.some((c) => c[1] === "restore"), false);
  });
});

describe("#9 / M1 mutation results must be confirmed", () => {
  const ok = { uid: "A", ok: true };
  for (const [label, reply] of [["null", null], ["[]", []], ["one of two", [ok]], ["empty objects", [{}, {}]], ["an object", { ok: false }]]) {
    it(`bulk trash rejects ${label}`, async () => {
      await assert.rejects(() => new DriveService(async () => reply).bulkTrash(["/my-files/a", "/my-files/b"]), /did not confirm|Trash failed/);
    });
  }

  it("single trash, copy and move reject missing output", async () => {
    const d = new DriveService(async () => null);
    for (const fn of [() => d.trash("/my-files/a"), () => d.copy("/my-files/a", "/my-files/b"), () => d.move("/my-files/a", "/my-files/b/a")]) {
      await assert.rejects(fn, /did not confirm/);
    }
  });

  it("a rename that reports failure is an error", async () => {
    await assert.rejects(() => new DriveService(async () => ({ ok: false })).rename("/my-files/a", "b"), /Rename failed/);
  });

  it("a snapshot without a confirmed copy is refused", async () => {
    const drive = new DriveService(async (args) => (args[1] === "info" ? { uid: "u", type: "file" } : null));
    await assert.rejects(() => snapshotBeforeOverwrite(drive, "/my-files/a.txt", () => true), /did not confirm/);
  });

  it("truncated JSON is a parse error, not its last inner object", async () => {
    const before = { mode: process.env.FAKE_MODE, out: process.env.FAKE_STDOUT };
    process.env.FAKE_MODE = "json";
    try {
      for (const cut of ['[\n{"uid":"A","ok":false},\n{"uid":"B","ok":true}', '[{"uid":"A","ok":false},\n{"uid":"B","ok":true}', '[\n  {\n    "uid": "A",\n    "ok": false\n  },\n  {\n    "uid": "B",\n    "ok": true\n  }']) {
        process.env.FAKE_STDOUT = cut;
        await assert.rejects(() => runDrive(["filesystem", "delete", "/trash/a"]), { name: "DriveParseError" }, cut);
      }
      process.env.FAKE_STDOUT = '[info] starting\n[{"uid":"A","ok":true}]';
      assert.deepEqual(await runDrive(["filesystem", "delete", "/trash/a"]), [{ uid: "A", ok: true }]);
    } finally {
      for (const [k, v] of [["FAKE_MODE", before.mode], ["FAKE_STDOUT", before.out]]) if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  });
});

describe("M2 transfer summaries", () => {
  it("file uploads and downloads reject a missing or invalid summary", async () => {
    for (const reply of [null, [], {}, { transferredItems: 1 }]) {
      const d = new DriveService(async () => reply);
      for (const fn of [() => d.upload("/a", "/b"), () => d.download("/a", "/b")]) {
        await assert.rejects(fn, /outcome is unknown/, JSON.stringify(reply));
      }
    }
  });
});

const tree = () => ({
  A: { parent: "root", name: "A", type: "folder" },
  B: { parent: "root", name: "B", type: "folder" },
  x: { parent: "A", name: "x" },
});

describe("#10 two-stage move checks identity", () => {
  it("does not rename another item that took the intermediate path", async () => {
    const m = memDrive(tree(), {
      after: (args, nodes) => {
        if (args[1] !== "move") return;
        nodes.x.name = "gone";
        nodes.intruder = { parent: "B", name: "x" };
      },
    });
    await assert.rejects(() => m.drive.move("/my-files/A/x", "/my-files/B/y"), /different item|no longer/);
    assert.equal(m.nodes.intruder.name, "x");
    assert.equal(m.calls.some((c) => c[1] === "rename"), false);
  });

  it("fails when the final item cannot be verified by uid", async () => {
    const m = memDrive(tree(), {
      after: (args, nodes) => {
        if (args[1] !== "rename") return;
        nodes.x.name = "elsewhere";
        nodes.other = { parent: "B", name: "y" };
      },
    });
    await assert.rejects(() => m.drive.move("/my-files/A/x", "/my-files/B/y"), /could not be verified/);
  });
});

const journalIn = (dir) => createUndoJournal({ dir: join(dir, "undo"), account: "acct" });
const SPEC = { tool: "drive_move", kind: "move", paths: ["/my-files/A/x"], to: () => "/my-files/B/y" };

describe("#11 / #12 journal keeps what it cannot rule out", () => {
  it("#11: an unavailable listing keeps the pending record", async () => {
    await sandbox(async (dir) => {
      let broken = false;
      const m = memDrive(tree(), { before: (args) => (broken && args[1] === "list" ? Promise.reject(new Error("aborted")) : undefined) });
      const journal = journalIn(dir);
      const batch = await beginBatch(m.drive, { journal }, SPEC);
      broken = true;
      assert.equal(await batch.settleAfterError(), undefined);
      assert.equal(journal.list().length, 1);
      assert.equal(journal.list()[0].status, "pending");
    });
  });

  it("#12: a move that stopped at the intermediate path stays recorded and can be undone", async () => {
    await sandbox(async (dir) => {
      const m = memDrive(tree(), { before: (args) => (args[1] === "rename" ? Promise.reject(new Error("rename boom")) : undefined) });
      const journal = journalIn(dir);
      const batch = await beginBatch(m.drive, { journal }, SPEC);
      await assert.rejects(() => m.drive.move("/my-files/A/x", "/my-files/B/y"), /now at \/my-files\/B\/x/);
      assert.deepEqual(await batch.settleAfterError(), ["x"]);
      const [{ id }] = journal.list();
      const plan = await planUndo(m.drive, journal, { action: "plan", id });
      assert.deepEqual(plan.moveBack, ["/my-files/B/x -> /my-files/A/x"]);
      const done = await applyUndo(m.drive, journal, { id, expectedFingerprint: plan.fingerprint });
      assert.equal(done.undone, 1);
      assert.equal(m.nodes.x.parent, "A");
    });
  });
});

describe("#4 undo restores only into the recorded folder", () => {
  it("refuses an item that was trashed again from another folder", async () => {
    await sandbox(async (dir) => {
      const m = memDrive({ ...tree(), x: { parent: "B", name: "x", trashed: true } });
      const journal = journalIn(dir);
      const { id } = journal.begin({ tool: "drive_trash", kind: "trash", items: [{ uid: "x", parentUid: "A", from: "/my-files/A/x", name: "x", restorable: true }] });
      const plan = await planUndo(m.drive, journal, { action: "plan", id });
      assert.equal(plan.restorableCount, 0);
      assert.match(plan.items[0].reason, /another folder|not the same folder/);
    });
  });

  it("without a recorded parent uid, the trashed item's parent must still be the folder at the old path", async () => {
    await sandbox(async (dir) => {
      const m = memDrive({ ...tree(), x: { parent: "B", name: "x", trashed: true } });
      const journal = journalIn(dir);
      const { id } = journal.begin({ tool: "drive_trash", kind: "trash", items: [{ uid: "x", from: "/my-files/A/x", name: "x", restorable: true }] });
      assert.equal((await planUndo(m.drive, journal, { action: "plan", id })).restorableCount, 0);
    });
  });
});

describe("#17 verification errors do not hide completed work", () => {
  it("reports the unverifiable items as unknown and updates the journal", async () => {
    await sandbox(async (dir) => {
      let applied = false;
      const m = memDrive({ ...tree(), x: { parent: "B", name: "x" } }, {
        before: (args) => (applied && args[1] === "list" && args[2] === "/my-files/A" ? Promise.reject(new Error("read timed out")) : undefined),
        after: (args) => { if (args[1] === "move") applied = true; },
      });
      const journal = journalIn(dir);
      const { id } = journal.begin({ tool: "drive_move", kind: "move", items: [{ uid: "x", from: "/my-files/A/x", to: "/my-files/B/x", name: "x", restorable: true }] });
      const plan = await planUndo(m.drive, journal, { action: "plan", id });
      const done = await applyUndo(m.drive, journal, { id, expectedFingerprint: plan.fingerprint });
      assert.equal(done.undone, 0);
      assert.deepEqual(done.failed, []);
      assert.equal(done.unknown.length, 1);
      assert.match(done.unknown[0].reason, /read timed out/);
      assert.equal(done.status, "partial");
      assert.equal(journal.get(id).status, "partial");
    });
  });
});

describe("#14 journal housekeeping", () => {
  it("leaves files it did not create in tmp/", async () => {
    await sandbox(async (dir) => {
      const undo = join(dir, "undo");
      mkdirSync(join(undo, "tmp"), { recursive: true });
      const foreign = join(undo, "tmp", "notes.txt");
      const own = join(undo, "tmp", "ABCD-2345.stage-0123456789ab");
      for (const p of [foreign, own]) { writeFileSync(p, "x"); utimesSync(p, new Date(0), new Date(0)); }
      createUndoJournal({ dir: undo, account: "acct" }).purge();
      assert.equal(existsSync(foreign), true);
      assert.equal(existsSync(own), false);
    });
  });
});

describe("#16 empty drive root", () => {
  it("identifies the account from the root's own uid", async () => {
    resetWalkCacheForTests();
    const drive = new DriveService(async (args) => (args[1] === "list" ? [] : { uid: "rootUid", type: "folder" }));
    assert.equal(await currentAccountKey(drive), "rootUid");
    resetWalkCacheForTests();
  });
});

const CLEAN_NODES = [folder("d1", "root", "docs"), folder("d3", "root", "empty"), file("f1", "d1", "keep.txt")];
const opts = (nodes, env = {}) => ({ fakeMode: "drive", setup: driveSetup(nodes, env), replies: () => ACCEPT });

describe("M6 no undo promise without an undo record", () => {
  it("counts everything as not undoable and says to restore by hand", async () => {
    await withServer(opts(CLEAN_NODES, { PROTON_DRIVE_UNDO: "0" }), async (ctx) => {
      const r = JSON.parse(text(await ctx.call("drive_cleanup", { path: "/my-files", fixes: ["empty-folders"], confirmed: true })));
      assert.equal(r.applied, true);
      assert.equal(r.notUndoable, 1);
      assert.doesNotMatch(r.note, /drive_undo restores/);
      assert.match(r.note, /drive_undo cannot/);
      assert.deepEqual(trashedUids(ctx), ["d3"]);
    });
  });
});

describe("M11 undo of a batch that is already in place", () => {
  it("apply reconciles the journal without changing Drive or asking", async () => {
    let id;
    const setup = (sb) => {
      const env = driveSetup(CLEAN_NODES)(sb);
      id = seedJournal(sb, { tool: "drive_trash", items: [{ uid: "f1", parentUid: "d1", from: "/my-files/docs/keep.txt", name: "keep.txt", restorable: true }] });
      return env;
    };
    await withServer({ fakeMode: "drive", setup, replies: () => ACCEPT }, async (ctx) => {
      const r = await ctx.call("drive_undo", { action: "apply", id });
      assert.notEqual(r.isError, true, text(r));
      assert.equal(JSON.parse(text(r)).alreadyInPlace, 1);
      assert.equal(readJournal(ctx, id).status, "undone");
      assert.equal(ctx.asked, 0);
      assert.deepEqual(ctx.changes(), []);
    });
  });
});
