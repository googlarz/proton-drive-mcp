// 1.14.2 review fixes: atomic sync writes, local guard, audit redaction, setup preservation, CLI exit status and JSON output.
import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, readdirSync, statSync, chmodSync } from "node:fs";
import { tmpdir, homedir } from "node:os";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { makeSandbox, fakeEnv, FAKE_CLI } from "./helpers/mcp-client.mjs";
import { writeSyncFile, SyncFileExistsError } from "../dist/utils/syncfs.js";
import { assertLocalPathAllowed, assertWriteTargetAllowed } from "../dist/utils/localguard.js";
import { registerTempDir, unregisterTempDir } from "../dist/utils/tempDirs.js";
import { redactArgs } from "../dist/utils/audit.js";

const DIST_CLI = resolve(dirname(fileURLToPath(import.meta.url)), "..", "dist", "cli.js");
const cleanups = [];
after(() => cleanups.forEach((c) => c()));
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), "r1142-"));
  cleanups.push(() => rmSync(d, { recursive: true, force: true }));
  return d;
};

function withEnv(vars, fn) {
  const old = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
  Object.assign(process.env, vars);
  const restore = () => { for (const [k, v] of Object.entries(old)) if (v === undefined) delete process.env[k]; else process.env[k] = v; };
  try { return fn(); } finally { restore(); }
}

function cli(args, env = {}) {
  const sb = makeSandbox();
  cleanups.push(sb.cleanup);
  return new Promise((res) => {
    execFile(process.execPath, [DIST_CLI, ...args], { env: fakeEnv("json", sb, env), timeout: 20_000 }, (err, stdout, stderr) => {
      res({ code: err ? (typeof err.code === "number" ? err.code : 1) : 0, stdout, stderr });
    });
  });
}

describe("atomic sync-folder writes", () => {
  it("replaces the file by rename, keeps its mode and leaves no temp file", async () => {
    const root = tmp();
    const f = join(root, "a.txt");
    writeFileSync(f, "old");
    chmodSync(f, 0o600);
    const before = statSync(f).ino;
    await writeSyncFile(root, "/my-files/a.txt", "new");
    assert.equal(readFileSync(f, "utf8"), "new");
    assert.notEqual(statSync(f).ino, before, "the original must not be truncated in place");
    assert.equal(statSync(f).mode & 0o777, 0o600);
    assert.deepEqual(readdirSync(root), ["a.txt"]);
  });
  it("exclusive create never replaces an existing file", async () => {
    const root = tmp();
    await writeSyncFile(root, "/my-files/b.txt", "first", { exclusive: true });
    await assert.rejects(writeSyncFile(root, "/my-files/b.txt", "second", { exclusive: true }), SyncFileExistsError);
    assert.equal(readFileSync(join(root, "b.txt"), "utf8"), "first");
    assert.deepEqual(readdirSync(root), ["b.txt"]);
  });
  it("refuses a read-only file and a directory target", async () => {
    const root = tmp();
    writeFileSync(join(root, "ro.txt"), "keep", { mode: 0o400 });
    mkdirSync(join(root, "dir"));
    if (process.getuid?.() !== 0) await assert.rejects(writeSyncFile(root, "/my-files/ro.txt", "x"));
    await assert.rejects(writeSyncFile(root, "/my-files/dir", "x"));
    assert.equal(readFileSync(join(root, "ro.txt"), "utf8"), "keep");
  });
  it("concurrent writes to one file leave one whole version", async () => {
    const root = tmp();
    const versions = ["a", "b", "c", "d"].map((c) => c.repeat(500_000));
    await Promise.all(versions.map((v) => writeSyncFile(root, "/my-files/c.txt", v)));
    assert.ok(versions.includes(readFileSync(join(root, "c.txt"), "utf8")));
    assert.deepEqual(readdirSync(root), ["c.txt"]);
  });
});

describe("local guard", () => {
  it("PROTON_DRIVE_LOCAL_ROOT does not refuse the server's own temp folder, only that exact folder", () => {
    const allowed = tmp(), own = tmp();
    withEnv({ PROTON_DRIVE_LOCAL_ROOT: allowed }, () => {
      assert.throws(() => assertLocalPathAllowed(own), /outside PROTON_DRIVE_LOCAL_ROOT/);
      registerTempDir(own);
      try {
        assertLocalPathAllowed(own);
        assert.throws(() => assertLocalPathAllowed(join(own, "x")), /outside PROTON_DRIVE_LOCAL_ROOT/);
      } finally { unregisterTempDir(own); }
    });
  });
  it("refuses writes into the index/cache folder", () => {
    const dir = tmp();
    withEnv({ PROTON_DRIVE_INDEX_DIR: dir }, () => {
      assert.throws(() => assertWriteTargetAllowed(join(dir, "vision-ocr")), /index\/cache folder/);
      assert.throws(() => assertLocalPathAllowed(dirname(dir), { writeTarget: true }), /holds the index\/cache folder/);
    });
  });
  it("refuses the global git config locations", () => {
    for (const rel of [".gitconfig", ".config/git/config"]) {
      assert.throws(() => assertLocalPathAllowed(join(homedir(), rel)), /protected location/, rel);
    }
  });
});

describe("audit log redaction", () => {
  it("keeps only the length of a drive_search query", () => {
    assert.deepEqual(redactArgs("drive_search", { query: "diagnosis" }, { query: {} }), { query: "[redacted]", queryLength: 9 });
  });
});

describe("setup-claude-desktop over an existing entry", () => {
  const existing = {
    mcpServers: {
      "proton-drive-mcp": {
        command: "/old/node",
        args: ["/old/proton-drive-mcp/dist/index.js"],
        env: { PROTON_DRIVE_MODE: "readonly", PROTON_DRIVE_AUDIT_LOG: "/private/SECRETVALUE.jsonl", PROTON_DRIVE_SYNC_PATH: "/old/sync" },
        disabled: true,
      },
    },
  };
  const make = () => {
    const f = join(tmp(), "c.json");
    writeFileSync(f, JSON.stringify(existing));
    return f;
  };
  it("--write keeps every other env key and field", async () => {
    const f = make();
    const r = await cli(["setup-claude-desktop", "--config", f, "--write"]);
    assert.equal(r.code, 0, r.stderr);
    const e = JSON.parse(readFileSync(f, "utf8")).mcpServers["proton-drive-mcp"];
    assert.equal(e.command, process.execPath);
    assert.equal(e.disabled, true);
    assert.deepEqual(e.env, { ...existing.mcpServers["proton-drive-mcp"].env, PROTON_DRIVE_BIN: FAKE_CLI });
    assert.ok(!r.stdout.includes("SECRETVALUE"));
  });
  it("dry run lists the kept keys without values", async () => {
    const f = make();
    const r = await cli(["setup-claude-desktop", "--config", f]);
    assert.match(r.stdout, /PROTON_DRIVE_MODE, PROTON_DRIVE_AUDIT_LOG, PROTON_DRIVE_SYNC_PATH/);
    assert.match(r.stdout, /disabled/);
    assert.ok(!r.stdout.includes("SECRETVALUE"));
  });
});

describe("companion CLI outcomes", () => {
  const summary = (failedItems) => ({ FAKE_STDOUT: JSON.stringify({ transferredItems: 1, skippedItems: 0, failedItems }) });
  const commands = () => {
    const d = tmp();
    const f = join(d, "f.txt");
    writeFileSync(f, "x");
    return [["upload", f, "/my-files/x"], ["download", "/my-files/a.txt", d], ["photo", "upload", f], ["photo", "download", "/photos/a.jpg", d]];
  };
  it("every transfer exits 1 when items failed and still prints parseable JSON", async () => {
    for (const c of commands()) {
      const r = await cli([...c, "--json"], summary(2));
      assert.equal(r.code, 1, `${c.join(" ")}: ${r.stdout}${r.stderr}`);
      const out = JSON.parse(r.stdout);
      assert.equal(out.failed ?? out.failedItems, 2);
    }
  });
  it("every transfer exits 0 without failures", async () => {
    for (const c of commands()) assert.equal((await cli([...c, "--json"], summary(0))).code, 0, c.join(" "));
  });
  it("mutations print JSON with --json", async () => {
    for (const c of [["mkdir", "/my-files/n"], ["move", "/my-files/a", "/my-files/b"], ["trash", "/my-files/a"]]) {
      const r = await cli([...c, "--json"]);
      assert.equal(r.code, 0, r.stderr);
      assert.equal(JSON.parse(r.stdout).ok, true, c[0]);
    }
  });
});
