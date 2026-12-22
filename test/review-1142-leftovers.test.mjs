// Leftovers of the 1.14.1 review: a shared duplicate copy is marked in the preview and the approval text, and short answers
// (who, role, expiry) are written before long paths.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { planCleanup, planSamples, summarizeForDialog, planFingerprint } from "../dist/services/cleanup.js";
import { renderOperation, approvalSummary } from "../dist/utils/approval.js";
import { loadListing, planBulkTrash } from "../dist/services/plan.js";

const ROOT = "/my-files";
const node = (type, path, extra = {}) => ({
  type, path, uid: "u:" + path, parentUid: "u:" + path.slice(0, path.lastIndexOf("/")), isShared: false, isSharedByUrl: false, ...extra,
});
const file = (path, mtime, extra = {}) => node("file", path, { size: 5000, sha1: "a".repeat(40), mtime, ...extra });
const run = (nodes, members) => planCleanup({
  nodes, rootPath: ROOT, fixes: ["duplicates"], trashNames: new Map(), complete: true, rootShared: false,
  verifiedGroups: [{ kind: "verified", members }],
});

describe("M8: a shared duplicate copy is marked", () => {
  const keep = file(`${ROOT}/keep.bin`, "2020-01-01T00:00:00.000Z");
  const plain = file(`${ROOT}/plain.bin`, "2021-01-01T00:00:00.000Z");
  const shared = file(`${ROOT}/shared.bin`, "2022-01-01T00:00:00.000Z", { isShared: true });
  const plan = run([keep, plain, shared], [keep, plain, shared]);

  it("flags only the shared copy, and lists it first in the samples", () => {
    assert.deepEqual(plan.items.map((i) => [i.path, i.shared === true]), [[plain.path, false], [shared.path, true]]);
    assert.deepEqual(planSamples(plan), [`trash ${shared.path} (keeps ${keep.path}) [shared, or share status unknown]`, `trash ${plain.path} (keeps ${keep.path})`]);
    assert.notEqual(planFingerprint(plan), planFingerprint({ ...plan, items: plan.items.map(({ shared: _s, ...i }) => i) }));
  });

  it("writes the mark under that copy in the approval text", () => {
    const text = renderOperation({ tool: "drive_cleanup", effect: "reversible", fields: { path: ROOT, fixes: ["duplicates"], ...summarizeForDialog(plan) } });
    assert.equal(text.split("SHARED").length - 1, 1);
    assert.ok(text.indexOf("SHARED") > text.indexOf(shared.path), text);
    assert.doesNotMatch(text, /sharedCopies/);
  });

  it("adds nothing when no copy is shared", () => {
    assert.equal("sharedCopies" in summarizeForDialog(run([keep, plain], [keep, plain])), false);
  });
});

describe("approval text: who, role and expiry come before a long path", () => {
  const path = `/my-files/${"d".repeat(5000)}`;
  for (const [tool, fields] of [
    ["drive_share_invite", { path, email: "someone@example.org", role: "editor" }],
    ["drive_share_revoke", { path, email: "someone@example.org" }],
    ["drive_share_set_url", { path, role: "viewer", expiration: "2027-01-01" }],
  ]) {
    it(`${tool}, with the path still whole`, () => {
      const text = approvalSummary({ tool, effect: "outward", fields });
      assert.ok(text.includes(path));
      for (const k of ["email", "role", "expiration"]) if (k in fields) assert.ok(text.indexOf(`\n${k}: ${fields[k]}`) > 0 && text.indexOf(`\n${k}: `) < text.indexOf("\npath: "), k);
    });
  }
});

describe("bulk plan: an entry whose name could not be verified", () => {
  it("is not accepted as a source under its placeholder path", async () => {
    const svc = { list: async () => [{ path: "/my-files/[unnamed]", name: "[unnamed]", uid: "u1", nameUnavailable: true }] };
    const plan = planBulkTrash(["/my-files/[unnamed]"], await loadListing(svc, ["/my-files"]));
    assert.equal(plan.problems.length, 1);
  });
});
