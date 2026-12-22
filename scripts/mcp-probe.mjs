// Shared by the packaging scripts: start a built server with a controlled environment and read its tools and prompts.
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";

/** The caller's PROTON_DRIVE_* settings (tool tier, mode, sync path, ...) must not change what is advertised. */
export function cleanEnv() {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("PROTON_DRIVE_")));
  return { ...env, PROTON_DRIVE_BIN: "/nonexistent/proton-drive", PROTON_DRIVE_DIALOG: "0" };
}

export function probeServer(command, args, cwd, timeoutMs = 20_000) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, env: cleanEnv(), stdio: ["pipe", "pipe", "pipe"], shell: process.platform === "win32" });
    let stderr = "", buf = "", serverInfo, tools;
    const finish = (err, value) => {
      clearTimeout(timer);
      child.kill();
      if (err) reject(new Error(`${err}${stderr ? `; stderr: ${stderr}` : ""}`));
      else resolve(value);
    };
    const timer = setTimeout(() => finish("MCP probe timed out"), timeoutMs);
    const send = (m) => child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\n");
    child.stdin.on("error", () => {});
    child.stderr.on("data", (d) => (stderr += d));
    child.on("error", (e) => finish(e.message));
    child.on("exit", (code) => finish(`server exited (code ${code}) before answering`));
    child.stdout.on("data", (d) => {
      buf += d;
      const lines = buf.split("\n");
      buf = lines.pop();
      for (const line of lines) {
        if (!line.trim()) continue;
        let m;
        try { m = JSON.parse(line); } catch { return finish(`non-JSON on stdout: ${line}`); }
        if (m.error) return finish(`error reply: ${line}`);
        if (m.id === 1) {
          serverInfo = m.result.serverInfo;
          send({ method: "notifications/initialized" });
          send({ id: 2, method: "tools/list" });
        } else if (m.id === 2) {
          tools = m.result.tools;
          send({ id: 3, method: "prompts/list" });
        } else if (m.id === 3) finish(null, { serverInfo, tools, prompts: m.result.prompts });
      }
    });
    send({ id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "release-probe", version: "0" } } });
  });
}

/** Exact tool and prompt names of the release, as listed in mcpb/manifest.json. */
export function assertReleaseSurface({ serverInfo, tools, prompts }) {
  if (serverInfo?.name !== "proton-drive-mcp") throw new Error(`unexpected server: ${JSON.stringify(serverInfo)}`);
  const manifest = JSON.parse(readFileSync(new URL("../mcpb/manifest.json", import.meta.url), "utf8"));
  for (const [what, got, want] of [["tools", tools, manifest.tools], ["prompts", prompts, manifest.prompts]]) {
    const names = (list) => list.map((x) => x.name).sort();
    const g = names(got), w = names(want);
    if (g.join() !== w.join()) {
      throw new Error(`${what} differ from mcpb/manifest.json: missing [${w.filter((n) => !g.includes(n))}], extra [${g.filter((n) => !w.includes(n))}]`);
    }
  }
}
