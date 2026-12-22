#!/usr/bin/env node
// Packaging smoke test. Requires `npm run build` to have run already.
// Packs the project, installs the tarball into a fresh project, then launches the
// installed bin symlink (as npx does) and speaks MCP over stdio; tool and prompt names must match mcpb/manifest.json.
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { assertReleaseSurface, probeServer } from "./mcp-probe.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const npm = process.platform === "win32" ? "npm.cmd" : "npm";
const tmp = mkdtempSync(join(tmpdir(), "pack-smoke-"));

function fail(msg) {
  console.error(`pack-smoke FAILED: ${msg}`);
  cleanup();
  process.exit(1);
}
function cleanup() {
  rmSync(tmp, { recursive: true, force: true });
}

function run(cmd, args, cwd) {
  try {
    return execFileSync(cmd, args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  } catch (e) {
    fail(`\`${cmd} ${args.join(" ")}\` exited ${e.status}\n${e.stdout ?? ""}${e.stderr ?? ""}`);
  }
}

async function main() {
  const packDir = join(tmp, "pack");
  const projDir = join(tmp, "project");
  for (const d of [packDir, projDir]) run("mkdir", ["-p", d], tmp);

  run(npm, ["pack", "--pack-destination", packDir], root);
  const tarball = readdirSync(packDir).find((f) => f.endsWith(".tgz"));
  if (!tarball) fail("npm pack produced no tarball");

  writeFileSync(join(projDir, "package.json"), JSON.stringify({ name: "smoke", version: "0.0.0", private: true }));
  run(npm, ["install", "--no-audit", "--no-fund", join(packDir, tarball)], projDir);

  const bin = join(projDir, "node_modules", ".bin");

  const help = spawnSync(join(bin, "proton-drive-cli"), ["--help"], { cwd: projDir, encoding: "utf8" });
  if (help.status !== 0) fail(`proton-drive-cli --help exited ${help.status}\n${help.stdout}${help.stderr}`);

  try {
    const got = await probeServer(join(bin, "proton-drive-mcp"), [], projDir);
    assertReleaseSurface(got);
    console.log(`pack-smoke OK: ${got.serverInfo.name}@${got.serverInfo.version}, ${got.tools.length} tools, ${got.prompts.length} prompts, proton-drive-cli --help exit 0`);
  } catch (e) {
    fail(e.message);
  }
}

main().then(
  () => {
    cleanup();
    process.exit(0);
  },
  (e) => fail(e.message),
);
