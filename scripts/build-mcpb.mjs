#!/usr/bin/env node
// Builds out/mcpb/proton-drive-mcp-<version>.mcpb. Pure JS, no native deps, so
// one bundle works on every platform. `--write-tools` refreshes the tools list
// in mcpb/manifest.json from the server's real tools/list.
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { probeServer } from "./mcp-probe.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const manifestPath = join(root, "mcpb", "manifest.json");
const isWindows = process.platform === "win32";
const run = (cmd, args, opts) => execFileSync(cmd, args, { ...opts, shell: isWindows });

/** Start dist/index.js (nonexistent CLI) and return [{name, description}] from tools/list. */
export async function listTools() {
  const { tools } = await probeServer(process.execPath, [join(root, "dist", "index.js")], root);
  return tools.map((t) => ({ name: t.name, description: oneLine(t.description) }));
}

function oneLine(desc = "") {
  const first = desc.replace(/\s+/g, " ").trim().split(/(?<=\.)\s/)[0];
  return first.length > 200 ? first.slice(0, 197) + "..." : first;
}

const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
manifest.version = pkg.version;

if (process.argv[2] !== "--write-tools") {
  console.log(`Building .mcpb bundle (v${pkg.version})...`);
  run("npm", ["run", "build"], { cwd: root, stdio: "inherit" });
}
manifest.tools = await listTools();

if (process.argv[2] === "--write-tools") {
  manifest.version = "0.0.0";
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\n");
  console.log(`Wrote ${manifest.tools.length} tools to mcpb/manifest.json`);
  process.exit(0);
}

const staging = mkdtempSync(join(tmpdir(), "proton-drive-mcpb-"));
const tool = mkdtempSync(join(tmpdir(), "proton-drive-mcpb-tool-"));
try {
  // Stage a package.json copy (minus "prepare", which needs devDependencies) so
  // `npm ci --omit=dev` never touches the repo's node_modules.
  const stagedPkg = { ...pkg, scripts: {} };
  writeFileSync(join(staging, "package.json"), JSON.stringify(stagedPkg, null, 2));
  cpSync(join(root, "package-lock.json"), join(staging, "package-lock.json"));
  run("npm", ["ci", "--omit=dev", "--ignore-scripts"], { cwd: staging, stdio: "inherit" });
  cpSync(join(root, "dist"), join(staging, "dist"), { recursive: true });
  cpSync(join(root, "mcpb", "launcher.mjs"), join(staging, "launcher.mjs"));
  cpSync(join(root, "LICENSE"), join(staging, "LICENSE"));
  for (const doc of ["README.md", "CHANGELOG.md", "SECURITY.md", "THREAT_MODEL.md", "docs/GUIDE.md"]) cpSync(join(root, doc), join(staging, doc), { recursive: true });
  writeFileSync(join(staging, "manifest.json"), JSON.stringify(manifest, null, 2));

  const outDir = join(root, "out", "mcpb");
  mkdirSync(outDir, { recursive: true });
  const outFile = join(outDir, `proton-drive-mcp-${pkg.version}.mcpb`);
  // The packer is installed from its own lockfile (scripts/mcpb-tool), not resolved afresh by `npx`. It is kept out of
  // the project lockfile: it is a build tool whose tree the CI dependency audit of this package should not include.
  cpSync(join(root, "scripts", "mcpb-tool"), tool, { recursive: true, filter: (p) => !p.includes("node_modules") });
  run("npm", ["ci", "--ignore-scripts", "--no-audit", "--no-fund"], { cwd: tool, stdio: "inherit" });
  const mcpb = join(tool, "node_modules", "@anthropic-ai", "mcpb", "dist", "cli", "cli.js");
  execFileSync(process.execPath, [mcpb, "validate", join(staging, "manifest.json")], { cwd: root, stdio: "inherit" });
  execFileSync(process.execPath, [mcpb, "pack", staging, outFile], { cwd: root, stdio: "inherit" });
  console.log(`Built ${outFile}`);
} finally {
  rmSync(staging, { recursive: true, force: true });
  rmSync(tool, { recursive: true, force: true });
}
