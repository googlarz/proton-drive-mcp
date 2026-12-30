import { splitRemotePath, unescapeName } from "../services/drive.js";
import { stripTrailingSlashes } from "./validation.js";

/**
 * What a change touches. `paths` are Drive paths (with everything below them). The CLI addresses trashed items by name, so
 * `adds` names what the change puts into the trash and `uses` what it addresses there; "any" when the names are not known.
 */
export interface Claim { exclusive?: boolean; paths?: string[]; adds?: Names; uses?: Names }
type Names = string[] | "any";

export const itemNames = (paths: string[]): string[] => paths.map((p) => unescapeName(splitRemotePath(p).name));

// "//a//b/" is the same node as "/a/b"; an escaped slash is part of the name and stays.
const canonicalPath = (p: string) => stripTrailingSlashes(p.replace(/(?<!\\)\/{2,}/g, "/"));

const under = (a: string, b: string) => a === b || a.startsWith(`${b}/`);
const touchesTrash = (c: Claim) => !!(c.adds || c.uses);
const share = (a?: Names, b?: Names) => !!a && !!b && (a === "any" || b === "any" || a.some((n) => b.includes(n)));

function conflicts(a: Claim, b: Claim): boolean {
  if ((a.exclusive && (b.exclusive || touchesTrash(b))) || (b.exclusive && touchesTrash(a))) return true;
  if (a.paths?.some((p) => b.paths?.some((q) => under(p, q) || under(q, p)))) return true;
  return share(a.uses, b.uses) || share(a.uses, b.adds) || share(a.adds, b.uses);
}

/**
 * Lets changes that cannot affect each other run together. A waiter also waits for every conflicting waiter ahead of it, so
 * an exclusive claim is not starved by later ones. Abort-aware: an aborted waiter leaves the queue without ever holding.
 */
export class ClaimLock {
  private readonly held = new Set<Claim>();
  private readonly queue: { claim: Claim; grant: () => void }[] = [];

  acquire(wanted: Claim, signal?: AbortSignal): Promise<() => void> {
    const claim: Claim = { ...wanted, paths: wanted.paths?.map(canonicalPath) };
    if (signal?.aborted) return Promise.reject(signal.reason instanceof Error ? signal.reason : new Error("aborted"));
    return new Promise((resolve, reject) => {
      const waiter = {
        claim,
        grant: () => {
          signal?.removeEventListener("abort", onAbort);
          this.held.add(claim);
          resolve(() => { if (this.held.delete(claim)) this.pump(); });
        },
      };
      const onAbort = () => {
        const i = this.queue.indexOf(waiter);
        if (i >= 0) this.queue.splice(i, 1);
        reject(signal!.reason instanceof Error ? signal!.reason : new Error("aborted"));
        this.pump();
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      this.queue.push(waiter);
      this.pump();
    });
  }

  private pump(): void {
    for (let i = 0; i < this.queue.length; ) {
      const { claim, grant } = this.queue[i];
      const blocked = [...this.held].some((h) => conflicts(h, claim)) || this.queue.slice(0, i).some((w) => conflicts(w.claim, claim));
      if (blocked) { i++; continue; }
      this.queue.splice(i, 1);
      grant();
    }
  }
}
