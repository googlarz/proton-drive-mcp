#!/usr/bin/env node
// Unpacks the built .mcpb and starts its own launcher (nonexistent CLI), the way Claude Desktop would. Needs `unzip`.
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { assertReleaseSurface, probeServer } from "./mcp-probe.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const { version } = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const dir = mkdtempSync(join(tmpdir(), "mcpb-smoke-"));
try {
  execFileSync("unzip", ["-q", join(root, "out", "mcpb", `proton-drive-mcp-${version}.mcpb`), "-d", dir]);
  const got = await probeServer(process.execPath, [join(dir, "launcher.mjs")], dir);
  assertReleaseSurface(got);
  console.log(`mcpb-smoke OK: ${got.tools.length} tools, ${got.prompts.length} prompts`);
} finally {
  rmSync(dir, { recursive: true, force: true });
}
