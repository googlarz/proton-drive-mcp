import { readFileSync, rmSync, writeFileSync } from "node:fs";

const live = new Set<string>();

/** Written beside each registered temp dir: the startup sweep deletes only directories that carry it. */
export const ownerMarker = (dir: string): string => `${dir}.owner`;
const MARK = "proton-drive-mcp temp dir\n";
export const isOwnerMarker = (file: string): boolean => {
  try { return readFileSync(file, "utf8") === MARK; } catch { return false; }
};

/** Tracks a temp dir that must not outlive the process (shutdown() skips the callers' `finally` blocks). */
export const registerTempDir = (dir: string): void => {
  live.add(dir);
  try { writeFileSync(ownerMarker(dir), MARK, { flag: "wx", mode: 0o600 }); } catch { /* best effort: an unmarked dir is only never swept */ }
};
export const unregisterTempDir = (dir: string): void => {
  live.delete(dir);
  try { rmSync(ownerMarker(dir), { force: true }); } catch { /* the sweep removes a leftover marker */ }
};

/** True for exactly a folder this process made and still uses (never for what is inside it). */
export const isLiveTempDir = (dir: string): boolean => live.has(dir);

/** Synchronous so it can run right before process.exit. */
export function removeAllTempDirsSync(): void {
  for (const dir of live) {
    try { rmSync(dir, { recursive: true, force: true }); unregisterTempDir(dir); } catch { /* best effort */ }
  }
  live.clear();
}
