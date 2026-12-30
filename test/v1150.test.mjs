// 1.15.0: drive_mkdir parents, remote paths reported by upload, password flag on set_url.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync, chmodSync, mkdirSync, mkdtempSync, rmSync, readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { join, delimiter } from "node:path";
import { withServer, ACCEPT, DECLINE, text } from "./helpers/approval-harness.mjs";
import { FAKE_CLI, fakeEnv, makeSandbox } from "./helpers/mcp-client.mjs";
import { driveSetup, file, folder, patchState, readNodes } from "./helpers/drive-state.mjs";
import { DriveService } from "../dist/services/drive.js";
import { DriveCliError } from "../dist/utils/errors.js";

process.env.PROTON_DRIVE_DIALOG = "0";

// The drive-mode fake plus create-folder, which adds a node to the state.
const MKDIR_CLI = `#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
const argv = process.argv.slice(2);
const [group, sub, parent, name] = argv.filter((a) => a !== "--json");
if (group === "filesystem" && sub === "create-folder") {
  appendFileSync(process.env.MKDIR_LOG, parent + " " + name + "\\n");
  appendFileSync(process.env.FAKE_ARGV_LOG ?? process.env.MKDIR_LOG + ".argv", JSON.stringify(argv) + "\\n");
  const state = JSON.parse(readFileSync(process.env.FAKE_STATE, "utf8"));
  let uid = "root";
  for (const seg of parent.split("/").slice(2)) uid = Object.values(state.nodes).find((n) => n.parentUid === uid && n.name === seg && !n.trashTime).uid;
  state.nodes["new-" + name] = { uid: "new-" + name, parentUid: uid, name, type: "folder" };
  writeFileSync(process.env.FAKE_STATE, JSON.stringify(state));
  process.stdout.write(JSON.stringify({ uid: "new-" + name }) + "\\n");
  process.exit(0);
}
const r = spawnSync(process.execPath, [process.env.REAL_FAKE, ...argv], { encoding: "utf8" });
process.stdout.write(r.stdout);
process.stderr.write(r.stderr);
process.exit(r.status ?? 1);
`;

const NODES = () => [folder("d1", "root", "a"), file("f1", "d1", "note.txt")];

function mkdirSetup(extra = {}) {
  return (sb) => {
    const env = driveSetup(NODES(), extra)(sb);
    const bin = join(sb.dir, "mkdir-cli.mjs");
    writeFileSync(bin, MKDIR_CLI);
    chmodSync(bin, 0o755);
    return { ...env, PROTON_DRIVE_BIN: bin, REAL_FAKE: FAKE_CLI, MKDIR_LOG: join(sb.dir, "mkdir.log") };
  };
}

const run = (opts, fn) => withServer({ fakeMode: "drive", setup: mkdirSetup(), approval: "strict", replies: () => ACCEPT, ...opts }, fn);
const made = (ctx) => Object.values(readNodes(ctx)).filter((n) => n.uid.startsWith("new-")).map((n) => n.name);

describe("drive_mkdir parents", () => {
  it("creates every missing level after one approval that lists them all", async () => {
    await run({}, async (ctx) => {
      const r = await ctx.call("drive_mkdir", { path: "/my-files/a/b/c", parents: true });
      assert.ok(!r.isError, text(r));
      assert.deepEqual(JSON.parse(text(r)).created, ["/my-files/a/b", "/my-files/a/b/c"]);
      assert.deepEqual(made(ctx), ["b", "c"]);
      assert.equal(ctx.asked, 1);
      assert.match(ctx.messages[0], /\/my-files\/a\/b(?!\/)/);
      assert.match(ctx.messages[0], /\/my-files\/a\/b\/c/);
    });
  });

  it("creates nothing when declined", async () => {
    await run({ replies: () => DECLINE }, async (ctx) => {
      const r = await ctx.call("drive_mkdir", { path: "/my-files/a/b/c", parents: true });
      assert.ok(r.isError);
      assert.deepEqual(made(ctx), []);
    });
  });

  it("treats an existing folder as fine and asks nobody", async () => {
    await run({}, async (ctx) => {
      const r = await ctx.call("drive_mkdir", { path: "/my-files/a", parents: true });
      assert.ok(!r.isError, text(r));
      assert.deepEqual(JSON.parse(text(r)).created, []);
      assert.equal(ctx.asked, 0);
    });
  });

  it("refuses when a level is a file", async () => {
    await run({}, async (ctx) => {
      const r = await ctx.call("drive_mkdir", { path: "/my-files/a/note.txt/x", parents: true });
      assert.ok(r.isError);
      assert.match(text(r), /is a file/);
      assert.deepEqual(made(ctx), []);
    });
  });

  it("creates nothing if more would be needed than was approved", async () => {
    let ctxRef;
    await run({ replies: () => { patchState(ctxRef, (n) => { n.d1.trashTime = "2026-12-30T10:00:00Z"; }); return ACCEPT; } }, async (ctx) => {
      ctxRef = ctx;
      const r = await ctx.call("drive_mkdir", { path: "/my-files/a/b", parents: true });
      assert.ok(r.isError);
      assert.match(text(r), /Nothing was created/);
      assert.deepEqual(made(ctx), []);
    });
  });

  it("refuses a missing level outside the allowed roots", async () => {
    await run({ env: { PROTON_DRIVE_REMOTE_ROOTS: ["/my-files/x/y"].join(delimiter) } }, async (ctx) => {
      const r = await ctx.call("drive_mkdir", { path: "/my-files/x/y/z", parents: true });
      assert.ok(r.isError);
      assert.match(text(r), /outside PROTON_DRIVE_REMOTE_ROOTS/);
      assert.equal(ctx.asked, 0);
      assert.deepEqual(made(ctx), []);
    });
  });

  it("a partial failure keeps the error class and names the folders already made", async () => {
    let n = 0;
    const boom = new DriveCliError("boom", "stderr-text");
    const drive = new DriveService(async () => { if (++n === 2) throw boom; return {}; });
    await assert.rejects(drive.createFolders(["/my-files/a", "/my-files/a/b"]), (e) => {
      assert.ok(e instanceof DriveCliError);
      assert.equal(e.stderr, "stderr-text");
      assert.match(e.message, /^boom .*Already created: \/my-files\/a\./);
      return true;
    });
  });

  it("without parents behaves as before: one create-folder call, no listing", async () => {
    const calls = [];
    const drive = new DriveService(async (args) => { calls.push(args); return {}; });
    await drive.mkdir("/my-files/a/b");
    assert.deepEqual(calls, [["filesystem", "create-folder", "/my-files/a", "b"]]);
  });
});

describe("upload remote paths", () => {
  const dir = mkdtempSync(join(tmpdir(), "v1150-"));
  const local = join(dir, "f.txt");
  writeFileSync(local, "x");
  const sub = join(dir, "folder");
  mkdirSync(sub);
  process.on("exit", () => rmSync(dir, { recursive: true, force: true }));
  const up = (summary, path, fcs, dcs) =>
    new DriveService(async () => ({ transferredItems: 1, skippedItems: 0, failedItems: 0, ...summary })).upload(path, "/my-files/a", fcs, dcs);

  it("reports the path of a single uploaded file or folder", async () => {
    assert.deepEqual((await up({}, local)).remotePaths, ["/my-files/a/f.txt"]);
    assert.deepEqual((await up({}, local, "replace")).remotePaths, ["/my-files/a/f.txt"]);
    assert.deepEqual((await up({ transferredItems: 3 }, sub, "skip", "merge")).remotePaths, ["/my-files/a/folder"]);
  });

  for (const [why, summary, path, fcs, dcs] of [
    ["file rename", {}, local, "rename"],
    ["folder rename", {}, sub, "skip", "rename"],
    ["file upload with folder rename", {}, local, "skip", "rename"],
    ["folder upload with file rename", {}, sub, "rename", "merge"],
    ["skipped", { transferredItems: 0, skippedItems: 1 }, local],
    ["failed", { failedItems: 1 }, local],
    ["partly skipped folder", { skippedItems: 1 }, sub, "skip", "merge"],
    ["nothing transferred", { transferredItems: 0 }, local],
    ["missing local item", {}, join(dir, "gone")],
  ]) {
    it(`invents no path: ${why}`, async () => {
      const r = await up(summary, path, fcs, dcs);
      assert.deepEqual(r.remotePaths, []);
      assert.ok(r.remotePathsNote);
    });
  }
});

describe("set_url passwordProtected", () => {
  const drive = (answer) => new DriveService(async (args) => (args[1] === "status" ? {} : answer));
  it("says whether the new link has a password, never the password", async () => {
    const withPw = await drive({ url: "u" }).shareSetUrl("/my-files/a", "viewer", "s3cret-pw");
    assert.equal(withPw.passwordProtected, true);
    assert.doesNotMatch(JSON.stringify(withPw), /s3cret/);
    assert.equal((await drive({ url: "u" }).shareSetUrl("/my-files/a", "viewer")).passwordProtected, false);
  });
  it("says nothing when the answer has no URL", async () => {
    assert.equal((await drive({}).shareSetUrl("/my-files/a", "viewer", "pw")).passwordProtected, undefined);
  });
  it("says nothing when the outcome is unverified", async () => {
    assert.equal((await drive(null).shareSetUrl("/my-files/a", "viewer", "pw")).passwordProtected, undefined);
  });
});

describe("CLI mkdir --parents", () => {
  it("creates the missing levels", () => {
    const sb = makeSandbox();
    try {
      // fakeEnv points PROTON_DRIVE_BIN at a fake: a test must never reach an installed proton-drive.
      const env = fakeEnv("drive", sb, mkdirSetup()(sb));
      assert.ok(env.PROTON_DRIVE_BIN.startsWith(sb.dir));
      const out = execFileSync(process.execPath, [fileURLToPath(new URL("../dist/cli.js", import.meta.url)), "mkdir", "/my-files/a/b/c", "--parents"], {
        env, encoding: "utf8",
      });
      assert.match(out, /\/my-files\/a\/b\/c/);
      assert.equal(readFileSync(env.MKDIR_LOG, "utf8"), "/my-files/a b\n/my-files/a/b c\n");
    } finally { sb.cleanup(); }
  });
});
