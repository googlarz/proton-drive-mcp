// Hardening release: permanent delete stays inside the trash, model-mode empty trash lists first, and the untested-CLI warning
// reaches drive_auth_status. Everything runs against the fake CLI.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";

import { validateRemotePath, validateTrashPath, stripTrailingSlashes } from "../dist/utils/validation.js";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { flagProblem } from "../dist/cli.js";
import { walkTree, invalidatePath } from "../dist/services/walk.js";
import { planCleanup } from "../dist/services/cleanup.js";
import { describeOperation } from "../dist/utils/describeOperation.js";
import { DriveService } from "../dist/services/drive.js";
import { timeoutFor } from "../dist/utils/subprocess.js";
import { pathToFileURL } from "node:url";
import { makeSandbox, fakeEnv, nonVersionCalls, readArgvLog, startServer, DIST_CLI, ROOT } from "./helpers/mcp-client.mjs";
import { withServer, text } from "./helpers/approval-harness.mjs";

const INSIDE = [
  "/trash/a.txt", "/photos-trash/p.jpg", "/trash/a\\/b", "/trash/x\\", "/trash/x\\/", "/photos-trash/a\\/b\\/", "/trash/..hidden",
  "/trash/trailing space ", "/photos-trash/IMG 1.jpg",
];
const OUTSIDE = [
  "/trash/folder/file.txt", "/photos-trash/folder/p.jpg", "/trash/a\\/b/c", "/trash/x\\//y",
  "/trash", "/trash/", "/trash//", "/photos-trash", "/photos-trash/", "/trashfoo", "/trashfoo/x", "/trash-old/x", "/photos-trashx/x",
  "//trash/x", "/trash//x", "/trash/x//y", "trash/x", "./trash/x", "photos-trash/x", "/Trash/x", " /trash/x",
  "/my-files/x", "/my-files/trash/x", "/photos/p.jpg", "/albums/Trip", "/", "",
  "/trash/..", "/trash/../my-files/x", "/trash/x/../../my-files/y", "/trash/./x", "/my-files/../trash/x", "/photos-trash/..",
];
const REFUSED = /only accepts one item directly under \/trash\/ or \/photos-trash\/|must not contain '\.' or '\.\.'|must be absolute|must not be empty/;

describe("permanent delete: only items inside the trash", () => {
  it("accepts one item directly under /trash/ or /photos-trash/", () => {
    for (const p of INSIDE) assert.equal(validateTrashPath(p), p, p);
    assert.equal(validateTrashPath("/trash/folder/"), "/trash/folder");
  });

  it("refuses everything else", () => {
    for (const p of OUTSIDE) assert.throws(() => validateTrashPath(p), REFUSED, JSON.stringify(p));
    for (const p of [undefined, null, 1, ["/trash/x"]]) assert.throws(() => validateTrashPath(p), /path/, String(p));
  });

  it("DriveService.delete runs no CLI command for a path outside the trash, even with a uid", async () => {
    const calls = [];
    const drive = new DriveService(async (args) => { calls.push(args); return []; });
    for (const p of OUTSIDE) {
      await assert.rejects(drive.delete(p), REFUSED, JSON.stringify(p));
      await assert.rejects(drive.delete(p, "u1"), REFUSED, JSON.stringify(p));
    }
    assert.deepEqual(calls, []);
  });

  it("a uid whose listed name leads out of the trash is not deleted", async () => {
    for (const name of ["..", "."]) {
      const calls = [];
      const drive = new DriveService(async (args) => { calls.push(args); return [{ name, uid: "u1", type: "folder" }]; });
      await assert.rejects(drive.delete(undefined, "u1"), REFUSED, name);
      assert.deepEqual(calls.filter((a) => a[1] !== "list"), []);
    }
  });

  it("a trash item can still be deleted by path and by uid", async () => {
    const calls = [];
    const drive = new DriveService(async (args) => { calls.push(args); return args[1] === "list" ? [{ name: "a/b", uid: "u1", type: "file" }] : []; });
    await drive.delete(undefined, "u1");
    assert.deepEqual(calls.at(-1), ["filesystem", "delete", "/trash/a\\/b"]);
    await drive.delete("/trash/a\\/b");
    assert.deepEqual(calls.at(-1), ["filesystem", "delete", "/trash/a\\/b"]);
  });

  it("an escaped trailing slash belongs to the name; only unescaped ones are stripped", () => {
    for (const [given, kept] of [["/trash/x\\/", "/trash/x\\/"], ["/trash/x\\///", "/trash/x\\/"], ["/my-files/x\\/", "/my-files/x\\/"], ["/my-files/a//", "/my-files/a"], ["/trash/x\\", "/trash/x\\"]]) {
      assert.equal(validateRemotePath(given), kept, given);
    }
  });

  // "x/" and "x\" are different items: neither may be taken for the other.
  const SIBLINGS = [{ name: "x/", uid: "slash", type: "folder" }, { name: "x\\", uid: "backslash", type: "folder" }];
  const service = (listing) => {
    const calls = [];
    return { calls, drive: new DriveService(async (args) => { calls.push(args); return args[1] === "list" ? listing : []; }) };
  };

  for (const root of ["trash", "photos-trash"]) {
    it(`/${root}: a name ending in a slash or a backslash is deleted as itself`, async () => {
      for (const name of ["x\\/", "x\\"]) {
        const { calls, drive } = service(SIBLINGS);
        await drive.delete(`/${root}/${name}`);
        assert.deepEqual(calls.map((c) => c.slice(0, 3)), [["filesystem", "list", `/${root}`], ["filesystem", "delete", `/${root}/${name}`]]);
      }
    });

    it(`/${root}: duplicates are refused for every name, however the path is written`, async () => {
      for (const [name, path] of [["x\\", `/${root}/x\\`], ["x/", `/${root}/x\\/`], ["x/", `/${root}/x\\//`], ["a.txt", `/${root}/a.txt/`], ["a\\b", `/${root}/a\\b`]]) {
        const { calls, drive } = service([{ name, uid: "u1", type: "file" }, { name, uid: "u2", type: "file" }]);
        await assert.rejects(drive.delete(path), /2 trashed items share the path/, path);
        assert.deepEqual(calls.filter((c) => c[1] !== "list"), [], path);
      }
    });
  }

  it("by uid, a name ending in an escaped slash does not turn into its sibling", async () => {
    for (const [uid, path] of [["slash", "/trash/x\\/"], ["backslash", "/trash/x\\"]]) {
      const { calls, drive } = service(SIBLINGS);
      await drive.delete(undefined, uid);
      assert.deepEqual(calls.at(-1), ["filesystem", "delete", path]);
      await drive.delete(path, uid);
      assert.deepEqual(calls.at(-1), ["filesystem", "delete", path]);
    }
  });

  it("drive_delete passes an escaped trailing slash through to the CLI", () =>
    withServer({ approval: "model", caps: {}, env: { FAKE_STDOUT: JSON.stringify(SIBLINGS) } }, async (ctx) => {
      for (const args of [{ path: "/trash/x\\/" }, { uid: "slash" }]) {
        const r = await ctx.call("drive_delete", { ...args, confirmed: true });
        assert.ok(!r.isError, text(r));
        assert.deepEqual(nonVersionCalls(ctx.sb.argvLog).at(-1).slice(0, 3), ["filesystem", "delete", "/trash/x\\/"]);
      }
    }));

  it("by uid, a name with a control character: says what to do instead, deletes nothing", async () => {
    for (const name of ["a\tb", "a\nb", "a b"]) {
      const { calls, drive } = service([{ name, uid: "u1", type: "file" }]);
      await assert.rejects(drive.delete(undefined, "u1"), (e) => /uid u1 has a tab, line break or other control character/.test(e.message)
        && /Proton Drive web or desktop app/.test(e.message) && /drive_empty_trash/.test(e.message) && !e.message.includes(name));
      assert.deepEqual(calls.filter((c) => c[1] !== "list"), []);
    }
  });

  // Nobody is asked about a path that can never be deleted, in any mode, whatever `confirmed` says.
  for (const approval of ["human", "strict", "model"]) {
    for (const confirmed of [true, false, undefined]) {
      it(`${approval} mode, confirmed=${confirmed}: refused before any question or CLI call`, () =>
        withServer({ approval, replies: () => ({ action: "accept", content: { approve: true } }) }, async (ctx) => {
          for (const path of ["/my-files/a.txt", "/trash", "/trashfoo/a", "/trash//a"]) {
            const r = await ctx.call("drive_delete", { path, ...(confirmed === undefined ? {} : { confirmed }) });
            assert.equal(r.isError, true);
            assert.match(text(r), REFUSED, path);
          }
          assert.equal(ctx.asked, 0);
          assert.deepEqual(nonVersionCalls(ctx.sb.argvLog), []);
          assert.equal(ctx.lastAudit().outcome, "error");
        }));
    }
  }

  it("model mode after a decline: a path outside the trash is still refused without asking again", () =>
    withServer({ approval: "model", replies: [{ action: "decline" }] }, async (ctx) => {
      await ctx.call("drive_delete", { path: "/trash/a.txt", confirmed: false });
      assert.equal(ctx.asked, 1);
      const r = await ctx.call("drive_delete", { path: "/my-files/a.txt", confirmed: true });
      assert.match(text(r), REFUSED);
      assert.equal(ctx.asked, 1);
      assert.equal(ctx.changes().length, 0);
    }));

  const runCli = (args) => {
    const sb = makeSandbox();
    return new Promise((resolve) => {
      execFile(process.execPath, [DIST_CLI, ...args], { env: fakeEnv("json", sb), timeout: 20_000 }, (err, stdout, stderr) => {
        const calls = nonVersionCalls(sb.argvLog);
        const allCalls = readArgvLog(sb.argvLog);
        sb.cleanup();
        resolve({ code: err ? err.code : 0, stdout, stderr, calls, allCalls });
      });
    });
  };

  it("terminal CLI: refused with or without --confirm", async () => {
    for (const args of [["delete", "/my-files/a.txt"], ["delete", "/my-files/a.txt", "--confirm"], ["delete", "/trashfoo/a", "--uid", "u1", "--confirm"]]) {
      const r = await runCli(args);
      assert.notEqual(r.code, 0);
      assert.match(r.stderr, REFUSED);
      assert.doesNotMatch(r.stderr, /Pass --confirm/);
      assert.deepEqual(r.calls, []);
    }
  });

  it("terminal CLI: --flag=value is refused before any CLI call, without repeating the value", async () => {
    for (const args of [
      ["share", "set-url", "/my-files/a", "--password=s3cretValue", "--confirm"],
      ["share", "set-url", "/my-files/a", "--expiration=s3cretValue", "--confirm"],
      ["share", "set-url", "/my-files/a", "--role=s3cretValue"],
      ["share", "invite", "/my-files/a", "someone@example.com", "--message=s3cretValue", "--confirm"],
      ["delete", "/trash/a", "--uid=s3cretValue", "--confirm"],
      ["trash", "empty", "--confirm=s3cretValue"],
    ]) {
      const r = await runCli(args);
      assert.notEqual(r.code, 0, args.join(" "));
      assert.match(r.stderr, /--flag=value form, which is not supported/);
      assert.doesNotMatch(r.stderr + r.stdout, /s3cretValue/);
      assert.deepEqual(r.calls, []);
    }
  });

  it("terminal CLI: an empty value is refused, not dropped", async () => {
    for (const flag of ["--password", "--expiration", "--role"]) {
      const r = await runCli(["share", "set-url", "/my-files/a", flag, ""]);
      assert.notEqual(r.code, 0, flag);
      assert.match(r.stderr, new RegExp(`${flag} requires a value`));
      assert.deepEqual(r.calls, []);
    }
  });

  it("terminal CLI: a separate value, '=' included, still reaches the CLI", async () => {
    const r = await runCli(["share", "set-url", "/my-files/a", "--role", "viewer", "--password", "a=b"]);
    assert.equal(r.code, 0, r.stderr);
    const sent = r.calls.at(-1);
    assert.equal(sent[sent.indexOf("--password") + 1], "a=b");
  });

  it("terminal CLI: unknown and look-alike flags are refused before any CLI call, without repeating them", async () => {
    for (const args of [
      ["share", "set-url", "/my-files/a", "--pasword", "s3cretValue"],
      ["share", "set-url", "/my-files/a", "-password", "s3cretValue"],
      ["share", "set-url", "/my-files/a", "-ps3cretValue"],
      ["share", "set-url", "/my-files/a", "\u2013password", "s3cretValue"],
      ["share", "set-url", "/my-files/a", "\u2014password", "s3cretValue"],
      ["share", "set-url", "/my-files/a", "--password", "pw", "--confirm"],
      ["share", "set-url", "/my-files/a", "--Password", "s3cretValue"],
      ["trash", "empty", "--confirm", "--dry-run"],
      ["trash", "/my-files/a", "--s3cretValue"],
      ["delete", "/trash/a", "--confrim"],
      ["delete", "/trash/a", "--confirm", "-s3cretValue"],
      ["bulk-trash", "/my-files/a", "--yes"],
      ["restore", "/trash/a", "--confirm"],
      ["list", "/my-files", "--refresh"],
      ["upload", "./x", "/my-files", "--file-conflicts", "replace"],
      ["--confirm", "trash", "empty"],
      ["-s3cretValue", "list", "/my-files"],
      ["doctor", "--help"],
    ]) {
      const r = await runCli(args);
      assert.notEqual(r.code, 0, args.join(" "));
      assert.match(r.stderr, /is not a flag of|must come before its flags/, args.join(" "));
      assert.doesNotMatch(r.stderr + r.stdout, /s3cretValue/);
      assert.deepEqual(r.allCalls, [], args.join(" "));
    }
  });

  // Words before the first placeholder are the command; every --flag in its block of the help text must be accepted.
  it("terminal CLI: every flag in the help text is accepted by its command", async () => {
    const help = (await runCli(["--help"])).stdout;
    const body = help.slice(help.indexOf("Commands:") + "Commands:".length, help.indexOf("\nFlags:"));
    const blocks = [];
    for (const line of body.split("\n")) {
      if (/^  \S/.test(line)) blocks.push(line.trim());
      else if (blocks.length) blocks[blocks.length - 1] += ` ${line.trim()}`;
    }
    let checked = 0;
    for (const block of blocks) {
      const words = [];
      for (const w of block.split(/\s+/).slice(0, 2)) { if (!/^[a-z][a-z-]*$/.test(w)) break; words.push(w); }
      // `delete <path>|--uid <uid> --confirm`: the flags may follow the placeholder directly.
      const flags = block.match(/--[a-z][a-z0-9-]*/g) ?? [];
      for (const flag of flags) {
        assert.equal(flagProblem([...words, flag]), undefined, `${words.join(" ")} ${flag}`);
        // "v" is an extra argument after a flag that takes no value; only the flag itself is checked here.
        assert.doesNotMatch(flagProblem([...words, "/x", flag, "v", "--json"]) ?? "", /is not a flag/, `${words.join(" ")} /x ${flag}`);
        checked++;
      }
    }
    assert.ok(blocks.length > 40 && checked > 60, `${blocks.length} commands, ${checked} flags`);
  });

  it("terminal CLI: every example in the README is accepted", () => {
    const examples = readFileSync(join(ROOT, "README.md"), "utf8").split("\n")
      .map((l) => l.trim()).filter((l) => l.startsWith("proton-drive-cli "))
      // Split as a shell would: a quoted string or $(...) is part of one argument.
      .map((l) => l.replace(/\s+[#|]\s.*$/, "").replace(/[[\]]/g, " ").match(/(?:"[^"]*"|\$\([^)]*\)|[^\s"])+/g).slice(1));
    assert.ok(examples.length > 20, String(examples.length));
    for (const args of examples) assert.equal(flagProblem(args), undefined, args.join(" "));
  });

  it("terminal CLI: values and positionals that only resemble flags are left alone", () => {
    for (const args of [
      ["search", "/my-files", "--query", "-draft"], ["share", "set-url", "/my-files/a", "--password", "a=b"],
      ["share", "invite", "/my-files/a", "bob@pm.me", "viewer", "--message", "hi - there"], ["delete", "--uid", "-AbC_1~x", "--confirm"],
      ["restore", "--uid", "-AbC_1~x"], ["rename", "/my-files/a - b", "c-d"], ["move", "/my-files/\u2013 old", "/my-files/new"],
      ["album", "create", "2026 \u2013 Summer"], ["approve", "K7Q2-M9XD"], ["undo", "--confirm", "K7Q2-M9XD"],
      ["bulk-move", "/my-files/B", "/my-files/a", "--confirm"], ["--json", "list", "/my-files"], ["--help"], ["-h"], [],
    ]) assert.equal(flagProblem(args), undefined, args.join(" "));
  });

  it("terminal CLI: an extra argument is refused before any CLI call, without repeating it", async () => {
    for (const args of [
      ["share", "set-url", "/my-files/a", "password", "s3cretValue"],
      ["share", "set-url", "/my-files/a", "--role", "viewer", "s3cretValue"],
      ["share", "set-url", "/my-files/a", ""],
      ["share", "invite", "/my-files/a", "bob@pm.me", "viewer", "s3cretValue"],
      ["share", "remove-all", "/my-files/a", "s3cretValue", "--confirm"],
      ["delete", "/trash/a", "s3cretValue", "--confirm"],
      ["delete", "--uid", "u1", "/trash/a", "s3cretValue", "--confirm"],
      ["trash", "/my-files/a", "s3cretValue"],
      ["trash", "empty", "s3cretValue", "--confirm"],
      ["trash", "list", "s3cretValue"],
      ["restore", "/trash/a", "s3cretValue"],
      ["tree", "--refresh", "/my-files", "s3cretValue"],
      ["list", "/my-files", "s3cretValue"],
      ["upload", "./x", "/my-files", "s3cretValue"],
      ["move", "/my-files/a", "/my-files/b", "s3cretValue"],
      ["undo", "K7Q2-M9XD", "s3cretValue", "--confirm"],
      ["auth", "logout", "s3cretValue"],
      ["album", "delete", "/albums/a", "s3cretValue", "--confirm"],
      ["photo", "timeline", "s3cretValue"],
      ["index", "clear", "s3cretValue"],
      ["approvals", "s3cretValue"],
      ["init", "s3cretValue", "--write"],
    ]) {
      const r = await runCli(args);
      assert.notEqual(r.code, 0, args.join(" "));
      assert.match(r.stderr, /is one too many/, args.join(" "));
      assert.doesNotMatch(r.stderr + r.stdout, /s3cretValue/);
      assert.deepEqual(r.allCalls, [], args.join(" "));
    }
  });

  // Each command's argument count in the help text must pass; one more must not, unless it takes a list.
  it("terminal CLI: the argument count of every command in the help text is enforced", async () => {
    const help = (await runCli(["--help"])).stdout;
    let checked = 0;
    for (const line of help.slice(help.indexOf("Commands:"), help.indexOf("\nFlags:")).split("\n")) {
      if (!/^  \S/.test(line)) continue;
      const usage = line.trim().split(/ {2,}|(?<=\]) (?=[A-Z])/)[0].replace(/\|--uid <uid>/, "").replace(/\[--[^\]]*\]|--\S+/g, "");
      const parts = usage.split(/\s+/).filter(Boolean);
      const words = parts.filter((w) => /^[a-z][a-z-]*$/.test(w));
      const given = [...words, ...parts.slice(words.length).map(() => "/x")];
      assert.equal(flagProblem(given), undefined, line);
      const extra = flagProblem([...given, "/y"]);
      if (usage.includes("...")) assert.equal(extra, undefined, line);
      else assert.match(extra ?? "", /is one too many/, line);
      checked++;
    }
    assert.ok(checked > 45, String(checked));
  });

  it("terminal CLI: flags before the arguments do not change what the command acts on", async () => {
    const sent = async (args) => {
      const r = await runCli(args);
      assert.equal(r.code, 0, `${args.join(" ")}: ${r.stderr}`);
      return r.calls;
    };
    for (const [misordered, ordered] of [
      [["tree", "--refresh", "/my-files/a"], ["tree", "/my-files/a", "--refresh"]],
      [["search", "--query", "-draft", "/my-files/a"], ["search", "/my-files/a", "--query", "-draft"]],
      [["usage", "--top", "3", "/my-files/a"], ["usage", "/my-files/a", "--top", "3"]],
      [["share", "set-url", "--role", "viewer", "--password", "pw", "/my-files/a"], ["share", "set-url", "/my-files/a", "--role", "viewer", "--password", "pw"]],
      [["delete", "--confirm", "/trash/old.txt"], ["delete", "/trash/old.txt", "--confirm"]],
      [["share", "remove-all", "--confirm", "/my-files/a"], ["share", "remove-all", "/my-files/a", "--confirm"]],
      [["copy", "--name", "b", "/my-files/a", "/my-files/d"], ["copy", "/my-files/a", "/my-files/d", "--name", "b"]],
    ]) assert.deepEqual(await sent(misordered), await sent(ordered), misordered.join(" "));
  });

  it("terminal CLI: delete --uid before the path keeps the path cross-check", async () => {
    // The path is checked: one outside the trash is refused, not ignored in favour of the uid.
    const r = await runCli(["delete", "--uid", "u1", "/my-files/a", "--confirm"]);
    assert.notEqual(r.code, 0);
    assert.deepEqual(r.calls, []);
  });

  it("terminal CLI: an empty value before the path is still reported as a missing value", async () => {
    const r = await runCli(["share", "set-url", "--password", "", "/my-files/a"]);
    assert.notEqual(r.code, 0);
    assert.match(r.stderr, /--password requires a value/);
    assert.deepEqual(r.calls, []);
  });

  it("terminal CLI: a trash path is still deleted with --confirm", async () => {
    const r = await runCli(["delete", "/trash/old.txt", "--confirm"]);
    assert.equal(r.code, 0, r.stderr);
    assert.deepEqual(r.calls.at(-1).slice(0, 3), ["filesystem", "delete", "/trash/old.txt"]);
  });
});

describe("model mode: drive_empty_trash lists what it deletes", () => {
  const EMPTY = ["drive_empty_trash", { confirmed: true }];
  const THREE = JSON.stringify(["a", "b", "c"].map((n, i) => ({ name: n, uid: `u${i}`, type: "file" })));
  // A client without elicitation: confirmed=true is all that stands for the approval.
  const run = (env, fn) => withServer({ approval: "model", caps: {}, env }, fn);

  it("lists first, returns the count and records it with a digest", async () => {
    const digests = [];
    for (const payload of [THREE, JSON.stringify([{ name: "z", uid: "u9", type: "file" }])]) {
      await run({ FAKE_STDOUT: payload }, async (ctx) => {
        const r = await ctx.call(...EMPTY);
        assert.ok(!r.isError, text(r));
        const count = JSON.parse(payload).length;
        assert.equal(JSON.parse(text(r)).itemCount, count);
        assert.deepEqual(nonVersionCalls(ctx.sb.argvLog).map((a) => a.slice(0, 2)), [["filesystem", "list"], ["filesystem", "empty-trash"]]);
        const { approval } = ctx.lastAudit();
        assert.equal(approval.channel, "model");
        assert.equal(approval.items, count);
        assert.match(approval.op, /^[0-9a-f]{16}$/);
        digests.push(approval.op);
      });
    }
    assert.notEqual(digests[0], digests[1], "the digest depends on the listed items");
  });

  // zero-width characters are shown escaped (6 columns each), so the listing stays small while the full record does not
  const HUGE = JSON.stringify(Array.from({ length: 70 }, (_, i) => ({ name: `${"\u200b".repeat(250)}-${i}`, uid: `u${i}`, type: "file" })));
  it("a trash too large to show a person is still emptied: nobody is shown a list in this mode", () =>
    run({ FAKE_STDOUT: HUGE }, async (ctx) => {
      const r = await ctx.call(...EMPTY);
      assert.ok(!r.isError, text(r));
      assert.equal(JSON.parse(text(r)).itemCount, 70);
      assert.equal(ctx.changes().length, 1);
    }));

  it("an empty trash: says so, nothing is run", () => run({ FAKE_STDOUT: "[]" }, async (ctx) => {
    assert.match(text(await ctx.call(...EMPTY)), /already empty/);
    assert.equal(ctx.changes().length, 0);
  }));

  for (const [label, fakeMode, env] of [["fails", "fail-stderr", {}], ["returns no output", "json", { FAKE_STDOUT: "" }], ["is unreadable", "json", { FAKE_STDOUT: "garbage" }]]) {
    it(`a listing that ${label}: nothing is deleted`, () => withServer({ approval: "model", caps: {}, fakeMode, env }, async (ctx) => {
      const r = await ctx.call(...EMPTY);
      assert.equal(r.isError, true, text(r));
      assert.equal(ctx.changes().length, 0);
      assert.equal(ctx.lastAudit().outcome, "error");
    }));
  }
});

describe("permanent delete: the trash listing must show exactly the item", () => {
  const NOT_SHOWN = [["no output", null], ["an empty listing", []], ["a listing without the item", [{ name: "other", uid: "u2", type: "file" }]]];
  for (const [label, listing] of NOT_SHOWN) {
    for (const root of ["trash", "photos-trash"]) {
      it(`/${root}, ${label}: nothing is deleted`, async () => {
        const calls = [];
        const drive = new DriveService(async (args) => { calls.push(args); return listing; });
        await assert.rejects(drive.delete(`/${root}/a.txt`), new RegExp(`listing of /${root} does not show /${root}/a\\.txt.*Nothing was deleted`));
        await assert.rejects(drive.delete(undefined, "u1"), /No item with uid u1/);
        assert.deepEqual(calls.filter((c) => c[1] !== "list"), []);
      });
    }
    it(`restore by path, ${label}: still sent to the CLI (it can be undone)`, async () => {
      const calls = [];
      const drive = new DriveService(async (args) => { calls.push(args); return args[1] === "list" ? listing : null; });
      await drive.restore("/trash/a.txt");
      assert.deepEqual(calls.at(-1), ["filesystem", "restore", "/trash/a.txt"]);
    });
  }

  it("drive_delete reports the refusal and runs no delete", () =>
    withServer({ approval: "model", caps: {}, env: { FAKE_STDOUT: "[]" } }, async (ctx) => {
      const r = await ctx.call("drive_delete", { path: "/trash/a.txt", confirmed: true });
      assert.equal(r.isError, true);
      assert.match(text(r), /does not show \/trash\/a\.txt.*Nothing was deleted/);
      assert.equal(ctx.changes().length, 0);
    }));
});

describe("drive_empty_trash time limit", () => {
  const HOOK = pathToFileURL(join(ROOT, "test", "helpers", "log-empty-trash.mjs")).href;
  const ONE = JSON.stringify([{ name: "big folder", uid: "u1", type: "folder" }]);
  const accept = () => ({ action: "accept", content: { approve: true } });
  for (const [label, options, args] of [
    ["confirmed=true", { caps: {} }, { confirmed: true }],
    ["the user asked by the client", { replies: accept }, {}],
  ]) {
    it(`model mode, ${label}: at least 10 minutes, however few items are listed`, async () => {
      const sb = makeSandbox();
      const log = join(sb.dir, "empty-trash.log");
      try {
        await withServer({ approval: "model", ...options, env: { FAKE_STDOUT: ONE, NODE_OPTIONS: `--import ${HOOK}`, TEST_EMPTY_TRASH_LOG: log } }, async (ctx) => {
          const r = await ctx.call("drive_empty_trash", args);
          assert.ok(!r.isError, text(r));
        });
        const items = JSON.parse(readFileSync(log, "utf8").trim()) ?? undefined;
        assert.ok(timeoutFor(["filesystem", "empty-trash"], { items }) >= 600_000, `items=${items}`);
      } finally { sb.cleanup(); }
    });
  }
});

describe("drive_auth_status: untested CLI version warning", () => {
  async function status(env = {}, mode = "json") {
    const sb = makeSandbox();
    const c = await startServer(mode, sb, env);
    try { return await c.call("drive_auth_status", {}, { timeoutMs: 20_000 }); }
    finally { await c.close(); sb.cleanup(); }
  }

  it("a tested version: no warning", async () => {
    const r = await status();
    assert.equal(r.data.authenticated, true);
    assert.equal("cliVersionWarning" in r.data, false);
  });

  it("an untested version: the warning is in the result", async () => {
    const r = await status({ FAKE_CLI_VERSION: "Proton Drive CLI cli-drive@1.4.0+abc\n" });
    assert.equal(r.data.authenticated, true);
    assert.match(r.data.cliVersionWarning, /CLI 1\.4\.x found\. Tested with/);
  });

  it("an unreadable version: the warning says so", async () => {
    const r = await status({ FAKE_CLI_VERSION: "garbage\n" });
    assert.match(r.data.cliVersionWarning, /Could not read the proton-drive CLI version/);
  });

  it("signed out: still reports the warning with the sign-in hint", async () => {
    const r = await status({ FAKE_CLI_VERSION: "garbage\n" }, "auth-fail");
    assert.equal(r.data.authenticated, false);
    assert.match(r.data.signInHint, /auth login/);
    assert.match(r.data.cliVersionWarning, /Could not read/);
  });

  for (const how of ["fail", "hang"]) {
    it(`a version check that ${how}s does not break the status`, async () => {
      const r = await status({ FAKE_VERSION_BROKEN: how });
      assert.equal(r.isError, false, r.text);
      assert.equal(r.data.authenticated, true);
      assert.equal("cliVersionWarning" in r.data, false);
    });
  }
});

// "x/" and "x\" are siblings; "/my-files/x\/" must never be shortened to "/my-files/x\".
describe("an escaped trailing slash survives every place that strips slashes", () => {
  const SLASH = "/my-files/x\\/", BACKSLASH = "/my-files/x\\";

  it("the helper keeps it and drops only unescaped slashes", () => {
    for (const [given, kept] of [[SLASH, SLASH], [`${SLASH}//`, SLASH], [BACKSLASH, BACKSLASH], ["/a//", "/a"], ["/", "/"], ["//", "/"], ["", ""]]) {
      assert.equal(stripTrailingSlashes(given), kept, JSON.stringify(given));
    }
  });

  it("a walk lists the folder that was asked for", async () => {
    for (const root of [SLASH, `${SLASH}/`]) {
      const calls = [];
      const drive = new DriveService(async (args) => { calls.push(args); return []; });
      invalidatePath("/");
      await walkTree(drive, root, { refresh: true });
      assert.equal(calls.find((c) => c[1] === "list")[2], SLASH);
    }
  });

  it("cleanup plans only inside that folder, not inside its sibling", () => {
    const node = (type, path, uid) => ({ type, path, uid, parentUid: "p", isShared: false, isSharedByUrl: false });
    const file = (path, uid, sha1) => ({ ...node("file", path, uid), size: 5000, sha1, mtime: "2024-01-01T00:00:00.000Z" });
    const inSlash = [file(`${SLASH}/a`, "1", "a".repeat(40)), file(`${SLASH}/b`, "2", "a".repeat(40))];
    const inSibling = [file(`${BACKSLASH}/c`, "3", "b".repeat(40)), file(`${BACKSLASH}/d`, "4", "b".repeat(40))];
    const plan = planCleanup({
      nodes: [node("folder", SLASH, "s"), node("folder", BACKSLASH, "k"), ...inSlash, ...inSibling],
      rootPath: SLASH, fixes: ["duplicates"], trashNames: new Map(), complete: true, rootShared: false,
    });
    assert.equal(plan.ok, true, plan.reason);
    assert.equal(plan.items.length, 1);
    assert.ok(plan.items[0].path.startsWith(`${SLASH}/`), plan.items[0].path);
  });

  it("the approval sentence names the item, not its sibling", () => {
    const sentence = (path) => describeOperation({ tool: "drive_delete", effect: "irreversible", fields: { path } }).split("\n")[0];
    assert.notEqual(sentence("/trash/x\\/"), sentence("/trash/x\\"));
  });
});
