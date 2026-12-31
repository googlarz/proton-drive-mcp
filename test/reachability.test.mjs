import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, chmodSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runDrive, runDriveRaw } from "../dist/utils/subprocess.js";
import { setReachabilityProbe } from "../dist/utils/reachability.js";
import { DriveCliError } from "../dist/utils/errors.js";

describe("timeout error says what is being waited for", { skip: process.platform === "win32" }, () => {
  let dir, probes, answer;
  const saved = { bin: process.env.PROTON_DRIVE_BIN, check: process.env.PROTON_DRIVE_REACHABILITY_CHECK };
  const run = (args) => runDrive(args, { timeoutMs: 100 });
  const rejection = async (p) => { try { await p; } catch (e) { return e; } assert.fail("did not reject"); };

  before(() => {
    dir = mkdtempSync(join(tmpdir(), "pdmcp-reach-"));
    const bin = join(dir, "proton-drive");
    writeFileSync(bin, '#!/bin/sh\nif [ "$2" = "info" ]; then echo boom >&2; exit 1; fi\nexec sleep 30\n');
    chmodSync(bin, 0o755);
    process.env.PROTON_DRIVE_BIN = bin;
    setReachabilityProbe(async () => { probes++; return answer(); });
  });
  after(() => {
    setReachabilityProbe();
    for (const [k, v] of [["PROTON_DRIVE_BIN", saved.bin], ["PROTON_DRIVE_REACHABILITY_CHECK", saved.check]]) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
    rmSync(dir, { recursive: true, force: true });
  });
  beforeEach(() => { probes = 0; answer = () => true; delete process.env.PROTON_DRIVE_REACHABILITY_CHECK; });

  it("unreachable API", async () => {
    answer = () => false;
    const e = await rejection(run(["filesystem", "list", "/my-files"]));
    assert.ok(e instanceof DriveCliError);
    assert.match(e.message, /timed out after 0\.1s\. .*cannot reach Proton Drive \(drive-api\.proton\.me\)/);
    assert.equal(probes, 1);
  });

  it("reachable API", async () => {
    const e = await rejection(run(["filesystem", "list", "/my-files"]));
    assert.match(e.message, /Proton Drive is reachable; the CLI may be waiting for a system prompt such as a Keychain permission dialog, or the operation is slow/);
  });

  it("keeps the unknown-outcome warning and flag", async () => {
    answer = () => false;
    const e = await rejection(run(["filesystem", "trash", "/my-files/a"]));
    assert.match(e.message, /cannot reach Proton Drive.*The outcome is unknown/);
    assert.equal(e.interrupted, true);
  });

  it("is switched off by PROTON_DRIVE_REACHABILITY_CHECK=0", async () => {
    process.env.PROTON_DRIVE_REACHABILITY_CHECK = "0";
    const e = await rejection(run(["filesystem", "list", "/my-files"]));
    assert.equal(e.message, "CLI process timed out after 0.1s");
    assert.equal(probes, 0);
  });

  it("a failing probe never replaces the timeout error", async () => {
    answer = () => { throw new Error("probe broke"); };
    const e = await rejection(run(["filesystem", "list", "/my-files"]));
    assert.ok(e instanceof DriveCliError);
    assert.match(e.message, /timed out after 0\.1s\. .*cannot reach/);
  });

  it("does not probe on an ordinary CLI failure", async () => {
    await rejection(runDriveRaw(["filesystem", "info", "/my-files/a"]));
    assert.equal(probes, 0);
  });
});
