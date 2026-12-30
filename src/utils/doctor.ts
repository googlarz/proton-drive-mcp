import { accessSync, constants, existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { DriveService } from "../services/drive.js";
import { runDriveRaw, signInCommand, wellKnownCliDirs } from "./subprocess.js";
import { AuditLog, auditLogInside } from "./audit.js";
import { cliCompatWarning, TESTED_CLIS } from "./cliVersion.js";
import { chooseEngines, ocrEnabled, ocrLanguages, resolveTool, runOcrTool } from "../services/ocr.js";
import { defaultConfigPath, findOwnServerKey, isDirectory, isExecutableFile, resolveBinary, resolveDriveCli } from "./claudeConfig.js";

export interface Check {
  id: string;
  status: "ok" | "warn" | "fail";
  message: string;
  hint?: string;
}

const SYSTEM_PATH_DIRS = ["/usr/bin", "/bin", "/usr/local/bin", "/opt/homebrew/bin"];
const SETUP_HINT = "Run `proton-drive-cli setup-claude-desktop --write`, then fully restart Claude Desktop.";

function nodeCheck(): Check {
  const major = Number(process.versions.node.split(".")[0]);
  return major >= 22
    ? { id: "node", status: "ok", message: `Node ${process.versions.node}` }
    : { id: "node", status: "fail", message: `Node ${process.versions.node} (need >= 22)`, hint: "Install Node 22 or newer." };
}

async function cliChecks(): Promise<{ checks: Check[]; cliPath?: string }> {
  const cliPath = resolveDriveCli();
  if (!cliPath) {
    const bin = process.env["PROTON_DRIVE_BIN"];
    return {
      checks: [{
        id: "cli",
        status: "fail",
        message: bin ? `PROTON_DRIVE_BIN=${bin} is not an executable file` : "proton-drive CLI not found in PATH or the usual install folders",
        hint: "Install it from https://proton.me/download/drive/cli/index.html. If it is installed, set \"proton-drive CLI path\" in the Claude Desktop extension settings (or PROTON_DRIVE_BIN) to the output of `which proton-drive`.",
      }],
    };
  }
  const checks: Check[] = [];
  let version = "";
  let versionText = "";
  try { versionText = await runDriveRaw(["version"]); version = versionText.split(/\r?\n/).map((l) => l.trim()).find(Boolean) ?? ""; } catch { /* reported below */ }
  checks.push(version
    ? { id: "cli", status: "ok", message: `${cliPath} (${version})` }
    : { id: "cli", status: "warn", message: `${cliPath} (version unreadable)`, hint: "Run `proton-drive version` manually to see why." });
  if (version) {
    const warning = cliCompatWarning(versionText);
    checks.push(warning
      ? { id: "cli-version", status: "warn", message: version, hint: warning }
      : { id: "cli-version", status: "ok", message: `matches tested ${TESTED_CLIS.map((v) => `${v}.x`).join(" and ")}` });
  }

  try {
    const auth = await new DriveService().authStatus();
    checks.push(auth.authenticated
      ? { id: "auth", status: "ok", message: "Authenticated" }
      : { id: "auth", status: "fail", message: "Not authenticated", hint: `Run \`${signInCommand()}\`.` });
  } catch (e) {
    checks.push({ id: "auth", status: "fail", message: `Authentication probe failed: ${e instanceof Error ? e.message.split("\n")[0] : String(e)}`, hint: "This is not necessarily an expired login. Run `proton-drive filesystem info /my-files` to see the error." });
  }
  return { checks, cliPath };
}

function syncPathCheck(): Check | undefined {
  const p = process.env["PROTON_DRIVE_SYNC_PATH"];
  if (!p) return undefined;
  const abs = resolve(p);
  if (!existsSync(abs)) return { id: "sync-path", status: "fail", message: `${abs} does not exist`, hint: "Create the directory or fix PROTON_DRIVE_SYNC_PATH." };
  if (!isDirectory(abs)) return { id: "sync-path", status: "fail", message: `${abs} is not a directory`, hint: "Point PROTON_DRIVE_SYNC_PATH at a directory." };
  try { accessSync(abs, constants.R_OK | constants.W_OK); }
  catch { return { id: "sync-path", status: "fail", message: `${abs} is not readable and writable`, hint: "Fix the directory permissions." }; }
  return { id: "sync-path", status: "ok", message: abs };
}

function configCheck(configPath: string, cliPath: string | undefined): Check {
  const id = "claude-desktop";
  if (!existsSync(configPath)) {
    return { id, status: "warn", message: `Config not found: ${configPath}`, hint: `If you use Claude Desktop: ${SETUP_HINT}` };
  }
  let servers: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(readFileSync(configPath, "utf8")) as { mcpServers?: unknown };
    if (parsed.mcpServers && typeof parsed.mcpServers === "object" && !Array.isArray(parsed.mcpServers)) servers = parsed.mcpServers as Record<string, unknown>;
  } catch {
    return { id, status: "fail", message: `${configPath} is not valid JSON`, hint: "Fix the JSON syntax; Claude Desktop ignores an unparsable config." };
  }
  // Only our own entry is ever inspected or reported: other servers' entries hold secrets.
  const key = findOwnServerKey(servers);
  if (!key) {
    return { id, status: "warn", message: `No proton-drive-mcp entry in ${configPath}`, hint: SETUP_HINT };
  }
  const entry = servers[key] as { command?: unknown; env?: { PROTON_DRIVE_BIN?: unknown; PROTON_DRIVE_SYNC_PATH?: unknown } } | null;
  const command = typeof entry?.command === "string" ? entry.command : "";
  if (!command || !resolveBinary(command)) {
    return { id, status: "fail", message: `Entry "${key}": command ${command ? `"${command}" ` : ""}does not resolve to an executable`, hint: `Use an absolute path for command. ${SETUP_HINT}` };
  }
  const bin = entry?.env?.PROTON_DRIVE_BIN;
  if (typeof bin === "string" && bin) {
    if (!isExecutableFile(bin)) {
      return { id, status: "fail", message: `Entry "${key}": PROTON_DRIVE_BIN=${bin} is not an executable file`, hint: SETUP_HINT };
    }
  } else if (cliPath && ![...SYSTEM_PATH_DIRS, ...wellKnownCliDirs()].some((d) => resolve(cliPath).startsWith(d + "/"))) {
    return {
      id, status: "warn",
      message: `Entry "${key}" found, but has no PROTON_DRIVE_BIN and ${cliPath} is outside Claude Desktop's minimal PATH`,
      hint: `Claude Desktop probably will not find the CLI. ${SETUP_HINT}`,
    };
  }
  // The server refuses to start on this: check the entry's own environment, not the terminal's.
  const env = (entry?.env ?? {}) as Record<string, unknown>;
  const audit = typeof env["PROTON_DRIVE_AUDIT_LOG"] === "string" ? AuditLog.fromEnv(env["PROTON_DRIVE_AUDIT_LOG"]) : undefined;
  if (audit && typeof env["PROTON_DRIVE_SYNC_PATH"] === "string" && env["PROTON_DRIVE_SYNC_PATH"] && auditLogInside(audit.file, env["PROTON_DRIVE_SYNC_PATH"])) {
    return { id, status: "fail", message: `Entry "${key}": PROTON_DRIVE_AUDIT_LOG is inside PROTON_DRIVE_SYNC_PATH, so the server will not start`, hint: "Move the audit log outside the sync folder." };
  }
  const sync = typeof entry?.env?.PROTON_DRIVE_SYNC_PATH === "string" ? `, PROTON_DRIVE_SYNC_PATH=${entry.env.PROTON_DRIVE_SYNC_PATH}` : "";
  return { id, status: "ok", message: `Entry "${key}" in ${configPath} looks good${typeof bin === "string" ? ` (PROTON_DRIVE_BIN=${bin}${sync})` : ""}` };
}

/** OCR is opt-in: "off" is fine; enabled without a working engine is a warning (the rest of the server still works). */
export async function ocrCheck(): Promise<Check> {
  const id = "ocr";
  if (!ocrEnabled()) return { id, status: "ok", message: "off (set PROTON_DRIVE_OCR=1 to read scanned PDFs and images locally)" };
  let langs: string | undefined;
  try { langs = ocrLanguages(); } catch (e) { return { id, status: "warn", message: "enabled, but PROTON_DRIVE_OCR_LANGS is invalid", hint: e instanceof Error ? e.message : String(e) }; }
  const r = chooseEngines({ engine: process.env["PROTON_DRIVE_OCR_ENGINE"], platform: process.platform, which: resolveTool });
  if ("error" in r) return { id, status: "warn", message: "enabled, but no engine was found", hint: r.error };
  const engine = r.engines[0]!;
  if (engine === "vision") return { id, status: "ok", message: `enabled, engine vision (macOS Vision; the helper is compiled on first use with ${resolveTool("swiftc")}), languages ${langs ?? "automatic"}` };
  const tesseract = resolveTool("tesseract")!;
  const probe = async (arg: string): Promise<string> => {
    try { const o = await runOcrTool(tesseract, [arg], { deadline: Date.now() + 5000, what: "tesseract" }); return `${o.stdout}\n${o.stderr}`; } catch { return ""; }
  };
  const version = (await probe("--version")).split(/\r?\n/).map((l) => l.trim()).find(Boolean) ?? "version unreadable";
  const installed = (await probe("--list-langs")).split(/\r?\n/).map((l) => l.trim()).filter((l) => /^[A-Za-z_]+$/.test(l));
  const missing = (langs ?? "eng").split("+").filter((l) => installed.length > 0 && !installed.includes(l));
  const noPdf = resolveTool("pdftoppm") === undefined;
  const base = `enabled, engine tesseract (${tesseract}, ${version}), languages ${langs ?? "eng"}${installed.length ? ` (installed: ${installed.join(", ")})` : ""}`;
  if (missing.length) return { id, status: "warn", message: base, hint: `Language data missing for ${missing.join(", ")}: \`brew install tesseract-lang\` (macOS) or install the tesseract-ocr-<lang> package (Linux).` };
  if (noPdf) return { id, status: "warn", message: base, hint: "pdftoppm was not found, so scanned PDFs cannot be read (images still work): `brew install poppler` (macOS) or `apt install poppler-utils` (Linux)." };
  return { id, status: "ok", message: base };
}

export async function runDoctor(configPath?: string): Promise<{ ok: boolean; checks: Check[] }> {
  const checks: Check[] = [nodeCheck()];
  const cli = await cliChecks();
  checks.push(...cli.checks);
  const sync = syncPathCheck();
  if (sync) checks.push(sync);
  checks.push(configCheck(configPath ? resolve(configPath) : defaultConfigPath(), cli.cliPath));
  checks.push(await ocrCheck());
  return { ok: !checks.some((c) => c.status === "fail"), checks };
}

export function formatDoctor(result: { ok: boolean; checks: Check[] }): string {
  const icon = { ok: "✓", warn: "⚠", fail: "✗" } as const;
  const lines = result.checks.flatMap((c) => [`${icon[c.status]} ${c.id}: ${c.message}`, ...(c.status !== "ok" && c.hint ? [`    → ${c.hint}`] : [])]);
  lines.push("", result.ok ? "No problems found." : "Problems found.");
  return lines.join("\n");
}
