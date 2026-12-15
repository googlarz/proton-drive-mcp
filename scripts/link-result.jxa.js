ObjC.import('Cocoa');
function run(argv) {
  const title = argv[0], total = parseInt(argv[1], 10), shotPath = argv[2] || '';
  // The link and the password arrive on stdin (not in argv, which `ps` shows).
  const given = shotPath ? JSON.parse(argv[3]) : JSON.parse(ObjC.unwrap($.NSString.alloc.initWithDataEncoding($.NSFileHandle.fileHandleWithStandardInput.readDataToEndOfFile, $.NSUTF8StringEncoding)));
  const url = given.url, pw = given.password || '', guarded = given.protected === true;
  const app = $.NSApplication.sharedApplication;
  app.setActivationPolicy($.NSApplicationActivationPolicyAccessory);
  const W = 520, PAD = 24;
  const lab = (t, size, weight, c) => { const f = $.NSTextField.labelWithString(t); f.font = $.NSFont.systemFontOfSizeWeight(size, weight); if (c) f.textColor = c; return f; };
  const val = (t, maxW) => {
    const f = $.NSTextField.wrappingLabelWithString(t); f.font = $.NSFont.systemFontOfSize(13.5); f.selectable = true; f.lineBreakMode = 0;
    f.preferredMaxLayoutWidth = maxW; f.translatesAutoresizingMaskIntoConstraints = false; f.widthAnchor.constraintLessThanOrEqualToConstant(maxW).active = true; return f;
  };
  const box = (views, orient, spacing, insets, fill, radius) => {
    const s = $.NSStackView.stackViewWithViews($(views)); s.orientation = orient; s.spacing = spacing; s.alignment = orient === 1 ? 1 : 10;
    s.edgeInsets = { top: insets[0], left: insets[1], bottom: insets[2], right: insets[3] };
    if (fill) { s.wantsLayer = true; s.layer.backgroundColor = fill.CGColor; s.layer.cornerRadius = radius; }
    return s;
  };
  const copied = {};
  const pb = $.NSPasteboard.generalPasteboard;
  ObjC.registerSubclass({ name: 'PDRes', methods: {
    'copyLink:': { types: ['void', ['id']], implementation: function (b) { pb.clearContents; pb.setStringForType(url, $.NSPasteboardTypeString); b.title = 'Copied'; } },
    'copyPw:': { types: ['void', ['id']], implementation: function (b) { pb.clearContents; pb.setStringForType(pw, $.NSPasteboardTypeString); b.title = 'Copied'; } },
    'done:': { types: ['void', ['id']], implementation: function () { app.stopModalWithCode(1); } },
    'tick:': { types: ['void', ['id']], implementation: function () { left -= 1; if (left <= 0) app.stopModalWithCode(0); } },
  } });
  let left = total;
  const act = $.PDRes.alloc.init;
  const green = $.NSColor.systemGreenColor;
  const iv = $.NSImageView.imageViewWithImage($.NSImage.imageWithSystemSymbolNameAccessibilityDescription('checkmark.circle.fill', $()));
  iv.symbolConfiguration = $.NSImageSymbolConfiguration.configurationWithPointSizeWeight(24, 5); iv.contentTintColor = green;
  const header = box([iv, lab('Link created', 17, 0.3)], 0, 10, [0, 0, 0, 0]);
  const rows = [];
  const row = (k, v, btnTitle, sel) => {
    const key = lab(k, 12.5, 0, $.NSColor.secondaryLabelColor); key.translatesAutoresizingMaskIntoConstraints = false; key.widthAnchor.constraintEqualToConstant(64).active = true;
    const b = $.NSButton.buttonWithTitleTargetAction(btnTitle, act, sel);
    return box([key, val(v, 300), b], 0, 12, [0, 0, 0, 0]);
  };
  rows.push(row('Link', url, 'Copy link', 'copyLink:'));
  if (pw) rows.push(row('Password', pw, 'Copy password', 'copyPw:'));
  const card = box(rows, 1, 12, [14, 16, 14, 16], $.NSColor.quaternaryLabelColor, 10);
  const hint = lab('Anyone with the link can open it' + (guarded ? ', but they also need the password.' : '.'), 11.5, 0, $.NSColor.tertiaryLabelColor);
  const done = $.NSButton.buttonWithTitleTargetAction('Done', act, 'done:'); done.keyEquivalent = '\r';
  const spacer = $.NSView.alloc.init; spacer.setContentHuggingPriorityForOrientation(1, 0);
  const foot = box([hint, spacer, done], 0, 10, [0, 0, 0, 0]);
  const content = [header, card, foot];
  content.forEach(v => { v.translatesAutoresizingMaskIntoConstraints = false; v.widthAnchor.constraintEqualToConstant(W - 2 * PAD).active = true; });
  const root = box(content, 1, 16, [PAD, PAD, PAD, PAD]);
  root.translatesAutoresizingMaskIntoConstraints = false; root.widthAnchor.constraintEqualToConstant(W).active = true;
  const win = $.NSWindow.alloc.initWithContentRectStyleMaskBackingDefer($.NSMakeRect(0, 0, W, 200), 1, 2, false);
  win.title = title; win.titlebarAppearsTransparent = true; win.titleVisibility = 1; win.contentView = root;
  root.layoutSubtreeIfNeeded; win.setContentSize(root.fittingSize); win.center; win.level = $.NSModalPanelWindowLevel;
  // RENDER-START
  if (shotPath) {
    ObjC.import('CoreGraphics');
    win.makeKeyAndOrderFront($());
    $.NSRunLoop.currentRunLoop.runUntilDate($.NSDate.dateWithTimeIntervalSinceNow(0.6));
    const cg = $.CGWindowListCreateImage($.CGRectNull, 8, win.windowNumber, 1);
    $.NSBitmapImageRep.alloc.initWithCGImage(cg).representationUsingTypeProperties($.NSBitmapImageFileTypePNG, $()).writeToFileAtomically(shotPath, true);
    return 'shown';
  }
  // RENDER-END
  const tm = $.NSTimer.timerWithTimeIntervalTargetSelectorUserInfoRepeats(1, act, 'tick:', $(), true);
  $.NSRunLoop.currentRunLoop.addTimerForMode(tm, $.NSRunLoopCommonModes);
  app.activateIgnoringOtherApps(true); win.makeKeyAndOrderFront($());
  app.runModalForWindow(win); tm.invalidate; win.orderOut($());
  return 'closed';
}
