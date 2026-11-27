// Hardening release: permanent delete stays inside the trash, model-mode empty trash lists first, and the untested-CLI warning
// reaches drive_auth_status. Everything runs against the fake CLI.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";

import { validateTrashPath } from "../dist/utils/validation.js";
import { DriveService } from "../dist/services/drive.js";
import { makeSandbox, fakeEnv, nonVersionCalls, startServer, DIST_CLI } from "./helpers/mcp-client.mjs";
import { withServer, text } from "./helpers/approval-harness.mjs";

const INSIDE = [
  "/trash/a.txt", "/photos-trash/p.jpg", "/trash/folder/file.txt", "/trash/a\\/b", "/trash/..hidden", "/trash/trailing space ",
  "/photos-trash/IMG 1.jpg",
];
const OUTSIDE = [
  "/trash", "/trash/", "/trash//", "/photos-trash", "/photos-trash/", "/trashfoo", "/trashfoo/x", "/trash-old/x", "/photos-trashx/x",
  "//trash/x", "/trash//x", "/trash/x//y", "trash/x", "./trash/x", "photos-trash/x", "/Trash/x", " /trash/x",
  "/my-files/x", "/my-files/trash/x", "/photos/p.jpg", "/albums/Trip", "/", "",
  "/trash/..", "/trash/../my-files/x", "/trash/x/../../my-files/y", "/trash/./x", "/my-files/../trash/x", "/photos-trash/..",
];
const REFUSED = /only accepts an item inside \/trash\/ or \/photos-trash\/|must not contain '\.' or '\.\.'|must be absolute|must not be empty/;

describe("permanent delete: only items inside the trash", () => {
  it("accepts items strictly inside /trash/ or /photos-trash/", () => {
    for (const p of INSIDE) assert.equal(validateTrashPath(p), p, p);
    assert.equal(validateTrashPath("/trash/folder/"), "/trash/folder");
  });

  it("refuses everything else", () => {
    for (const p of OUTSIDE) assert.throws(() => validateTrashPath(p), REFUSED, JSON.stringify(p));
    for (const p of [undefined, null, 1, ["/trash/x"]]) assert.throws(() => validateTrashPath(p), /path/, String(p));
  });

  it("DriveService.delete runs no CLI command for a path outside the trash, even with a uid", async () => {
    const calls = [];
    const drive = new DriveService(async (args) => { calls.push(args); return []; });
    for (const p of OUTSIDE) {
      await assert.rejects(drive.delete(p), REFUSED, JSON.stringify(p));
      await assert.rejects(drive.delete(p, "u1"), REFUSED, JSON.stringify(p));
    }
    assert.deepEqual(calls, []);
  });

  it("a uid whose listed name leads out of the trash is not deleted", async () => {
    for (const name of ["..", "."]) {
      const calls = [];
      const drive = new DriveService(async (args) => { calls.push(args); return [{ name, uid: "u1", type: "folder" }]; });
      await assert.rejects(drive.delete(undefined, "u1"), REFUSED, name);
      assert.deepEqual(calls.filter((a) => a[1] !== "list"), []);
    }
  });

  it("a trash item can still be deleted by path and by uid", async () => {
    const calls = [];
    const drive = new DriveService(async (args) => { calls.push(args); return args[1] === "list" ? [{ name: "a/b", uid: "u1", type: "file" }] : []; });
    await drive.delete(undefined, "u1");
    assert.deepEqual(calls.at(-1), ["filesystem", "delete", "/trash/a\\/b"]);
    await drive.delete("/trash/a\\/b");
    assert.deepEqual(calls.at(-1), ["filesystem", "delete", "/trash/a\\/b"]);
  });

  // Nobody is asked about a path that can never be deleted, in any mode, whatever `confirmed` says.
  for (const approval of ["human", "strict", "model"]) {
    for (const confirmed of [true, false, undefined]) {
      it(`${approval} mode, confirmed=${confirmed}: refused before any question or CLI call`, () =>
        withServer({ approval, replies: () => ({ action: "accept", content: { approve: true } }) }, async (ctx) => {
          for (const path of ["/my-files/a.txt", "/trash", "/trashfoo/a", "/trash//a"]) {
            const r = await ctx.call("drive_delete", { path, ...(confirmed === undefined ? {} : { confirmed }) });
            assert.equal(r.isError, true);
            assert.match(text(r), REFUSED, path);
          }
          assert.equal(ctx.asked, 0);
          assert.deepEqual(nonVersionCalls(ctx.sb.argvLog), []);
          assert.equal(ctx.lastAudit().outcome, "error");
        }));
    }
  }

  it("model mode after a decline: a path outside the trash is still refused without asking again", () =>
    withServer({ approval: "model", replies: [{ action: "decline" }] }, async (ctx) => {
      await ctx.call("drive_delete", { path: "/trash/a.txt", confirmed: false });
      assert.equal(ctx.asked, 1);
      const r = await ctx.call("drive_delete", { path: "/my-files/a.txt", confirmed: true });
      assert.match(text(r), REFUSED);
      assert.equal(ctx.asked, 1);
      assert.equal(ctx.changes().length, 0);
    }));

  const runCli = (args) => {
    const sb = makeSandbox();
    return new Promise((resolve) => {
      execFile(process.execPath, [DIST_CLI, ...args], { env: fakeEnv("json", sb), timeout: 20_000 }, (err, stdout, stderr) => {
        const calls = nonVersionCalls(sb.argvLog);
        sb.cleanup();
        resolve({ code: err ? err.code : 0, stdout, stderr, calls });
      });
    });
  };

  it("terminal CLI: refused with or without --confirm", async () => {
    for (const args of [["delete", "/my-files/a.txt"], ["delete", "/my-files/a.txt", "--confirm"], ["delete", "/trashfoo/a", "--uid", "u1", "--confirm"]]) {
      const r = await runCli(args);
      assert.notEqual(r.code, 0);
      assert.match(r.stderr, REFUSED);
      assert.doesNotMatch(r.stderr, /Pass --confirm/);
      assert.deepEqual(r.calls, []);
    }
  });

  it("terminal CLI: a trash path is still deleted with --confirm", async () => {
    const r = await runCli(["delete", "/trash/old.txt", "--confirm"]);
    assert.equal(r.code, 0, r.stderr);
    assert.deepEqual(r.calls.at(-1).slice(0, 3), ["filesystem", "delete", "/trash/old.txt"]);
  });
});

describe("model mode: drive_empty_trash lists what it deletes", () => {
  const EMPTY = ["drive_empty_trash", { confirmed: true }];
  const THREE = JSON.stringify(["a", "b", "c"].map((n, i) => ({ name: n, uid: `u${i}`, type: "file" })));
  // A client without elicitation: confirmed=true is all that stands for the approval.
  const run = (env, fn) => withServer({ approval: "model", caps: {}, env }, fn);

  it("lists first, returns the count and records it with a digest", async () => {
    const digests = [];
    for (const payload of [THREE, JSON.stringify([{ name: "z", uid: "u9", type: "file" }])]) {
      await run({ FAKE_STDOUT: payload }, async (ctx) => {
        const r = await ctx.call(...EMPTY);
        assert.ok(!r.isError, text(r));
        const count = JSON.parse(payload).length;
        assert.equal(JSON.parse(text(r)).itemCount, count);
        assert.deepEqual(nonVersionCalls(ctx.sb.argvLog).map((a) => a.slice(0, 2)), [["filesystem", "list"], ["filesystem", "empty-trash"]]);
        const { approval } = ctx.lastAudit();
        assert.equal(approval.channel, "model");
        assert.equal(approval.items, count);
        assert.match(approval.op, /^[0-9a-f]{16}$/);
        digests.push(approval.op);
      });
    }
    assert.notEqual(digests[0], digests[1], "the digest depends on the listed items");
  });

  // zero-width characters are shown escaped (6 columns each), so the listing stays small while the full record does not
  const HUGE = JSON.stringify(Array.from({ length: 70 }, (_, i) => ({ name: `${"\u200b".repeat(250)}-${i}`, uid: `u${i}`, type: "file" })));
  it("a trash too large to show a person is still emptied: nobody is shown a list in this mode", () =>
    run({ FAKE_STDOUT: HUGE }, async (ctx) => {
      const r = await ctx.call(...EMPTY);
      assert.ok(!r.isError, text(r));
      assert.equal(JSON.parse(text(r)).itemCount, 70);
      assert.equal(ctx.changes().length, 1);
    }));

  it("an empty trash: says so, nothing is run", () => run({ FAKE_STDOUT: "[]" }, async (ctx) => {
    assert.match(text(await ctx.call(...EMPTY)), /already empty/);
    assert.equal(ctx.changes().length, 0);
  }));

  for (const [label, fakeMode, env] of [["fails", "fail-stderr", {}], ["returns no output", "json", { FAKE_STDOUT: "" }], ["is unreadable", "json", { FAKE_STDOUT: "garbage" }]]) {
    it(`a listing that ${label}: nothing is deleted`, () => withServer({ approval: "model", caps: {}, fakeMode, env }, async (ctx) => {
      const r = await ctx.call(...EMPTY);
      assert.equal(r.isError, true, text(r));
      assert.equal(ctx.changes().length, 0);
      assert.equal(ctx.lastAudit().outcome, "error");
    }));
  }
});

describe("drive_auth_status: untested CLI version warning", () => {
  async function status(env = {}, mode = "json") {
    const sb = makeSandbox();
    const c = await startServer(mode, sb, env);
    try { return await c.call("drive_auth_status", {}, { timeoutMs: 20_000 }); }
    finally { await c.close(); sb.cleanup(); }
  }

  it("a tested version: no warning", async () => {
    const r = await status();
    assert.equal(r.data.authenticated, true);
    assert.equal("cliVersionWarning" in r.data, false);
  });

  it("an untested version: the warning is in the result", async () => {
    const r = await status({ FAKE_CLI_VERSION: "Proton Drive CLI cli-drive@1.4.0+abc\n" });
    assert.equal(r.data.authenticated, true);
    assert.match(r.data.cliVersionWarning, /CLI 1\.4\.x found\. Tested with/);
  });

  it("an unreadable version: the warning says so", async () => {
    const r = await status({ FAKE_CLI_VERSION: "garbage\n" });
    assert.match(r.data.cliVersionWarning, /Could not read the proton-drive CLI version/);
  });

  it("signed out: still reports the warning with the sign-in hint", async () => {
    const r = await status({ FAKE_CLI_VERSION: "garbage\n" }, "auth-fail");
    assert.equal(r.data.authenticated, false);
    assert.match(r.data.signInHint, /auth login/);
    assert.match(r.data.cliVersionWarning, /Could not read/);
  });

  for (const how of ["fail", "hang"]) {
    it(`a version check that ${how}s does not break the status`, async () => {
      const r = await status({ FAKE_VERSION_BROKEN: how });
      assert.equal(r.isError, false, r.text);
      assert.equal(r.data.authenticated, true);
      assert.equal("cliVersionWarning" in r.data, false);
    });
  }
});
