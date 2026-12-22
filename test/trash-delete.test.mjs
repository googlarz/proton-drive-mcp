// drive_delete: a bare uid is found in /photos-trash too, and whatever would refuse the delete does so before anyone is
// asked, then again after the approval. Fake CLI only.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { createApprovalStore } from "../dist/utils/approvalStore.js";
import { DriveService } from "../dist/services/drive.js";
import { ACCEPT, withServer, writeTree, text } from "./helpers/approval-harness.mjs";

const item = (name, uid) => ({ name, uid, type: "file", trashTime: "2026-11-01T10:00:00Z" });

describe("DriveService.delete by uid in /photos-trash", () => {
  function service(folders) {
    const calls = [];
    const drive = new DriveService(async (args) => { calls.push(args); return args[1] === "list" ? folders[args[2]] : [{ uid: "x", ok: true }]; });
    return { drive, calls, mutations: () => calls.filter((c) => c[1] !== "list") };
  }
  const FOLDERS = { "/trash": [item("a.txt", "t1")], "/photos-trash": [item("p.jpg", "p1"), item("d.jpg", "d1"), item("d.jpg", "d2")] };

  it("deletes the one photo with that uid", async () => {
    const s = service(FOLDERS);
    await s.drive.delete(undefined, "p1");
    assert.deepEqual(s.mutations(), [["filesystem", "delete", "/photos-trash/p.jpg"]]);
  });

  it("a uid found in /trash does not need /photos-trash", async () => {
    const s = service(FOLDERS);
    await s.drive.delete(undefined, "t1");
    assert.deepEqual(s.calls.map((c) => c[2]), ["/trash", "/trash/a.txt"]);
  });

  it("a photo with a control character in its name is not sent to empty-trash, which keeps photos", async () => {
    const s = service({ "/trash": [], "/photos-trash": [item("t\tab", "c1")] });
    await assert.rejects(s.drive.delete(undefined, "c1"), (e) => /control character/.test(e.message) && !/empty/.test(e.message));
    assert.deepEqual(s.mutations(), []);
  });

  it("refuses a photo whose name is shared, and an unknown uid", async () => {
    const s = service(FOLDERS);
    await assert.rejects(s.drive.delete(undefined, "d2"), /2 trashed items share the path \/photos-trash\/d\.jpg/);
    await assert.rejects(s.drive.delete(undefined, "nope"), /No item with uid nope/);
    assert.deepEqual(s.mutations(), []);
  });
});

const tree = (folders) => ({ fakeMode: "tree", setup: (sb) => ({ FAKE_TREE: writeTree(sb.dir, folders) }) });

describe("drive_delete checks the target before asking", () => {
  const FOLDERS = { "/trash": [item("a.txt", "t1"), item("x", "x1"), item("x", "x2"), item("t\tab", "c1")], "/photos-trash": [] };
  for (const [label, args, why] of [
    ["a path that is not listed", { path: "/trash/gone.txt" }, /does not show/],
    ["an unknown uid", { uid: "nope" }, /No item with uid/],
    ["a duplicate name", { path: "/trash/x" }, /share the path/],
    ["a uid whose name has a control character", { uid: "c1" }, /control character/],
  ]) {
    for (const [mode, options, extra] of [
      ["human", {}, {}],
      ["model, not confirmed", { approval: "model" }, {}],
      ["model, confirmed", { approval: "model" }, { confirmed: true }],
    ]) {
      it(`${mode}: ${label} is refused without a question`, () =>
        withServer({ ...tree(FOLDERS), ...options, replies: [ACCEPT] }, async (ctx) => {
          const r = await ctx.call("drive_delete", { ...args, ...extra });
          assert.equal(r.isError, true);
          assert.match(text(r), why);
          assert.equal(ctx.asked, 0);
          assert.deepEqual(ctx.changes(), []);
        }));
    }
  }

  it("a photo addressed by uid: the question names it, accept deletes it", () =>
    withServer({ ...tree({ "/trash": [], "/photos-trash": [item("p.jpg", "p1")] }), replies: [ACCEPT] }, async (ctx) => {
      const r = await ctx.call("drive_delete", { uid: "p1" });
      assert.ok(!r.isError, text(r));
      assert.match(ctx.messages[0], /\/photos-trash\/p\.jpg/);
      assert.doesNotMatch(ctx.messages[0], /Digest/);
      assert.deepEqual(ctx.changes().map((c) => c.slice(0, 3)), [["filesystem", "delete", "/photos-trash/p.jpg"]]);
    }));
});

describe("drive_delete checks the target again after the approval", () => {
  for (const [label, args, after, why] of [
    ["another item took the path", { path: "/trash/a.txt" }, [item("a.txt", "other")], /item changed/],
    ["the uid was renamed", { uid: "t1" }, [item("b.txt", "t1")], /item changed/],
    ["a second item got the same name", { path: "/trash/a.txt" }, [item("a.txt", "t1"), item("a.txt", "t2")], /share the path/],
    ["the item is gone", { path: "/trash/a.txt" }, [], /does not show/],
  ]) {
    it(`${label}: nothing is deleted`, () => {
      let file;
      return withServer({
        fakeMode: "tree", setup: (sb) => ({ FAKE_TREE: (file = writeTree(sb.dir, { "/trash": [item("a.txt", "t1")] })) }),
        replies: () => { writeFileSync(file, JSON.stringify({ "/trash": after, "/photos-trash": [] })); return ACCEPT; },
      }, async (ctx) => {
        const r = await ctx.call("drive_delete", args);
        assert.equal(r.isError, true);
        assert.match(text(r), why);
        assert.equal(ctx.asked, 1);
        assert.deepEqual(ctx.changes(), []);
      });
    });
  }
});

describe("drive_delete on the terminal route: the approval is for one item, not for a name", () => {
  // No elicitation and no native dialog: the first call hands out a code, a later call consumes the approval.
  function terminal(args, after, check) {
    let file;
    return withServer({ caps: {}, fakeMode: "tree", setup: (sb) => ({ FAKE_TREE: (file = writeTree(sb.dir, { "/trash": [item("a.txt", "t1")] })) }) }, async (ctx) => {
      const first = await ctx.call("drive_delete", args);
      const code = text(first).match(/\b[A-Z0-9]{4}-[A-Z0-9]{4}\b/)?.[0];
      assert.ok(code, text(first));
      createApprovalStore({ dir: join(ctx.dir, "approvals") }).approve(code);
      if (after) writeFileSync(file, JSON.stringify({ "/trash": after, "/photos-trash": [] }));
      await check(await ctx.call("drive_delete", args), ctx, code);
    });
  }

  it("unchanged: the approved delete runs", () =>
    terminal({ path: "/trash/a.txt" }, null, (r, ctx) => {
      assert.ok(!r.isError, text(r));
      assert.equal(ctx.changes().length, 1);
    }));

  for (const [label, args, after] of [
    ["another item took the name", { path: "/trash/a.txt" }, [item("a.txt", "other")]],
    ["the uid was renamed", { uid: "t1" }, [item("b.txt", "t1")]],
  ]) {
    it(`${label} after the approval: nothing is deleted, a new code is asked for`, () =>
      terminal(args, after, (r, ctx, code) => {
        assert.equal(r.isError, true);
        assert.match(text(r), /needs the user's approval/);
        assert.ok(!text(r).includes(code));
        assert.deepEqual(ctx.changes(), []);
      }));
  }
});

describe("drive_delete needs a uid in the listing", () => {
  const NO_UID = { name: "a.txt", type: "file" };

  it("a listing without one is refused before any delete", async () => {
    const calls = [];
    const drive = new DriveService(async (args) => { calls.push(args); return args[1] === "list" ? [NO_UID] : []; });
    await assert.rejects(drive.delete("/trash/a.txt"), /no uid.*Nothing was deleted/);
    assert.deepEqual(calls.filter((c) => c[1] !== "list"), []);
  });

  it("and before anyone is asked", () =>
    withServer({ ...tree({ "/trash": [NO_UID] }), replies: [ACCEPT] }, async (ctx) => {
      assert.match(text(await ctx.call("drive_delete", { path: "/trash/a.txt" })), /no uid/);
      assert.equal(ctx.asked, 0);
      assert.deepEqual(ctx.changes(), []);
    }));
});
