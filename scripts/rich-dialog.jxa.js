ObjC.import('Cocoa');
function run(argv) {
  const title = argv[0], total = parseInt(argv[1], 10), text = argv[2], verb = argv[3] || 'Allow', shotPath = argv[4] || '';
  const cut = text.indexOf('\n\n');
  const head = cut < 0 ? text : text.slice(0, cut), body = cut < 0 ? '' : text.slice(cut + 2);
  const lines = body.split('\n');
  const first = lines.shift() || '';
  const eff = (/\(([^()]*)\)\s*$/.exec(first) || [0, ''])[1];
  const rows = [];
  for (const l of lines) {
    const m = /^(\S[^:]*): ?(.*)$/.exec(l);
    if (m && !l.startsWith(' ')) rows.push([m[1], m[2]]);
    else if (rows.length) rows[rows.length - 1][1] += (rows[rows.length - 1][1] ? '\n' : '') + l.trim().replace(/^- /, '• ');
  }
  const human = k => { const s = k.replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase(); return s.charAt(0).toUpperCase() + s.slice(1); };
  const danger = /PERMANENT|DELETES|cannot be undone/.test(eff), outward = /other people|outside/.test(eff);
  const color = danger ? $.NSColor.systemRedColor : outward ? $.NSColor.systemOrangeColor : $.NSColor.systemBlueColor;
  const app = $.NSApplication.sharedApplication;
  app.setActivationPolicy($.NSApplicationActivationPolicyAccessory);
  const W = 540, PAD = 24;
  const label = (t, size, weight, c, maxW) => {
    const f = $.NSTextField.wrappingLabelWithString(t);
    f.font = $.NSFont.systemFontOfSizeWeight(size, weight);
    if (c) f.textColor = c;
    f.selectable = true; f.preferredMaxLayoutWidth = maxW; f.lineBreakMode = 0; f.translatesAutoresizingMaskIntoConstraints = false; f.widthAnchor.constraintLessThanOrEqualToConstant(maxW).active = true;
    return f;
  };
  const box = (views, orient, spacing, insets, fill, radius) => {
    const s = $.NSStackView.stackViewWithViews($(views));
    s.orientation = orient; s.spacing = spacing; s.alignment = orient === 1 ? 1 : 12; // leading / centerY
    s.edgeInsets = { top: insets[0], left: insets[1], bottom: insets[2], right: insets[3] };
    if (fill) { s.wantsLayer = true; s.layer.backgroundColor = fill.CGColor; s.layer.cornerRadius = radius; }
    return s;
  };
  // Header: tinted round badge with a symbol, then the plain sentence.
  const sym = danger ? 'exclamationmark.triangle.fill' : outward ? 'person.2.fill' : 'checkmark.shield.fill';
  const iv = $.NSImageView.imageViewWithImage($.NSImage.imageWithSystemSymbolNameAccessibilityDescription(sym, $()));
  iv.symbolConfiguration = $.NSImageSymbolConfiguration.configurationWithPointSizeWeight(22, 5);
  iv.contentTintColor = color;
  const badge = $.NSView.alloc.init; badge.wantsLayer = true;
  badge.layer.backgroundColor = color.colorWithAlphaComponent(0.15).CGColor; badge.layer.cornerRadius = 24;
  badge.translatesAutoresizingMaskIntoConstraints = false;
  badge.widthAnchor.constraintEqualToConstant(48).active = true; badge.heightAnchor.constraintEqualToConstant(48).active = true;
  iv.translatesAutoresizingMaskIntoConstraints = false; badge.addSubview(iv);
  iv.centerXAnchor.constraintEqualToAnchor(badge.centerXAnchor).active = true; iv.centerYAnchor.constraintEqualToAnchor(badge.centerYAnchor).active = true;
  const header = box([badge, label(head, 17, 0.3, null, W - 2 * PAD - 48 - 14)], 0, 14, [0, 0, 0, 0]);
  header.alignment = 3; // top
  const tool = (/^([A-Za-z0-9_]+):/.exec(first) || [0, ''])[1];
  const content = [];
  if (tool) { const c = $.NSTextField.labelWithString('Proton Drive \u00b7 ' + tool); c.font = $.NSFont.systemFontOfSize(11.5); c.textColor = $.NSColor.tertiaryLabelColor; content.push(c); }
  content.push(header);
  if (eff) {
    const txt = eff.charAt(0).toUpperCase() + eff.slice(1);
    content.push(box([label(txt, 12.5, 0.4, color, W - 2 * PAD - 24)], 1, 0, [8, 12, 8, 12], color.colorWithAlphaComponent(0.12), 8));
  }
  if (rows.length) {
    const keys = rows.map(r => { const k = $.NSTextField.labelWithString(human(r[0])); k.textColor = $.NSColor.secondaryLabelColor; k.font = $.NSFont.systemFontOfSize(12.5); return k; });
    const keyW = Math.ceil(Math.max.apply(null, keys.map(k => k.fittingSize.width)));
    const valW = W - 2 * PAD - 32 - keyW - 16 - 2;
    const grid = $.NSGridView.gridViewWithViews($(rows.map((r, i) => {
      const weak = /^(expiration|password)$/.test(r[0]) && /^(none|not set)$/.test(r[1]);
      return $([keys[i], label(r[1], 13.5, weak ? 0.4 : 0, weak ? $.NSColor.systemOrangeColor : null, valW)]);
    })));
    grid.columnSpacing = 16; grid.rowSpacing = 9;
    grid.columnAtIndex(0).xPlacement = $.NSGridCellPlacementLeading; grid.columnAtIndex(1).xPlacement = $.NSGridCellPlacementLeading;
    for (let i = 0; i < rows.length; i++) grid.rowAtIndex(i).yPlacement = $.NSGridCellPlacementFirstBaseline;
    const inner = grid;
    content.push(box([inner], 1, 0, [14, 16, 14, 16], $.NSColor.quaternaryLabelColor, 10));
  }
  // Countdown: a thin bar that runs out, and the same time in words.
  const bar = $.NSProgressIndicator.alloc.init; bar.indeterminate = false; bar.minValue = 0; bar.maxValue = total; bar.doubleValue = total;
  bar.style = 0; bar.controlSize = 0; bar.translatesAutoresizingMaskIntoConstraints = false; bar.widthAnchor.constraintEqualToConstant(90).active = true;
  const secs = $.NSTextField.labelWithString(total + ' s  '); secs.font = $.NSFont.monospacedDigitSystemFontOfSizeWeight(12, 0); secs.textColor = $.NSColor.secondaryLabelColor; secs.translatesAutoresizingMaskIntoConstraints = false; secs.widthAnchor.constraintEqualToConstant(40).active = true;
    // Buttons: "Don't Allow" is the default (Return); the real action is named by what it does.
  ObjC.registerSubclass({ name: 'PDAct', methods: {
    'deny:': { types: ['void', ['id']], implementation: function () { app.stopModalWithCode(1000); } },
    'allow:': { types: ['void', ['id']], implementation: function () { app.stopModalWithCode(1001); } },
    'tick:': { types: ['void', ['id']], implementation: function () {
      left -= 1; bar.doubleValue = Math.max(0, left); secs.stringValue = Math.max(0, left) + ' s';
      if (left <= 0) { gaveUp = true; app.stopModalWithCode(-1); }
    } },
  } });
  let left = total, gaveUp = false;
  const act = $.PDAct.alloc.init;
  const deny = $.NSButton.buttonWithTitleTargetAction("Don't Allow", act, 'deny:'); deny.keyEquivalent = '\r';
  const ok = $.NSButton.buttonWithTitleTargetAction(verb, act, 'allow:');
  ok.bezelStyle = 1;
  if (danger) ok.hasDestructiveAction = true;
  const esc = $.NSButton.buttonWithTitleTargetAction('', act, 'deny:'); esc.keyEquivalent = '\u001b'; esc.bordered = false; esc.translatesAutoresizingMaskIntoConstraints = false;
  esc.widthAnchor.constraintEqualToConstant(1).active = true; esc.heightAnchor.constraintEqualToConstant(1).active = true;
  const spacer = $.NSView.alloc.init; spacer.setContentHuggingPriorityForOrientation(1, 0);
  const foot = box([bar, secs, spacer, esc, ok, deny], 0, 10, [0, 0, 0, 0]);
  content.push(foot);
  const full = v => { v.translatesAutoresizingMaskIntoConstraints = false; v.widthAnchor.constraintEqualToConstant(W - 2 * PAD).active = true; };
  content.forEach(full);
  const root = box(content, 1, 16, [PAD, PAD, PAD, PAD]);
  root.translatesAutoresizingMaskIntoConstraints = false;
  root.widthAnchor.constraintEqualToConstant(W).active = true;
  const win = $.NSWindow.alloc.initWithContentRectStyleMaskBackingDefer($.NSMakeRect(0, 0, W, 300), 1, 2, false);
  win.title = title; win.titlebarAppearsTransparent = true; win.titleVisibility = 1;
  win.contentView = root;
  root.layoutSubtreeIfNeeded;
  const need = root.fittingSize, room = $.NSScreen.mainScreen.visibleFrame.size.height - 60;
  if (need.height > room) throw new Error('too tall for the screen');
  win.setContentSize(need);
  win.center; win.level = $.NSModalPanelWindowLevel;
  win.defaultButtonCell = deny.cell;
  // RENDER-START
  if (shotPath) {
    win.display;
    const rect = root.bounds, rep = root.bitmapImageRepForCachingDisplayInRect(rect);
    root.cacheDisplayInRectToBitmapImageRep(rect, rep);
    rep.representationUsingTypeProperties($.NSBitmapImageFileTypePNG, $()).writeToFileAtomically(shotPath, true);
    return "Don't Allow\tfalse";
  }
  // RENDER-END
  const tm = $.NSTimer.timerWithTimeIntervalTargetSelectorUserInfoRepeats(1, act, 'tick:', $(), true);
  $.NSRunLoop.currentRunLoop.addTimerForMode(tm, $.NSRunLoopCommonModes);
  app.activateIgnoringOtherApps(true);
  win.makeKeyAndOrderFront($());
  const r = Number(app.runModalForWindow(win));
  tm.invalidate; win.orderOut($());
  const button = r === 1001 ? 'Allow' : r === 1000 ? "Don't Allow" : '';
  return button + '\t' + (gaveUp ? 'true' : 'false');
}
