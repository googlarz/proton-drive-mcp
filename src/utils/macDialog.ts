// The native macOS approval dialog, for a client that cannot ask the user itself. Only osascript's answer to a dialog on the
// screen can approve: the program path and the script are constants, and everything shown is passed as an argument, so no
// file name or setting can change what runs. See THREAT_MODEL.md.
import { execFile, type ExecFileException, type ExecFileOptionsWithStringEncoding } from "node:child_process";

export const OSASCRIPT = "/usr/bin/osascript";
export const DIALOG_TITLE = "Proton Drive (via your AI assistant)";
// Plain dialog argv: 1 title, 2 seconds, 3 text (the richer script below takes a 4th: the name of the Allow button). The title comes first so the text can never be read as an osascript option.
// "Don't Allow" is the default and the cancel button: Return and Escape both refuse.
export const DIALOG_SCRIPT = [
  "on run argv",
  `set answer to display dialog (item 3 of argv) with title (item 1 of argv) buttons {"Don't Allow", "Allow"} default button "Don't Allow" cancel button "Don't Allow" with icon caution giving up after ((item 2 of argv) as integer)`,
  "return (button returned of answer) & tab & ((gave up of answer) as text)",
  "end run",
].join("\n");


// The richer dialog: the plain sentence as a heading, then EVERY field of the request in a list of fields (nothing is left out),
// a visible countdown, "Don't Allow" as the default button. Same argv as the plain script; the text is never evaluated.
// JXA (JavaScript for Automation) is part of macOS; if it cannot run, the plain dialog above is used instead.
export const RICH_DIALOG_SCRIPT = [
  "ObjC.import('Cocoa');",
  "function run(argv) {",
  "  const title = argv[0], total = parseInt(argv[1], 10), text = argv[2], verb = argv[3] || 'Allow';",
  "  const cut = text.indexOf('\\n\\n');",
  "  const head = cut < 0 ? text : text.slice(0, cut), body = cut < 0 ? '' : text.slice(cut + 2);",
  "  const lines = body.split('\\n');",
  "  const first = lines.shift() || '';",
  "  const eff = (/\\(([^()]*)\\)\\s*$/.exec(first) || [0, ''])[1];",
  "  const rows = [];",
  "  for (const l of lines) {",
  "    const m = /^(\\S[^:]*): ?(.*)$/.exec(l);",
  "    if (m && !l.startsWith(' ')) rows.push([m[1], m[2]]);",
  "    else if (rows.length) rows[rows.length - 1][1] += (rows[rows.length - 1][1] ? '\\n' : '') + l.trim().replace(/^- /, '\u2022 ');",
  "  }",
  "  const human = k => { const s = k.replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase(); return s.charAt(0).toUpperCase() + s.slice(1); };",
  "  const danger = /PERMANENT|DELETES|cannot be undone/.test(eff), outward = /other people|outside/.test(eff);",
  "  const color = danger ? $.NSColor.systemRedColor : outward ? $.NSColor.systemOrangeColor : $.NSColor.systemBlueColor;",
  "  const app = $.NSApplication.sharedApplication;",
  "  app.setActivationPolicy($.NSApplicationActivationPolicyAccessory);",
  "  const W = 540, PAD = 24;",
  "  const label = (t, size, weight, c, maxW) => {",
  "    const f = $.NSTextField.wrappingLabelWithString(t);",
  "    f.font = $.NSFont.systemFontOfSizeWeight(size, weight);",
  "    if (c) f.textColor = c;",
  "    f.selectable = true; f.preferredMaxLayoutWidth = maxW; f.lineBreakMode = 0; f.translatesAutoresizingMaskIntoConstraints = false; f.widthAnchor.constraintLessThanOrEqualToConstant(maxW).active = true;",
  "    return f;",
  "  };",
  "  const box = (views, orient, spacing, insets, fill, radius) => {",
  "    const s = $.NSStackView.stackViewWithViews($(views));",
  "    s.orientation = orient; s.spacing = spacing; s.alignment = orient === 1 ? 1 : 12; // leading / centerY",
  "    s.edgeInsets = { top: insets[0], left: insets[1], bottom: insets[2], right: insets[3] };",
  "    if (fill) { s.wantsLayer = true; s.layer.backgroundColor = fill.CGColor; s.layer.cornerRadius = radius; }",
  "    return s;",
  "  };",
  "  // Header: tinted round badge with a symbol, then the plain sentence.",
  "  const sym = danger ? 'exclamationmark.triangle.fill' : outward ? 'person.2.fill' : 'checkmark.shield.fill';",
  "  const iv = $.NSImageView.imageViewWithImage($.NSImage.imageWithSystemSymbolNameAccessibilityDescription(sym, $()));",
  "  iv.symbolConfiguration = $.NSImageSymbolConfiguration.configurationWithPointSizeWeight(22, 5);",
  "  iv.contentTintColor = color;",
  "  const badge = $.NSView.alloc.init; badge.wantsLayer = true;",
  "  badge.layer.backgroundColor = color.colorWithAlphaComponent(0.15).CGColor; badge.layer.cornerRadius = 24;",
  "  badge.translatesAutoresizingMaskIntoConstraints = false;",
  "  badge.widthAnchor.constraintEqualToConstant(48).active = true; badge.heightAnchor.constraintEqualToConstant(48).active = true;",
  "  iv.translatesAutoresizingMaskIntoConstraints = false; badge.addSubview(iv);",
  "  iv.centerXAnchor.constraintEqualToAnchor(badge.centerXAnchor).active = true; iv.centerYAnchor.constraintEqualToAnchor(badge.centerYAnchor).active = true;",
  "  const header = box([badge, label(head, 17, 0.3, null, W - 2 * PAD - 48 - 14)], 0, 14, [0, 0, 0, 0]);",
  "  header.alignment = 3; // top",
  "  const tool = (/^([A-Za-z0-9_]+):/.exec(first) || [0, ''])[1];",
  "  const content = [];",
  "  if (tool) { const c = $.NSTextField.labelWithString('Proton Drive \\u00b7 ' + tool); c.font = $.NSFont.systemFontOfSize(11.5); c.textColor = $.NSColor.tertiaryLabelColor; content.push(c); }",
  "  content.push(header);",
  "  if (eff) {",
  "    const txt = eff.charAt(0).toUpperCase() + eff.slice(1);",
  "    content.push(box([label(txt, 12.5, 0.4, color, W - 2 * PAD - 24)], 1, 0, [8, 12, 8, 12], color.colorWithAlphaComponent(0.12), 8));",
  "  }",
  "  if (rows.length) {",
  "    const keys = rows.map(r => { const k = $.NSTextField.labelWithString(human(r[0])); k.textColor = $.NSColor.secondaryLabelColor; k.font = $.NSFont.systemFontOfSize(12.5); return k; });",
  "    const keyW = Math.ceil(Math.max.apply(null, keys.map(k => k.fittingSize.width)));",
  "    const valW = W - 2 * PAD - 32 - keyW - 16 - 2;",
  "    const grid = $.NSGridView.gridViewWithViews($(rows.map((r, i) => {",
  "      const weak = /^(expiration|password)$/.test(r[0]) && /^(none|not set)$/.test(r[1]);",
  "      return $([keys[i], label(r[1], 13.5, weak ? 0.4 : 0, weak ? $.NSColor.systemOrangeColor : null, valW)]);",
  "    })));",
  "    grid.columnSpacing = 16; grid.rowSpacing = 9;",
  "    grid.columnAtIndex(0).xPlacement = $.NSGridCellPlacementLeading; grid.columnAtIndex(1).xPlacement = $.NSGridCellPlacementLeading;",
  "    for (let i = 0; i < rows.length; i++) grid.rowAtIndex(i).yPlacement = $.NSGridCellPlacementFirstBaseline;",
  "    const inner = grid;",
  "    content.push(box([inner], 1, 0, [14, 16, 14, 16], $.NSColor.quaternaryLabelColor, 10));",
  "  }",
  "  // Countdown: a thin bar that runs out, and the same time in words.",
  "  const bar = $.NSProgressIndicator.alloc.init; bar.indeterminate = false; bar.minValue = 0; bar.maxValue = total; bar.doubleValue = total;",
  "  bar.style = 0; bar.controlSize = 0; bar.translatesAutoresizingMaskIntoConstraints = false; bar.widthAnchor.constraintEqualToConstant(90).active = true;",
  "  const secs = $.NSTextField.labelWithString(total + ' s  '); secs.font = $.NSFont.monospacedDigitSystemFontOfSizeWeight(12, 0); secs.textColor = $.NSColor.secondaryLabelColor; secs.translatesAutoresizingMaskIntoConstraints = false; secs.widthAnchor.constraintEqualToConstant(40).active = true;",
  "    // Buttons: \"Don't Allow\" is the default (Return); the real action is named by what it does.",
  "  ObjC.registerSubclass({ name: 'PDAct', methods: {",
  "    'deny:': { types: ['void', ['id']], implementation: function () { app.stopModalWithCode(1000); } },",
  "    'allow:': { types: ['void', ['id']], implementation: function () { app.stopModalWithCode(1001); } },",
  "    'tick:': { types: ['void', ['id']], implementation: function () {",
  "      left -= 1; bar.doubleValue = Math.max(0, left); secs.stringValue = Math.max(0, left) + ' s';",
  "      if (left <= 0) { gaveUp = true; app.stopModalWithCode(-1); }",
  "    } },",
  "  } });",
  "  let left = total, gaveUp = false;",
  "  const act = $.PDAct.alloc.init;",
  "  const deny = $.NSButton.buttonWithTitleTargetAction(\"Don't Allow\", act, 'deny:'); deny.keyEquivalent = '\\r';",
  "  const ok = $.NSButton.buttonWithTitleTargetAction(verb, act, 'allow:');",
  "  ok.bezelStyle = 1;",
  "  if (danger) ok.hasDestructiveAction = true;",
  "  const esc = $.NSButton.buttonWithTitleTargetAction('', act, 'deny:'); esc.keyEquivalent = '\\u001b'; esc.bordered = false; esc.translatesAutoresizingMaskIntoConstraints = false;",
  "  esc.widthAnchor.constraintEqualToConstant(1).active = true; esc.heightAnchor.constraintEqualToConstant(1).active = true;",
  "  const spacer = $.NSView.alloc.init; spacer.setContentHuggingPriorityForOrientation(1, 0);",
  "  const foot = box([bar, secs, spacer, esc, ok, deny], 0, 10, [0, 0, 0, 0]);",
  "  content.push(foot);",
  "  const full = v => { v.translatesAutoresizingMaskIntoConstraints = false; v.widthAnchor.constraintEqualToConstant(W - 2 * PAD).active = true; };",
  "  content.forEach(full);",
  "  const root = box(content, 1, 16, [PAD, PAD, PAD, PAD]);",
  "  root.translatesAutoresizingMaskIntoConstraints = false;",
  "  root.widthAnchor.constraintEqualToConstant(W).active = true;",
  "  const win = $.NSWindow.alloc.initWithContentRectStyleMaskBackingDefer($.NSMakeRect(0, 0, W, 300), 1, 2, false);",
  "  win.title = title; win.titlebarAppearsTransparent = true; win.titleVisibility = 1;",
  "  win.contentView = root;",
  "  root.layoutSubtreeIfNeeded;",
  "  const need = root.fittingSize, room = $.NSScreen.mainScreen.visibleFrame.size.height - 60;",
  "  if (need.height > room) throw new Error('too tall for the screen');",
  "  win.setContentSize(need);",
  "  win.center; win.level = $.NSModalPanelWindowLevel;",
  "  win.defaultButtonCell = deny.cell;",
  "  const tm = $.NSTimer.timerWithTimeIntervalTargetSelectorUserInfoRepeats(1, act, 'tick:', $(), true);",
  "  $.NSRunLoop.currentRunLoop.addTimerForMode(tm, $.NSRunLoopCommonModes);",
  "  app.activateIgnoringOtherApps(true);",
  "  win.makeKeyAndOrderFront($());",
  "  const r = Number(app.runModalForWindow(win));",
  "  tm.invalidate; win.orderOut($());",
  "  const button = r === 1001 ? 'Allow' : r === 1000 ? \"Don't Allow\" : '';",
  "  return button + '\\t' + (gaveUp ? 'true' : 'false');",
  "}",
].join("\n");

/** "error" means the user could not be asked (no GUI session, osascript failed); "timeout" means our own backstop killed it. */
export type DialogAnswer = "accept" | "decline" | "gaveup" | "aborted" | "timeout" | "error";

export type DialogExec = (
  file: string,
  args: string[],
  options: ExecFileOptionsWithStringEncoding,
  callback: (error: ExecFileException | null, stdout: string, stderr: string) => void,
) => { kill(signal?: NodeJS.Signals): unknown };

export function nativeDialogEnabled(env: Record<string, string | undefined>, platform: NodeJS.Platform): boolean {
  return platform === "darwin" && !["0", "false", "off", "no"].includes((env.PROTON_DRIVE_DIALOG ?? "").trim().toLowerCase());
}

const MIN_SECONDS = 10;
/** Some clients give up on a tool call after about 60 s, so by default the dialog must be over before then. */
const CALL_BUDGET_MS = 45_000;
/** Less than this is too short to read a question: use the terminal route instead. */
const MIN_BUDGET_SECONDS = 20;

/**
 * How long the dialog may wait. PROTON_DRIVE_DIALOG_TIMEOUT (seconds, clamped to 10..110) when set to a number; otherwise
 * what is left of 45 s since the tool call started, or null when under 20 s are left (no dialog: use the terminal route).
 */
export function dialogTimeoutSeconds(env: Record<string, string | undefined>, elapsedMs = 0): number | null {
  const raw = (env.PROTON_DRIVE_DIALOG_TIMEOUT ?? "").trim();
  const n = Number(raw);
  if (raw !== "" && Number.isFinite(n)) return Math.min(110, Math.max(MIN_SECONDS, Math.round(n)));
  const left = Math.floor((CALL_BUDGET_MS - elapsedMs) / 1000);
  return left >= MIN_BUDGET_SECONDS ? left : null;
}

function readAnswer(error: ExecFileException | null, stdout: string, stderr: string): DialogAnswer {
  if (error) {
    if (error.killed) return "timeout";
    // Only stderr is read: error.message repeats the command line, which holds file names.
    return error.code === 1 && /\(-128\)\s*$/.test(stderr) ? "decline" : "error";
  }
  const out = stdout.replace(/\n$/, "");
  if (out === "Allow\tfalse") return "accept";
  if (out === "Don't Allow\tfalse") return "decline";
  return /^(Allow|Don't Allow)?\ttrue$/.test(out) ? "gaveup" : "error";
}

/** Shows the dialog and waits for the answer. `exec` is the test seam; no environment variable or setting replaces it. */
export function askMacDialog(text: string, opts: { seconds: number; signal?: AbortSignal; exec?: DialogExec; allowLabel?: string }): Promise<DialogAnswer> {
  const { seconds, signal, exec = execFile as DialogExec, allowLabel = "Allow" } = opts;
  if (signal?.aborted) return Promise.resolve("aborted");
  return new Promise((resolve) => {
    let child: ReturnType<DialogExec> | undefined;
    // A dialog must not stay on screen after a cancelled request, or after the server is gone. Done here because execFile's
    // own `signal` option ignores killSignal.
    const kill = () => { child?.kill("SIGKILL"); };
    const startedAt = Date.now();
    const run = (args: string[], last: boolean) => {
      child = exec(
        OSASCRIPT, args,
        { encoding: "utf8", killSignal: "SIGKILL", timeout: (seconds + 10) * 1000, maxBuffer: 64 * 1024 },
        (error, stdout, stderr) => {
          const answer = signal?.aborted ? "aborted" : readAnswer(error, stdout, stderr);
          // The richer dialog could not start (it failed within 3 s, so nobody was asked): use the plain one. Any real answer, timeout or abort ends here.
          if (answer === "error" && !last && Date.now() - startedAt < 3000) {
            try { run(["-e", DIALOG_SCRIPT, DIALOG_TITLE, String(seconds), text], true); return; } catch { /* fall through */ }
          }
          process.removeListener("exit", kill);
          signal?.removeEventListener("abort", kill);
          resolve(answer);
        },
      );
    };
    try {
      run(["-l", "JavaScript", "-e", RICH_DIALOG_SCRIPT, DIALOG_TITLE, String(seconds), text, allowLabel], false);
      process.once("exit", kill);
      signal?.addEventListener("abort", kill, { once: true });
    } catch {
      resolve("error");
    }
  });
}
