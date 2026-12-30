// 1.14.3 fixes: account key caching, snapshot version, temp sweep, sync-folder deny lists, xattrs, size-skipped files, rename to '-'.
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const { currentAccountKey, cachedAccountKey, resetWalkCacheForTests, resetAccountState } = await import("../dist/services/walk.js");
const { SNAPSHOT_VERSION } = await import("../dist/services/changes.js");
const { driveContentIndex, driveSearchContent } = await import("../dist/services/contentIndex.js");
const { sweepStaleTempDirs } = await import("../dist/utils/tempSweep.js");
const { readSyncFile, writeSyncFile, copySyncFile } = await import("../dist/utils/syncfs.js");
const { assertLocalPathAllowed, isProtectedEntry } = await import("../dist/utils/localguard.js");
const { DriveService } = await import("../dist/services/drive.js");
const { DriveNotAuthenticatedError, DriveCliError, DriveParseError } = await import("../dist/utils/errors.js");

let dir;
const saved = { ...process.env };
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "pd1143-")); resetWalkCacheForTests(); });
afterEach(() => {
  for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
  Object.assign(process.env, saved); // never replace process.env: os.homedir() reads the real one
  rmSync(dir, { recursive: true, force: true });
});

const fakeAccount = () => {
  const d = { calls: 0, uid: "root-a", error: undefined };
  d.listEntries = async () => { d.calls++; if (d.error) throw d.error; return [{ item: { parentUid: d.uid } }]; };
  return d;
};
const later = async (ms, fn) => {
  const real = Date.now;
  Date.now = () => real() + ms;
  try { return await fn(); } finally { Date.now = real; }
};

describe("account key cache", () => {
  it("asks the drive once within the TTL, again after it", async () => {
    const d = fakeAccount();
    assert.equal(await cachedAccountKey(d), "root-a");
    assert.equal(await cachedAccountKey(d), "root-a");
    assert.equal(d.calls, 1);
    d.uid = "root-b";
    assert.equal(await later(3600_000, () => cachedAccountKey(d)), "root-b");
  });

  it("falls back to a recent key on network and timeout errors only", async () => {
    const d = fakeAccount();
    await currentAccountKey(d);
    for (const m of ["Network error, retrying", "CLI process timed out after 30s", "getaddrinfo ENOTFOUND drive-api.proton.me"]) {
      d.error = new DriveCliError(m);
      assert.equal(await later(60_000, () => cachedAccountKey(d)), "root-a", m);
    }
    for (const e of [new DriveCliError("Node not found"), new Error("network unreachable"), new DriveParseError("bad timeout output")]) {
      d.error = e;
      await assert.rejects(later(60_000, () => cachedAccountKey(d)), e.constructor);
    }
    d.error = new DriveCliError("Network error");
    await assert.rejects(later(600_000, () => cachedAccountKey(d)), /Network/, "too old");
    d.error = new DriveNotAuthenticatedError("signed out");
    await assert.rejects(later(60_000, () => cachedAccountKey(d)), DriveNotAuthenticatedError);
    d.error = new DriveCliError("Network error");
    await assert.rejects(cachedAccountKey(d), /Network/);
    d.error = undefined;
    await cachedAccountKey(d);
    resetAccountState(); // logout
    d.error = new DriveCliError("Network error");
    await assert.rejects(cachedAccountKey(d), /Network/);
  });

  it("drive_search_content works offline after the account was seen", async () => {
    Object.assign(process.env, { PROTON_DRIVE_INDEX_DIR: dir, PROTON_DRIVE_CONTENT_INDEX: "1", PROTON_DRIVE_CONTENT_INDEX_KEY: "ab".repeat(32) });
    const d = fakeAccount();
    const nodes = [{ path: "/my-files/Docs/a.txt", uid: "1", type: "file", size: 5, mediaType: "text/plain" }];
    const deps = { walk: async (_d, root) => ({ root, nodes, complete: true, callsMade: 1, skipped: [], fromCache: false, ageMs: 0 }), load: async () => ({ text: "walrus" }) };
    await driveContentIndex(d, { path: "/my-files/Docs" }, deps);
    d.error = new DriveCliError("Network error");
    const r = await later(60_000, () => driveSearchContent(d, { query: "walrus" }, deps));
    assert.equal(r.totalMatches, 1);
  });
});

describe("content index size limit", () => {
  it("indexes a file skipped as too large once maxFileMB is raised", async () => {
    Object.assign(process.env, { PROTON_DRIVE_INDEX_DIR: dir, PROTON_DRIVE_CONTENT_INDEX: "1", PROTON_DRIVE_CONTENT_INDEX_KEY: "ab".repeat(32) });
    const loads = [];
    const nodes = [{ path: "/my-files/Docs/big.txt", uid: "1", type: "file", size: 2 * 1048576, mediaType: "text/plain" }];
    const deps = { accountKey: async () => "a", walk: async (_d, root) => ({ root, nodes, complete: true, callsMade: 1, skipped: [], fromCache: false, ageMs: 0 }), load: async (_d, p) => { loads.push(p); return { text: "walrus" }; } };
    const run = (maxFileMB) => driveContentIndex({}, { path: "/my-files/Docs", maxFileMB }, deps);
    await run(1);
    await run(1);
    assert.equal(loads.length, 0);
    await run(3);
    assert.equal(loads.length, 1);
    assert.equal((await driveSearchContent({}, { query: "walrus" }, deps)).totalMatches, 1);
  });
});

it("snapshot format is versioned past the old uploadedAt meaning", () => assert.equal(SNAPSHOT_VERSION, 2));

describe("temp sweep of unmarked folders", () => {
  it("removes only old unmarked pdmcp-read-* folders", async () => {
    const old = new Date(Date.now() - 2 * 86_400_000);
    const recent = new Date(Date.now() - 2 * 3600_000);
    const make = (name, t) => { const p = join(dir, name); mkdirSync(p); utimesSync(p, t, t); return p; };
    const gone = make("pdmcp-read-aaaaaa", old);
    const young = make("pdmcp-read-bbbbbb", recent);
    const dup = make("pdmcp-dup-cccccc", old);
    const foreign = make("pdmcp-read-dddddd", old);
    writeFileSync(`${foreign}.owner`, "someone else\n");
    await sweepStaleTempDirs(dir);
    assert.deepEqual([gone, young, dup, foreign].map((p) => existsSync(p)), [false, true, true, true]);
  });
});

describe("sync folder deny lists", () => {
  const setup = () => {
    process.env.HOME = dir; // homedir() follows HOME
    delete process.env.PROTON_DRIVE_ALLOW_SENSITIVE_PATHS;
    delete process.env.PROTON_DRIVE_LOCAL_ROOT;
  };
  const denied = ["/my-files/.gitconfig", "/my-files/.zlogin", "/my-files/.zshrc", "/my-files/.aws/config", "/my-files/.ssh/authorized_keys", "/my-files/sub/.ssh/known_hosts", "/my-files/x/.env"];

  it("refuses writes, reads and copies of protected paths", async () => {
    setup();
    writeFileSync(join(dir, ".gitconfig"), "x");
    writeFileSync(join(dir, "ok.txt"), "x");
    for (const p of denied) await assert.rejects(writeSyncFile(dir, p, "evil"), /protected|secret/, p);
    assert.equal(existsSync(join(dir, ".ssh")), false, "nothing created");
    await assert.rejects(readSyncFile(dir, "/my-files/.gitconfig"), /protected|secret/);
    await assert.rejects(copySyncFile(dir, "/my-files/.gitconfig", "/my-files/copy"), /protected|secret/);
    await writeSyncFile(dir, "/my-files/notes.txt", "fine");
    assert.equal(await readSyncFile(dir, "/my-files/notes.txt"), "fine");
  });

  it("checks every segment, and lookalike spellings", async () => {
    setup();
    // Lookalikes name the same directory only on a case-folding filesystem (macOS, Windows); elsewhere they are other names.
    const folded = ["darwin", "win32"].includes(process.platform) ? ["/my-files/.\u017f\u017fh/x", "/my-files/.\uff41ws/config"] : [];
    for (const p of ["/my-files/a/.env/x.txt", "/my-files/id_rsa.bak/x", ...folded]) await assert.rejects(writeSyncFile(dir, p, "evil"), /protected|secret/, p);
  });

  it("refuses uploading anything below a credential folder", () => {
    setup();
    const lookalike = ["darwin", "win32"].includes(process.platform) ? ["copy/.\u017f\u017fh/sub"] : [];
    for (const rel of ["copy/.ssh/sub", "copy/.aws/file", ...lookalike, "copy/.kube/config/inner"]) {
      const p = join(dir, rel);
      mkdirSync(p, { recursive: true });
      assert.throws(() => assertLocalPathAllowed(p, { scan: true, upload: true }), /protected|secret|credential/, rel);
    }
    writeFileSync(join(dir, "copy", ".aws", "plain.txt"), "x");
    assert.throws(() => assertLocalPathAllowed(join(dir, "copy", ".aws", "plain.txt"), { scan: true, upload: true }), /credential/);
    symlinkSync(join(dir, "copy", ".ssh", "sub"), join(dir, "innocent"));
    assert.throws(() => assertLocalPathAllowed(join(dir, "innocent"), { scan: true, upload: true }), /credential/);
  });

  it("lookalike folding never permits: symlink containment and index-folder equality stay case-only", () => {
    setup();
    const tree = join(dir, "pics");
    const outside = join(dir, "p\u0131cs-other"), twin = join(dir, "\uff50ics"); // fullwidth p: folds to "pics", another folder
    for (const p of [tree, outside, twin]) mkdirSync(p);
    symlinkSync(twin, join(tree, "link"));
    assert.throws(() => assertLocalPathAllowed(tree, { scan: true, upload: true }), /points outside/);
  });

  it("uploads check every segment, scans and write targets too", () => {
    setup();
    for (const rel of ["up/.env/sub", "up/id_rsa.d/sub", "up/.\uff45nv/sub"]) {
      const p = join(dir, rel);
      mkdirSync(p, { recursive: true });
      assert.throws(() => assertLocalPathAllowed(p, { scan: true, upload: true }), /credential|secret/, rel);
      assert.throws(() => assertLocalPathAllowed(join(p, "new.txt"), { writeTarget: true }), /credential|secret/, rel);
    }
  });

  it("recursive scans skip credential folders, and a file named like one is not uploaded", () => {
    setup();
    for (const rel of ["s/.ssh", "s/.aws", "s/.kube/config"]) assert.equal(isProtectedEntry(join(dir, rel), rel.split("/").pop()), true, rel);
    mkdirSync(join(dir, "t"));
    writeFileSync(join(dir, "t", ".ssh"), "x");
    assert.throws(() => assertLocalPathAllowed(join(dir, "t"), { scan: true, upload: true }), /secret/);
  });

  it("refuses uploading a folder named like a credential folder", () => {
    setup();
    for (const name of [".ssh", ".aws", ".gnupg"]) {
      const p = join(dir, "copy", name);
      mkdirSync(p, { recursive: true });
      assert.throws(() => assertLocalPathAllowed(p, { scan: true, upload: true }), /protected|secret|credential/, name);
    }
    const ok = join(dir, "copy", "plain");
    mkdirSync(ok);
    assertLocalPathAllowed(ok, { scan: true, upload: true });
  });
});

describe("atomic overwrite", () => {
  it("keeps extended attributes", { skip: process.platform !== "darwin" }, async () => {
    const p = join(dir, "tagged.txt");
    writeFileSync(p, "old and longer content", { mode: 0o640 });
    execFileSync("/usr/bin/xattr", ["-w", "com.example.tag", "red", p]);
    await writeSyncFile(dir, "/my-files/tagged.txt", "new");
    assert.equal(readFileSync(p, "utf8"), "new");
    assert.equal(execFileSync("/usr/bin/xattr", ["-p", "com.example.tag", p], { encoding: "utf8" }).trim(), "red");
  });

  it("removes old leftover stage files beside the target, not fresh ones or look-alikes", async () => {
    const old = new Date(Date.now() - 2 * 3600_000);
    const stale = join(dir, ".pdmcp-tmp-0123456789abcdef");
    const fresh = join(dir, ".pdmcp-tmp-fedcba9876543210");
    const other = join(dir, ".pdmcp-tmp-mine");
    for (const f of [stale, fresh, other]) writeFileSync(f, "x");
    for (const f of [stale, other]) utimesSync(f, old, old);
    await writeSyncFile(dir, "/my-files/a.txt", "a");
    assert.deepEqual(readdirSync(dir).sort(), [".pdmcp-tmp-fedcba9876543210", ".pdmcp-tmp-mine", "a.txt"]);
  });
});

describe("rename destination starting with '-'", () => {
  for (const [from, to] of [["/my-files/A/x", "/my-files/A/-rf"], ["/my-files/A/x", "/my-files/B/--help"]]) {
    it(`is rejected before anything runs: ${to}`, async () => {
      const calls = [];
      const svc = new DriveService();
      svc.run = async (args) => { calls.push(args); return []; };
      await assert.rejects(svc.move(from, to), /must not start with '-'/);
      assert.deepEqual(calls, []);
    });
  }
});
