// JavaScript for Automation, executed by osascript. Uses native Accessibility; no Chrome AppleEvents.
ObjC.import('Foundation');
ObjC.import('AppKit');
ObjC.import('ApplicationServices');
function scbWindowIsOffscreen(position, size, screens) {
  const rect = [position && position[0], position && position[1], size && size[0], size && size[1]].map(Number);
  if (!rect.every(Number.isFinite) || rect[2] <= 0 || rect[3] <= 0 || !screens || !screens.length) return false;
  const [x, y, width, height] = rect, sliver = 64;
  // macOS never lets a window leave the displays entirely: moved far off, it is clamped so a strip stays on screen.
  // Measured on macOS 14.8 (1920x1080): (-32000,-32000) becomes (-960,25), a 40px strip at the left edge below the
  // menu bar; (5000,300) becomes (1880,300). Hidden therefore means: on EVERY display, at most a sliver shows.
  return screens.every(screen => {
    if (!Array.isArray(screen) || screen.length !== 4 || !screen.every(Number.isFinite) || screen[2] <= 0 || screen[3] <= 0) return false;
    const visibleWidth = Math.min(x + width, screen[0] + screen[2]) - Math.max(x, screen[0]);
    const visibleHeight = Math.min(y + height, screen[1] + screen[3]) - Math.max(y, screen[1]);
    return visibleWidth <= sliver || visibleHeight <= sliver;
  });
}
function run(argv) {
  const read = file => ObjC.unwrap($.NSString.stringWithContentsOfFileEncodingError(file, $.NSUTF8StringEncoding, null));
  const request = JSON.parse(read(argv[0]));
  const write = value => $(JSON.stringify(value)).writeToFileAtomicallyEncodingError(argv[1], true, $.NSUTF8StringEncoding, null);
  const shellQuote = value => "'" + String(value).replace(/'/g, "'\\''") + "'";
  const system = Application('System Events');
  const host = Application.currentApplication(); host.includeStandardAdditions = true;
  let owned = null, previous = null, process = null, address = null, currentUrl = null, geometry = null, step = 'accessibility', axApp = null, seen = null, sheetOpen = false;
  const checkpoint = name => { step = name; write({ ok: false, reason: 'native_step_incomplete', step, at: new Date().toISOString() }); };
  const wait = (fn, seconds = 12) => {
    const until = Date.now() + seconds * 1000;
    do { try { const result = fn(); if (result) return result; } catch (error) { if (error.message === 'native_pin_control_ambiguous') throw error; } delay(0.1); } while (Date.now() < until);
    throw Error('native_control_unavailable');
  };
  const attr = (element, name) => { try { return element.attributes.byName(name).value(); } catch (_) { return null; } };
  function findWebArea(root) {
    const queue = [root]; let budget = 250;
    while (queue.length && budget-- > 0) {
      const item = queue.shift();
      const role = attr(item, 'AXRole');
      if (role === 'AXWebArea') return item;
      // Skip Chrome tab strip, toolbar, and bookmarks bar when looking for page content.
      if (role === 'AXToolbar' || role === 'AXTabGroup' || role === 'AXMenuBar') continue;
      try { queue.push(...item.uiElements()); } catch (_) {}
    }
    return null;
  }
  function byId(root, id) {
    const start = findWebArea(root) || root;
    const queue = [start]; let budget = 3000;
    while (queue.length && budget-- > 0) {
      const item = queue.shift();
      const axId = attr(item, 'AXIdentifier');
      const domId = axId === id ? axId : attr(item, 'AXDOMIdentifier');
      if (axId === id || domId === id) return item;
      try { queue.push(...item.uiElements()); } catch (_) {}
    }
    return null;
  }
  const press = element => element.actions.byName('AXPress').perform();
  const label = value => String(value || '').replace(/[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '').replace(/\s+/g, ' ').trim();
  function pinToggle(root) {
    const wanted = (request.pinLabels || []).map(label), start = findWebArea(root) || root, queue = [start], matches = []; let budget = 3000;
    while (queue.length && budget-- > 0) {
      const item = queue.shift();
      if ((attr(item, 'AXIdentifier') === 'crToggle' || attr(item, 'AXDOMIdentifier') === 'crToggle') &&
          wanted.includes(label(attr(item, 'AXTitle') || attr(item, 'AXDescription')))) matches.push(item);
      try { queue.push(...item.uiElements()); } catch (_) {}
    }
    if (matches.length > 1) throw Error('native_pin_control_ambiguous');
    return matches[0] || null;
  }
  const sameAddress = (actual, expected) => {
    const a = String(actual || '').replace(/^(https?:\/\/)?/i, '').replace(/\/$/, '');
    const b = String(expected || '').replace(/^(https?:\/\/)?/i, '').replace(/\/$/, '');
    if (a === b || actual === expected) return true;
    // Chrome's Extensions page rewrites its own address and drops parameters it does not know (scb_setup=...), so the
    // owned window shows chrome://extensions[/?id=...] once there (measured, macOS 14.8 + 26). The window itself was
    // already proven by the nonce page; here it only has to be on the Extensions page.
    const page = v => String(v || '').split(/[?#]/)[0].replace(/\/$/, '').toLowerCase();
    return /^chrome:\/\/extensions/i.test(String(expected)) && page(actual) === page(expected);
  };
  function addressAt(root, expected) {
    const queue = [root]; let budget = 600;
    while (queue.length && budget-- > 0) {
      const item = queue.shift(), role = attr(item, 'AXRole');
      if (['AXTextField', 'AXComboBox', 'AXSearchField'].includes(role) && (expected === null || sameAddress(String(attr(item, 'AXValue') || ''), expected))) return item;
      try { queue.push(...item.uiElements()); } catch (_) {}
    }
    return null;
  }
  // Re-find the owned window by what only it has: the off-screen spot this setup parked it at, in a Chrome process
  // addressed by pid (several "Google Chrome" processes can run; a name-based reference can drift between them).
  // Measured on macOS 26 CI 2026-12-04: right after the navigation the old reference read an empty title and no
  // address while the Extensions page was on screen - the reference had gone stale, not the page.
  const display = ref => { try { return String(Automation.getDisplayString(ref)).slice(0, 160); } catch (_) { return null; } };
  function reacquire(expected) {
    const pos = geometry && geometry.position; if (!pos) return null;
    let pids = []; try { pids = system.applicationProcesses.whose({ name: 'Google Chrome' }).unixId(); } catch (_) {}
    for (const pid of pids) {
      const proc = system.applicationProcesses.whose({ unixId: pid })[0];
      let wins = []; try { wins = proc.windows(); } catch (_) {}
      for (const win of wins) {
        let at = null; try { at = win.position(); } catch (_) {}
        if (!at || Math.abs(at[0] - pos[0]) > 2 || Math.abs(at[1] - pos[1]) > 2) continue;
        const title = String(attr(win, 'AXTitle') || '');
        if (title.indexOf('SCB_NATIVE_SETUP_') !== -1) continue; // still the marker page: not navigated yet
        const field = addressAt(win, expected) || (title ? addressAt(win, null) : null);
        if (!field) continue;
        process = proc; owned = win; return field;
      }
    }
    return null;
  }
  function hidden() {
    const native = $.NSScreen.screens, screens = [];
    if (Number(native.count) > 0) {
      const primary = native.objectAtIndex(0).frame;
      for (let i = 0; i < Number(native.count); i++) {
        const frame = native.objectAtIndex(i).frame;
        // AX positions start at the primary display's top left; AppKit screen frames start at its bottom left.
        screens.push([Number(frame.origin.x) - Number(primary.origin.x),
          Number(primary.origin.y) + Number(primary.size.height) - Number(frame.origin.y) - Number(frame.size.height),
          Number(frame.size.width), Number(frame.size.height)]);
      }
    }
    geometry = { position: owned.position(), size: owned.size(), screens };
    // While the folder chooser sheet is attached, macOS keeps its parent on screen on purpose, and moving a window that
    // carries a sheet can block System Events until osascript is killed (report 81, 2026-12-04). It is parked again as
    // soon as the sheet closes.
    if (sheetOpen) return;
    if (!scbWindowIsOffscreen(geometry.position, geometry.size, screens)) {
      // Opening the folder chooser sheet makes macOS pull its parent window back on screen so the sheet can show
      // (macOS 26 CI 2026-12-04: background_window_guard_failed at folder_picker). Park it again; fail only if it stays.
      try { owned.position = [-32000, -32000]; delay(0.15); } catch (_) {}
      geometry = { position: owned.position(), size: owned.size(), screens, reparked: true };
      if (!scbWindowIsOffscreen(geometry.position, geometry.size, screens)) throw Error('background_window_guard_failed');
    }
  }
  function ownedFocus() {
    if (!process.frontmost()) throw Error('native_focus_changed');
    hidden();
    let element = attr(process, 'AXFocusedWindow');
    for (let i = 0; element && i < 10; i++, element = attr(element, 'AXParent'))
      if (addressAt(element, currentUrl)) return;
    throw Error('native_focus_changed');
  }
  // ownedFocus() walks up to 600 accessibility elements; with the modal chooser open each one can take seconds to
  // answer, and the walk outlived osascript's limit (report 83: native_step_timeout at folder_picker_confirm). While
  // the chooser is up, the same promise - keys go only to our own window - is checked cheaply: Chrome is frontmost and
  // its focused window is the owned one (same title, same parked spot or the spot macOS moved it to for the sheet).
  // Report 84 showed even two AX reads (AXFocusedWindow, AXTitle) can stall while Chrome's out-of-process open panel is
  // up, so only process-level facts are read here: Chrome is frontmost and the chooser sheet is still attached to our
  // own window. focus() raised that window just before the chooser opened, and a sheet is modal to its parent, so the
  // keystrokes land in our chooser and nowhere else.
  function chooserFocus() {
    if (!process.frontmost()) throw Error('native_focus_changed');
    if (!(owned.sheets().length > 0)) throw Error('native_focus_changed');
  }
  function focus() {
    owned.actions.byName('AXRaise').perform(); process.frontmost = true; ownedFocus();
  }
  function navigate(url) {
    try {
      focus();
      try { system.keystroke('l', { using: ['command down'] }); delay(0.1); } catch (_) {}
      address.attributes.byName('AXFocused').value = true;
      address.value = url; currentUrl = url;
      ownedFocus();
      try { address.actions.byName('AXConfirm').perform(); } catch (_) {}
      system.keyCode(36);
      delay(0.25);
      // Chrome 156+/macOS 26 sometimes ignores AXValue+Return unless the omnibox receives a real keystroke/Return.
      if (/^chrome:\/\/extensions/i.test(url) && String(attr(owned, 'AXTitle') || '').indexOf('SCB_NATIVE_SETUP_') !== -1) {
        try {
          ownedFocus();
          system.keystroke('l', { using: ['command down'] });
          delay(0.1);
          address.value = url;
          delay(0.1);
          system.keyCode(36);
        } catch (_) {}
      }
      // Chrome may recreate its omnibox during this transition. Wait for the exact owned window to report the URL.
      address = wait(() => {
        let title = String(attr(owned, 'AXTitle') || ''), field = addressAt(owned, url), reacquired = false;
        if (!title && !field && /^chrome:\/\/extensions/i.test(url)) {
          const found = reacquire(url);
          if (found) { reacquired = true; title = String(attr(owned, 'AXTitle') || ''); field = addressAt(owned, url) || found; }
        }
        seen = { title: title.slice(0, 80), addressMatched: !!field, reacquired, ref: display(owned) };
        if (!/^chrome:\/\/extensions/i.test(url)) return field;
        if (title.indexOf('SCB_NATIVE_SETUP_') !== -1) return null; // still on our own marker page
        // The owned window left our marker page, and nothing but this navigation drives it. Its omnibox value is not
        // always readable: macOS 26 CI 2026-12-04 showed the Extensions page on screen while this check timed out
        // (native_control_unavailable at extensions_navigation). developer_mode next proves it is the Extensions page.
        return field || addressAt(owned, null);
      }, 12);
    } finally { if (previous) previous.frontmost = true; }
  }
  function on(element) {
    if (Number(attr(element, 'AXValue')) !== 1) press(element);
    wait(() => Number(attr(element, 'AXValue')) === 1, 3);
  }
  try {
    checkpoint('accessibility');
    if (!system.uiElementsEnabled()) throw Error('mac_accessibility_permission_required');
    checkpoint('previous_application');
    previous = system.applicationProcesses.whose({ frontmost: true })()[0];
    const launch = /^http:\/\/127\.0\.0\.1:([0-9]+)\/native-setup\/([a-z0-9-]+)$/.exec(request.launchUrl || '');
    if (!launch || launch[2] !== request.nonce || Number(launch[1]) < 1 || Number(launch[1]) > 65535)
      throw Error('invalid_launch_proof');
    const url = 'chrome://extensions/?' + (request.installRequired ? '' : 'id=' + request.extensionId + '&') + 'scb_setup=' + request.nonce;
    const args = ['--user-data-dir=' + request.userData, '--profile-directory=' + request.profile, '--new-window',
      '--window-position=-32000,-32000', '--window-size=1000,760', '--force-renderer-accessibility',
      '--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding', '--no-first-run', '--no-default-browser-check', request.launchUrl];
    checkpoint('launch');
    host.doShellScript(shellQuote(request.chrome) + ' ' + args.map(shellQuote).join(' ') + ' >/dev/null 2>&1 &');
    // System Events can inspect the nonce window without a Chrome scripting authorization or name-only auto-launch.
    // Several "Google Chrome" processes may run at once (this setup's own window is one), so the owner is the process
    // whose window shows the nonce page, never the first one with that name.
    checkpoint('owned_window');
    owned = wait(() => {
      checkpoint('owned_window_poll');
      for (const candidate of system.applicationProcesses.whose({ name: 'Google Chrome' })()) {
        let found = null;
        try {
          found = candidate.windows().find(window => {
            const field = addressAt(window, request.launchUrl);
            if (field) address = field;
            return !!field;
          });
        } catch (_) {}
        if (found) { process = candidate; checkpoint('owned_window_poll_done'); return found; }
      }
      checkpoint('owned_window_poll_done'); return null;
    }, 20);
    currentUrl = request.launchUrl;
    checkpoint('background_window');
    owned.position = [-32000, -32000]; owned.size = [1000, 760]; hidden();
    checkpoint('extensions_navigation');
    navigate(url);
    checkpoint('native_window');
    // A Chrome that was already running ignores --force-renderer-accessibility and shows Accessibility no page content,
    // so the Extensions page's switches are never found (native_control_unavailable, macOS 26 CI, 2026-11-04). Measured
    // on macOS 14.8 / Chrome 156: AXManualAccessibility is unsupported (-25205); AXEnhancedUserInterface turns the page
    // tree on (38 -> 665 elements). It is switched on only AFTER the navigation (measured: switched on before it, typing into the address bar no longer navigates), and back off when this step ends.
    checkpoint('page_accessibility');
    try { axApp = $.AXUIElementCreateApplication(process.unixId()); $.AXUIElementSetAttributeValue(axApp, $('AXEnhancedUserInterface'), $.NSNumber.numberWithBool(true)); } catch (_) { axApp = null; }
    const ax = owned;
    checkpoint('developer_mode');
    const dev = wait(() => byId(ax, 'devMode'), 30); // the page tree takes seconds to build once switched on
    if (request.developerModeRequired) on(dev);
    if (request.installRequired) {
    let load = byId(ax, 'loadUnpacked');
    if (!load) { on(dev); load = wait(() => byId(ax, 'loadUnpacked')); }
    checkpoint('folder_picker');
    sheetOpen = true;
    // AXPress on a button that opens a modal chooser does not return until the chooser is closed, so the script can
    // never drive the chooser it just opened: osascript is killed at its time limit (report 82, macOS 26 CI 2026-12-04:
    // native_step_timeout at folder_picker). A Space keystroke on the focused button is posted asynchronously and
    // returns at once. AXPress stays as the fallback for a Chrome that ignores the keystroke.
    checkpoint('folder_picker_open');
    let sheet = null;
    try {
      focus();
      load.attributes.byName('AXFocused').value = true; delay(0.15);
      system.keystroke(' ');
      sheet = wait(() => ax.sheets()[0], 5);
    } catch (error) { if (error.message !== 'native_control_unavailable') throw error; }
    if (!sheet) { checkpoint('folder_picker_press'); press(load); sheet = wait(() => ax.sheets()[0]); }
    // The OS folder chooser uses the current process for its Go to Folder shortcut.
    // Focus is restored to its previous application as soon as the owned sheet is answered.
    try {
      checkpoint('folder_picker_goto');
      focus();
      system.keystroke('g', { using: ['command down', 'shift down'] });
      // macOS 15 does not attach Go to Folder as a sheet of the chooser, and the old fallback took the chooser's first
      // text field - its SEARCH field (screenshot, journey 47256430060: the path sat in the search box, Go to Folder
      // stayed empty, Select stayed disabled). The field that has the keyboard after Shift-Cmd-G is Go to Folder; a
      // search field is never used.
      const textual = el => { const role = String(attr(el, 'AXRole') || ''), sub = String(attr(el, 'AXSubrole') || '');
        return (role === 'AXTextField' || role === 'AXComboBox') && sub !== 'AXSearchField'; };
      const field = wait(() => {
        const focused = attr(process, 'AXFocusedUIElement');
        if (focused && textual(focused)) return focused;
        const sheets = sheet.sheets();
        if (sheets.length) { const inner = sheets[0].textFields().concat(sheets[0].comboBoxes()).filter(textual); if (inner.length) return inner[0]; }
        return null;
      });
      checkpoint('folder_picker_path');
      field.value = request.directory;
      checkpoint('folder_picker_confirm');
      chooserFocus(); checkpoint('folder_picker_go'); system.keyCode(36);
      // macOS 15 (report 86, journey 47252109106): a Return sent while the Go to Folder sheet was still closing was
      // lost and the chooser stayed open. Wait for that sheet to go, then confirm until the chooser itself closes;
      // the last try presses the chooser's default button directly.
      const settle = (test, seconds) => { const until = Date.now() + seconds * 1000;
        do { try { if (test()) return true; } catch (_) {} delay(0.2); } while (Date.now() < until); return false; };
      settle(() => sheet.sheets().length === 0, 4);
      delay(0.3);
      for (let attempt = 0; attempt < 4 && owned.sheets().length > 0; attempt++) {
        checkpoint('folder_picker_select');
        if (attempt < 3) { chooserFocus(); system.keyCode(36); }
        else { const button = attr(sheet, 'AXDefaultButton'); if (button) press(button); }
        if (settle(() => owned.sheets().length === 0, 3)) break;
      }
      checkpoint('folder_picker_restore');
    } finally { if (previous) previous.frontmost = true; }
    checkpoint('folder_picker_close');
    wait(() => ax.sheets().length === 0);
    sheetOpen = false;
    try { owned.position = [-32000, -32000]; delay(0.15); } catch (_) {}
    hidden();
    checkpoint('details');
    navigate('chrome://extensions/?id=' + request.extensionId + '&scb_setup=' + request.nonce);
    }
    checkpoint('enable');
    if (request.enableRequired) on(wait(() => byId(ax, 'enableToggle')));
    checkpoint('pin');
    if (request.pinRequired) {
      on(wait(() => pinToggle(ax)));
    }
    // The engine separately requires independent signed runtime verification of the running build.
    write({ ok: true, extensionId: request.extensionId, version: request.version, profile: request.profile, pinned: true });
  } catch (error) {
    const message = String(error.message || error);
    // What the folder chooser showed when it would not close (macOS 15, reports 86-87): its buttons and their state,
    // the Go to Folder sheet, and the folder field. Read only after the failure, so it can never slow a passing run.
    if (sheetOpen && owned) try {
      const sheets = owned.sheets(); const chooser = { sheets: sheets.length };
      if (sheets.length) {
        const top = sheets[0], label = b => String(attr(b, 'AXTitle') || attr(b, 'AXDescription') || '?') + (attr(b, 'AXEnabled') === false ? '(off)' : '');
        chooser.inner = top.sheets().length;
        chooser.buttons = top.buttons().slice(0, 8).map(label).join(',');
        const fields = top.textFields(); chooser.field = fields.length ? String(attr(fields[0], 'AXValue') || '') : '';
        if (chooser.inner) { const inner = top.sheets()[0]; chooser.innerButtons = inner.buttons().slice(0, 6).map(label).join(',');
          const f2 = inner.textFields().concat(inner.comboBoxes()); chooser.innerField = f2.length ? String(attr(f2[0], 'AXValue') || '') : ''; }
        const def = attr(top, 'AXDefaultButton'); chooser.defaultButton = def ? label(def) : '';
      }
      seen = Object.assign({}, seen || {}, { chooser });
    } catch (_) {}
    const reason = /^[a-z_]+$/.test(message) ? message : /not authorized|-1743|assistive|accessibility/i.test(message)
      ? 'mac_accessibility_permission_required' : 'native_install_failed';
    write({ ok: false, reason, step, message, errorNumber: error.errorNumber || null, geometry, seen });
  } finally {
    try { if (axApp) $.AXUIElementSetAttributeValue(axApp, $('AXEnhancedUserInterface'), $.NSNumber.numberWithBool(false)); } catch (_) {}
    try { if (previous) previous.frontmost = true; } catch (_) {}
    try {
      // A window may acquire additional user tabs during setup. Never close an entire browser window.
      if (owned && addressAt(owned, currentUrl)) {
        try {
          hidden();
          navigate('chrome://newtab/');
        } finally {
          if (addressAt(owned, currentUrl)) {
            const title = String(attr(owned, 'AXTitle') || '');
            const closeBtn = title.indexOf('SCB_NATIVE_SETUP_') !== -1 ? attr(owned, 'AXCloseButton') : null;
            if (closeBtn) { try { press(closeBtn); } catch (_) {} }
            try { owned.attributes.byName('AXMinimized').value = true; } catch (_) {}
          }
        }
      }
    } catch (_) {}
  }
}
