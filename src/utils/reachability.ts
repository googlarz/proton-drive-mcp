// The only request the server makes itself, and only after our own CLI timeout: is Proton Drive's API reachable at all?
const PING_URL = "https://drive-api.proton.me/tests/ping";
const PING_TIMEOUT_MS = 5_000;

/** Any HTTP answer counts as reachable; only no answer at all (DNS, connect, TLS, timeout) does not. */
async function ping(): Promise<boolean> {
  try {
    const res = await fetch(PING_URL, { redirect: "manual", signal: AbortSignal.timeout(PING_TIMEOUT_MS) });
    await res.body?.cancel();
    return true;
  } catch {
    return false;
  }
}

let probe: () => boolean | Promise<boolean> = ping;

/** Tests inject their own probe; calling without one restores the real one. */
export function setReachabilityProbe(fn: typeof probe = ping): void {
  probe = fn;
}

/** What a timed-out call was probably waiting for; undefined when the check is switched off. */
export async function reachabilityHint(): Promise<string | undefined> {
  if (/^(0|false|off|no)$/i.test((process.env["PROTON_DRIVE_REACHABILITY_CHECK"] ?? "").trim())) return undefined;
  let reachable = false;
  try {
    reachable = await probe();
  } catch {
    // counts as unreachable: the timeout error must survive a broken probe
  }
  return reachable
    ? "Proton Drive is reachable; the CLI may be waiting for a system prompt such as a Keychain permission dialog, or the operation is slow"
    : "Waiting on the network: cannot reach Proton Drive (drive-api.proton.me)";
}
