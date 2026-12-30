// 1.14.3 product review fixes: duplicate-server setup, complete approvals, exit statuses, roots/tier texts, audit outcomes.
import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeSandbox, fakeEnv, startServer, DIST_CLI, FAKE_CLI } from "./helpers/mcp-client.mjs";
import { approvalSummary, dialogText, terminalSummary } from "../dist/utils/approval.js";
import { describeOperation } from "../dist/utils/describeOperation.js";
import { driveReadMany } from "../dist/services/readMany.js";

const cleanups = [];
after(async () => { for (const c of cleanups.reverse()) await c(); });
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), "r1143-"));
  cleanups.push(() => rmSync(d, { recursive: true, force: true }));
  return d;
};
const cli = (args, { mode = "ok-json", env = {} } = {}) => new Promise((res) => {
  const sb = makeSandbox();
  cleanups.push(() => sb.cleanup?.());
  execFile(process.execPath, [DIST_CLI, ...args], { env: fakeEnv(mode, sb, env), timeout: 30_000 }, (err, stdout, stderr) => res({ code: err ? err.code : 0, stdout, stderr }));
});
async function server(mode, env = {}, opts = {}) {
  const sb = makeSandbox();
  const c = await startServer(mode, sb, env, opts);
  cleanups.push(() => c.close());
  return { c, sb };
}

describe("setup-claude-desktop with our server under another key", () => {
  for (const extra of [[], ["--write"]]) {
    it(`refuses a second, unrestricted entry (${extra[0] ?? "dry run"})`, async () => {
      const f = join(tmp(), "c.json");
      const before = JSON.stringify({ mcpServers: { drive: { command: "npx", args: ["-y", "proton-drive-mcp"], env: { PROTON_DRIVE_MODE: "readonly" } } } });
      writeFileSync(f, before);
      const r = await cli(["setup-claude-desktop", "--config", f, ...extra]);
      assert.equal(r.code, 1, r.stdout);
      assert.match(r.stderr, /already registered under "drive"/);
      assert.equal(readFileSync(f, "utf8"), before);
    });
  }
});

describe("bulk move and undo approvals show every item", () => {
  const sources = Array.from({ length: 60 }, (_, i) => `/my-files/a/file-${i}.txt`);
  for (const op of [
    { tool: "drive_bulk_move", effect: "reversible", fields: { sources, destinationFolder: "/my-files/b" } },
    { tool: "drive_undo", effect: "reversible", fields: { id: "u1", when: "2026-12-01", restore: sources, moveBack: [] } },
  ]) {
    it(op.tool, () => {
      for (const text of [approvalSummary(op), terminalSummary(op)]) assert.ok(sources.every((p) => text.includes(p)), text.slice(0, 400));
      assert.equal(dialogText(op), null, "too long for the dialog: the terminal route shows all");
    });
  }
});

describe("approval texts", () => {
  it("restore says the destination is unknown and may be shared", () => {
    assert.match(describeOperation({ tool: "drive_restore", effect: "reversible", fields: { path: "/trash/a" } }), /shared folder/);
  });
  it("revoke speaks of direct access and the public link", () => {
    const t = describeOperation({ tool: "drive_share_revoke", effect: "outward", fields: { path: "/my-files/p", email: "a@example.org" } });
    assert.match(t, /direct access/);
    assert.match(t, /public link/);
  });
});

describe("companion CLI: unverified is exit status 3", () => {
  it("delete", async () => {
    const r = await cli(["delete", "/trash/a.txt", "--confirm"], { mode: "json", env: { FAKE_TRASH_NAMES: "a.txt", FAKE_STDOUT: "{}" } });
    assert.equal(r.code, 3, r.stdout + r.stderr);
    assert.match(r.stdout, /'trash list'/);
  });
});

describe("roots, tier and readonly tool texts", () => {
  it("does not advertise tools roots refuse, and still explains a call to one", async () => {
    const { c } = await server("ok-json", { PROTON_DRIVE_REMOTE_ROOTS: "/my-files/x" });
    const names = (await c.listTools()).map((t) => t.name);
    for (const n of ["drive_restore", "drive_list_trash", "photos_upload"]) assert.ok(!names.includes(n), n);
    const r = await c.call("drive_list_trash");
    assert.match(r.text, /PROTON_DRIVE_REMOTE_ROOTS/);
  });
  it("core does not name hidden tools", async () => {
    const { c } = await server("ok-json", { PROTON_DRIVE_TOOL_TIER: "core" });
    const text = JSON.stringify(await c.listTools());
    for (const n of ["drive_write_file", "drive_share_invite", "drive_share_revoke"]) assert.ok(!text.includes(n), n);
  });
  it("readonly does not offer the 'remove' strategy", async () => {
    const { c } = await server("ok-json", { PROTON_DRIVE_MODE: "readonly" });
    const t = (await c.listTools()).find((x) => x.name === "drive_download");
    assert.ok(!JSON.stringify(t).includes("'remove'") && !JSON.stringify(t.inputSchema).includes("\"remove\""), JSON.stringify(t));
  });
  it("cleanup does not promise undo while undo is off", async () => {
    const { c } = await server("ok-json", { PROTON_DRIVE_UNDO: "0" });
    const t = (await c.listTools()).find((x) => x.name === "drive_cleanup");
    assert.doesNotMatch(t.description, /drive_undo restores/);
  });
});

describe("audit outcomes", () => {
  it("an unverified delete is not a plain ok", async () => {
    const log = join(tmp(), "audit.jsonl");
    const { c } = await server("json", { FAKE_TRASH_NAMES: "a.txt", FAKE_STDOUT: "{}", PROTON_DRIVE_AUDIT_LOG: log });
    const r = await c.call("drive_delete", { path: "/trash/a.txt", confirmed: true });
    assert.match(r.text, /outcomeUnverified/);
    const rows = readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.equal(rows.length, 1);
    assert.equal(rows[0].code, "unverified");
  });
});

describe("inconclusive CLI answers", () => {
  it("a blank /my-files answer is not 'authenticated'", async () => {
    const r = await cli(["auth", "status"], { mode: "empty" });
    assert.notEqual(r.code, 0, r.stdout);
    assert.doesNotMatch(r.stdout, /"authenticated": true/);
  });
  it("a public link answer with ok:false is an error", async () => {
    const { c } = await server("json", { FAKE_STDOUT: '{"ok":false}' });
    const r = await c.call("drive_share_set_url", { path: "/my-files/p", role: "viewer", confirmed: true });
    assert.equal(r.isError, true, r.text);
  });
});

describe("init and doctor", () => {
  it("init --write writes nothing when a prerequisite fails", async () => {
    const f = join(tmp(), "c.json");
    const r = await cli(["init", "--config", f, "--write"], { mode: "empty" });
    assert.equal(r.code, 1, r.stdout);
    assert.equal(existsSync(f), false, r.stdout);
  });
  it("doctor fails an entry whose audit log is inside its sync folder", async () => {
    const dir = tmp();
    const f = join(dir, "c.json");
    writeFileSync(f, JSON.stringify({ mcpServers: { "proton-drive-mcp": { command: process.execPath, args: [], env: { PROTON_DRIVE_BIN: FAKE_CLI, PROTON_DRIVE_SYNC_PATH: dir, PROTON_DRIVE_AUDIT_LOG: join(dir, "a.jsonl") } } } }));
    const r = await cli(["doctor", "--config", f]);
    assert.match(r.stdout, /PROTON_DRIVE_AUDIT_LOG is inside/);
    assert.equal(r.code, 1);
  });
});

describe("drive_read_many", () => {
  it("keeps each file's extraction note", async () => {
    const pdf = readFileSync(new URL("./fixtures/ocr-scan-3pages.pdf", import.meta.url));
    const drive = {
      info: async () => ({ type: "file", mediaType: "application/pdf", activeRevision: { claimedSize: pdf.length } }),
      download: async (_p, dir) => { writeFileSync(join(dir, "f"), pdf); return { downloaded: 1, skipped: 0, failed: 0 }; },
    };
    const { results, note } = await driveReadMany(drive, { paths: ["/my-files/a.pdf"] });
    assert.match(results[0].note ?? "", /no text layer/, JSON.stringify(results));
    assert.match(note, /not have been read in full/);
  });
});
