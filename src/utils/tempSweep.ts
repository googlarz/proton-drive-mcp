import { readdir, lstat, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isOwnerMarker, ownerMarker } from "./tempDirs.js";

const NAME = /^pdmcp-(?:read|dup|ocr)-[A-Za-z0-9]{6}(?=(?:\.owner)?$)/; // what mkdtemp generates, or its marker

/**
 * Best-effort: removes pdmcp-read-* / pdmcp-dup-* / pdmcp-ocr-* temp dirs left by a killed process (SIGTERM mid-download).
 * Only real directories (lstat, never followed) with the generated name and this server's owner marker beside them, owned by
 * this uid and older than maxAgeMs, are touched: a look-alike name alone is not enough.
 * The exception: unmarked own pdmcp-read-* folders older than unmarkedAgeMs.
 */
export async function sweepStaleTempDirs(dir = tmpdir(), maxAgeMs = 3600_000, unmarkedAgeMs = 86_400_000): Promise<void> {
  const uid = process.getuid?.();
  let names: string[];
  try { names = [...new Set((await readdir(dir)).flatMap((n) => NAME.exec(n)?.[0] ?? []))]; } catch { return; }
  for (const n of names) {
    try {
      const p = join(dir, n);
      const marker = ownerMarker(p);
      if (n.startsWith("pdmcp-read-") && !(await lstat(marker).catch(() => undefined))) {
        const old = await lstat(p); // 1.14.1 left download folders without a marker
        if (old.isDirectory() && uid !== undefined && old.uid === uid && Date.now() - old.mtimeMs >= unmarkedAgeMs) await rm(p, { recursive: true, force: true });
        continue;
      }
      if (!(await lstat(marker)).isFile() || !isOwnerMarker(marker)) continue;
      const st = await lstat(p).catch(() => undefined);
      const stale = st ?? (await lstat(marker)); // the directory is already gone: only the marker is left
      if ((st && !st.isDirectory()) || (uid !== undefined && stale.uid !== uid) || Date.now() - stale.mtimeMs < maxAgeMs) continue;
      if (st) await rm(p, { recursive: true, force: true });
      await rm(marker, { force: true });
    } catch { /* gone, busy or not ours: skip */ }
  }
}
