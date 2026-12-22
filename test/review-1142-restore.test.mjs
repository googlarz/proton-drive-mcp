// drive_restore in human and strict mode: the approval is bound to the listed item (uid), checked again before restoring, and
// whatever cannot be restored is refused before anyone is asked (as drive_delete does).
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { createApprovalStore } from "../dist/utils/approvalStore.js";
import { ACCEPT, withServer, writeTree, text } from "./helpers/approval-harness.mjs";

const trashed = (name, uid) => ({ name, uid, type: "file", trashTime: "2026-12-01T10:00:00Z" });
const ONE = [trashed("a.txt", "u1")];
const tree = (items, extra = {}) => {
  let file;
  return {
    fakeMode: "tree",
    setup: (sb) => ({ FAKE_TREE: (file = writeTree(sb.dir, { "/trash": items })) }),
    replace: (after) => writeFileSync(file, JSON.stringify({ "/trash": after })),
    ...extra,
  };
};
const restores = (ctx) => ctx.changes().filter((a) => a[1] === "restore");

describe("drive_restore refuses before asking", () => {
  for (const [label, items, args, message] of [
    ["a path the trash does not list", ONE, { path: "/trash/gone.txt" }, /does not show/],
    ["a path two items share", [...ONE, trashed("a.txt", "u2")], { path: "/trash/a.txt" }, /share the path/],
    ["a uid that is not in the trash", ONE, { uid: "nope" }, /No item with uid/],
    ["a uid whose name another item has", [...ONE, trashed("a.txt", "u2")], { uid: "u1" }, /share the path/],
    ["an item listed without a uid", [{ name: "a.txt", type: "file" }], { path: "/trash/a.txt" }, /gives no uid/],
    ["a path outside the trash", ONE, { path: "/my-files/a.txt" }, /Restore only accepts/],
  ]) {
    for (const approval of ["human", "strict"]) {
      it(`${label} (${approval})`, () =>
        withServer({ ...tree(items), approval, replies: [ACCEPT] }, async (ctx) => {
          const r = await ctx.call("drive_restore", args);
          assert.equal(r.isError, true, text(r));
          assert.match(text(r), message);
          assert.equal(ctx.asked, 0);
          assert.deepEqual(ctx.changes(), []);
        }));
    }
  }
});

describe("drive_restore is bound to the approved item", () => {
  it("an unchanged item is restored once, and a uid call shows its trash path", () =>
    withServer({ ...tree(ONE), replies: [ACCEPT] }, async (ctx) => {
      const r = await ctx.call("drive_restore", { uid: "u1" });
      assert.ok(!r.isError, text(r));
      assert.match(ctx.messages[0], /^item: \/trash\/a\.txt$/m);
      assert.deepEqual(restores(ctx).map((a) => a.slice(0, 3)), [["filesystem", "restore", "/trash/a.txt"]]);
    }));

  for (const [label, args, after] of [
    ["by path, another item took the name", { path: "/trash/a.txt" }, [trashed("a.txt", "other")]],
    ["by path, a second item took the same name", { path: "/trash/a.txt" }, [...ONE, trashed("a.txt", "u2")]],
    ["by uid, the item was renamed", { uid: "u1" }, [trashed("b.txt", "u1")]],
    ["by path, the item left the trash", { path: "/trash/a.txt" }, []],
  ]) {
    it(`${label} while the question was open: nothing restored`, () => {
      const t = tree(ONE);
      return withServer({ ...t, replies: () => { t.replace(after); return ACCEPT; } }, async (ctx) => {
        const r = await ctx.call("drive_restore", args);
        assert.equal(r.isError, true, text(r));
        assert.equal(ctx.asked, 1);
        assert.deepEqual(ctx.changes(), []);
      });
    });
  }

  it("a terminal approval does not carry over to another item under the same name", () => {
    const t = tree(ONE);
    return withServer({ ...t, caps: {} }, async (ctx) => {
      const code = (r) => text(r).match(/proton-drive-cli approve ([A-Z2-9]{4}-[A-Z2-9]{4})/)?.[1];
      const first = code(await ctx.call("drive_restore", { path: "/trash/a.txt" }));
      assert.ok(first);
      createApprovalStore({ dir: join(ctx.dir, "approvals") }).approve(first);
      t.replace([trashed("a.txt", "other")]);
      const second = await ctx.call("drive_restore", { path: "/trash/a.txt" });
      assert.equal(second.isError, true);
      assert.notEqual(code(second), first);
      assert.deepEqual(ctx.changes(), []);
    });
  });
});
