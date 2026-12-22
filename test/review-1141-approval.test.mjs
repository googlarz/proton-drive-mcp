// Regressions for the 1.14.1 review: approval text, drive_restore, the trash lock, link re-check, identity binding, fallback expiry.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync, readFileSync, existsSync, chmodSync } from "node:fs";
import { join } from "node:path";
import { withServer, ACCEPT, DECLINE, text } from "./helpers/approval-harness.mjs";
import { FAKE_CLI, waitFor, sleep } from "./helpers/mcp-client.mjs";
import { driveSetup, file, folder, patchState, trashedUids } from "./helpers/drive-state.mjs";
import { ApprovalGate, approvalSummary, requiresApproval } from "../dist/utils/approval.js";
import { planCleanup, planFingerprint } from "../dist/services/cleanup.js";

const calls = (ctx, group, sub) => ctx.changes().filter((a) => a[0] === group && a[1] === sub);
const codeIn = (r) => /approve ([A-Z2-9]{4}-[A-Z2-9]{4})/.exec(text(r))?.[1];

describe("approval text shows values in full when every item must be seen", () => {
  // Same first 150 and last 100 characters: the old 120+60 cut rendered both identically.
  const long = (mid) => `/my-files/${"a".repeat(150)}${mid}${"z".repeat(100)}`;

  it("a single path", () => {
    const op = (p) => ({ tool: "drive_share_set_url", effect: "outward", fields: { path: p, role: "viewer" } });
    assert.notEqual(approvalSummary(op(long("ONE"))), approvalSummary(op(long("TWO"))));
    assert.ok(approvalSummary(op(long("ONE"))).includes(long("ONE")));
  });

  it("a restore, where the path is all that says which item comes back", () => {
    const name = (mid) => `/trash/${"a".repeat(150)}${mid}${"z".repeat(80)}`;
    const op = (p) => ({ tool: "drive_restore", effect: "reversible", fields: { path: p } });
    assert.ok(approvalSummary(op(name("ONE"))).includes(name("ONE")));
  });

  it("list lines", () => {
    const op = { tool: "drive_bulk_trash", effect: "reversible", fields: { paths: [long("ONE"), long("TWO")] } };
    assert.ok(approvalSummary(op).includes(long("ONE")));
    assert.ok(approvalSummary(op).includes(long("TWO")));
  });
});

describe("drive_restore needs a human", () => {
  it("is gated in human and strict mode, by path or uid; model mode is unchanged", () => {
    for (const args of [{ path: "/trash/x" }, { uid: "u1" }]) {
      assert.equal(requiresApproval("drive_restore", args, "human"), true);
      assert.equal(requiresApproval("drive_restore", args, "strict", { mutatingTools: new Set(["drive_restore"]) }), true);
      assert.equal(requiresApproval("drive_restore", args, "model"), false);
    }
  });

  it("a declined restore changes nothing", async () => {
    const setup = driveSetup([file("t1", "root", "a.txt", { trashTime: "2026-11-19T10:00:00Z" })]);
    await withServer({ setup, fakeMode: "drive", replies: [DECLINE] }, async (ctx) => {
      const r = await ctx.call("drive_restore", { path: "/trash/a.txt" });
      assert.equal(r.isError, true);
      assert.equal(ctx.asked, 1);
      assert.deepEqual(calls(ctx, "filesystem", "restore"), []);
    });
  });
});

// Wraps the fake CLI: logs start/end of every call and holds back the answer of one chosen call, after it has been computed.
const SLOW_CLI = `#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
const argv = process.argv.slice(2);
const key = argv.filter((a) => a !== "--json").join(" ");
const log = process.env.SLOW_LOG;
appendFileSync(log, "start " + key + "\\n");
const r = spawnSync(process.execPath, [process.env.REAL_FAKE, ...argv], { encoding: "utf8" });
const nth = readFileSync(log, "utf8").split("\\n").filter((l) => l === "start " + key).length;
if (key === "filesystem list /trash" && nth === 2) {
  for (let i = 0; i < 600 && !existsSync(log + ".release"); i++) await new Promise((res) => setTimeout(res, 100));
}
appendFileSync(log, "end " + key + "\\n");
process.stdout.write(r.stdout);
process.stderr.write(r.stderr);
process.exit(r.status ?? 1);
`;

describe("trash lock: nothing changes the trash between empty-trash's final list and the delete", () => {
  const nodes = [
    file("t1", "root", "old.txt", { trashTime: "2026-11-19T10:00:00Z" }),
    file("t2", "root", "back.txt", { trashTime: "2026-11-19T10:00:00Z" }),
    file("m1", "root", "one.txt"), file("m2", "root", "two.txt"),
  ];
  for (const [label, tool, args, sub] of [
    ["drive_trash", "drive_trash", { path: "/my-files/one.txt" }, "trash"],
    ["drive_bulk_trash", "drive_bulk_trash", { paths: ["/my-files/two.txt"], confirmed: true }, "trash"],
    ["drive_restore", "drive_restore", { path: "/trash/back.txt" }, "restore"],
    ["drive_delete", "drive_delete", { path: "/trash/back.txt" }, "delete"],
  ]) {
    it(label, async () => {
      let log;
      const setup = (sb) => {
        const env = driveSetup(nodes)(sb);
        const bin = join(sb.dir, "slow-cli.mjs");
        writeFileSync(bin, SLOW_CLI);
        chmodSync(bin, 0o755);
        log = join(sb.dir, "slow.log");
        return { ...env, PROTON_DRIVE_BIN: bin, REAL_FAKE: FAKE_CLI, SLOW_LOG: log };
      };
      await withServer({ setup, fakeMode: "drive", replies: () => ACCEPT }, async (ctx) => {
        const lines = () => (existsSync(log) ? readFileSync(log, "utf8").split("\n") : []);
        const emptying = ctx.call("drive_empty_trash");
        assert.ok(await waitFor(() => lines().filter((l) => l === "start filesystem list /trash").length >= 2, 20_000));
        const other = ctx.call(tool, args);
        // Released once nothing has happened for a while: the other call is then either done or waiting for the lock.
        let seen = -1;
        while (lines().length !== seen) { seen = lines().length; await sleep(4000); }
        writeFileSync(`${log}.release`, "");
        const [a] = await Promise.all([emptying, other]);
        assert.notEqual(a.isError, true, text(a));
        const all = lines();
        const emptied = all.indexOf("end filesystem empty-trash");
        const changed = all.findIndex((l) => l.startsWith(`start filesystem ${sub} `));
        assert.ok(emptied >= 0 && changed >= 0, all.join("\n"));
        assert.ok(changed > emptied, `${sub} ran before empty-trash finished:\n${all.join("\n")}`);
      });
    });
  }
});

describe("public link: state is re-checked right before set-url", () => {
  const link = { urlAccess: { url: "https://drive.proton.me/urls/x", role: "viewer" } };
  const run = async (initial, change) => {
    const setup = driveSetup([file("f1", "root", "doc.txt", { sharing: initial })]);
    let ctxRef;
    const replies = () => { patchState(ctxRef, change); return ACCEPT; };
    await withServer({ setup, fakeMode: "drive", replies }, async (ctx) => {
      ctxRef = ctx;
      const r = await ctx.call("drive_share_set_url", { path: "/my-files/doc.txt", role: "editor" });
      assert.equal(ctx.asked, 1);
      assert.equal(r.isError, true, text(r));
      assert.match(text(r), /Nothing was changed/);
      assert.deepEqual(calls(ctx, "sharing", "set-url"), []);
    });
  };

  it("a password added while the question was open", () => run(link, (n) => { n.f1.sharing = { urlAccess: { ...link.urlAccess, customPassword: "x" } }; }));
  it("a protected link that appeared where there was none", () => run({}, (n) => { n.f1.sharing = { urlAccess: { ...link.urlAccess, expirationTime: "2027-01-01T00:00:00Z" } }; }));
  it("a state that can no longer be read", () => run(link, (n) => { delete n.f1; }));
});

const replace = (oldUid, newUid) => (n) => { n[newUid] = { ...n[oldUid], uid: newUid }; delete n[oldUid]; };

describe("bulk approval is bound to uids, not only paths", () => {
  const nodes = [folder("a", "root", "a"), folder("d", "root", "dst"), file("r1", "a", "report.pdf")];
  const cases = [
    ["bulk_trash, source replaced", "drive_bulk_trash", { paths: ["/my-files/a/report.pdf"] }, replace("r1", "r2"), "trash"],
    ["bulk_move, source replaced", "drive_bulk_move", { sources: ["/my-files/a/report.pdf"], destinationFolder: "/my-files/dst" }, replace("r1", "r2"), "move"],
    ["bulk_move, destination replaced", "drive_bulk_move", { sources: ["/my-files/a/report.pdf"], destinationFolder: "/my-files/dst" }, replace("d", "d2"), "move"],
  ];
  for (const [label, tool, args, change, sub] of cases) {
    it(`${label} while the question is open`, async () => {
      let ctxRef;
      const replies = () => { patchState(ctxRef, change); return ACCEPT; };
      await withServer({ setup: driveSetup(nodes), fakeMode: "drive", replies }, async (ctx) => {
        ctxRef = ctx;
        const r = await ctx.call(tool, { ...args, confirmed: true });
        assert.equal(r.isError, true, text(r));
        assert.match(text(r), /changed after the user approved/);
        assert.deepEqual(calls(ctx, "filesystem", sub), []);
      });
    });

    it(`${label} between terminal approval requests gives another operation`, async () => {
      await withServer({ setup: driveSetup(nodes), fakeMode: "drive", caps: {} }, async (ctx) => {
        const first = codeIn(await ctx.call(tool, { ...args, confirmed: true }));
        assert.ok(first);
        assert.equal(codeIn(await ctx.call(tool, { ...args, confirmed: true })), first);
        patchState(ctx, change);
        const after = codeIn(await ctx.call(tool, { ...args, confirmed: true }));
        assert.ok(after);
        assert.notEqual(after, first);
      });
    });
  }
});

describe("cleanup approval is bound to the planned items' identity", () => {
  it("a replaced empty folder needs a new terminal approval", async () => {
    const setup = driveSetup([folder("c", "root", "c"), folder("e1", "c", "empty")]);
    await withServer({ setup, fakeMode: "drive", caps: {} }, async (ctx) => {
      const args = { path: "/my-files/c", fixes: ["empty-folders"], confirmed: true };
      const first = codeIn(await ctx.call("drive_cleanup", args));
      assert.ok(first);
      patchState(ctx, replace("e1", "e2"));
      const after = codeIn(await ctx.call("drive_cleanup", args));
      assert.ok(after);
      assert.notEqual(after, first);
      assert.deepEqual(trashedUids(ctx), []);
    });
  });

  it("the fingerprint covers the kept copy's uid and both revisions", () => {
    const node = (uid, path, extra = {}) => ({ uid, path, name: path.split("/").pop(), type: "file", size: 2000, sha1: "s", isShared: false, isSharedByUrl: false, revisionId: `rev-${uid}`, ...extra });
    const print = (keeper, copy) => {
      const plan = planCleanup({ nodes: [keeper, copy], rootPath: "/my-files/c", fixes: ["duplicates"], trashNames: new Map(), complete: true, rootShared: false });
      assert.equal(plan.items.length, 1);
      return planFingerprint(plan);
    };
    const k = node("k", "/my-files/c/a");
    const c = node("x", "/my-files/c/bbbb");
    const base = print(k, c);
    assert.notEqual(print({ ...k, uid: "k2" }, c), base, "keeper uid");
    assert.notEqual(print({ ...k, revisionId: "new" }, c), base, "keeper revision");
    assert.notEqual(print(k, { ...c, revisionId: "new" }), base, "copy revision");
  });
});

describe("expired terminal fallbacks are not retained", () => {
  it("is pruned after the approval window and bounded", async () => {
    let now = 1_000_000;
    const store = { request: () => ({ code: "AAAA-BBBB", expiresAt: now + 600_000, reused: false }), consume: () => null };
    const gate = new ApprovalGate({ mode: "human", native: async () => "error", store, now: () => now });
    const ask = (i) => gate.require({ tool: "drive_trash", effect: "reversible", fields: { path: `/my-files/${i}` } });
    for (let i = 0; i < 500; i++) await ask(i);
    assert.ok(gate.terminalFallback.size <= 100, `size ${gate.terminalFallback.size}`);
    now += 16 * 60_000;
    await ask("later");
    assert.equal(gate.terminalFallback.size, 1);
  });
});
