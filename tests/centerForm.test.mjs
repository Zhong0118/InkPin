import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import ts from 'typescript';
import { compileModule } from 'svelte/compiler';

// Runs the real CenterForm state machine (Svelte runes compiled as in the app) against
// a model of one native window, the dock proxy and a 1512×957 work area. Only the
// Tauri boundary and the native animation are substituted.
const out = resolve('node_modules/.pinnote-test');
mkdirSync(out, { recursive: true });
const esm = (file) => ts.transpileModule(readFileSync(`src/lib/${file}`, 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, verbatimModuleSyntax: false },
}).outputText
  .replace(/from ['"]\.\/(\w+)['"]/g, "from './$1.mjs'")
  .replace(/from ['"]@tauri-apps\/api\/[\w]+['"]/g, "from './tauri.mjs'");
for (const name of ['windowGeometry', 'edgeQueue', 'centerLayout', 'windowCommand', 'windowVisibility']) {
  writeFileSync(`${out}/${name}.mjs`, esm(`${name}.ts`));
}
writeFileSync(`${out}/notesStore.mjs`, 'export {};');
writeFileSync(`${out}/settings.mjs`, 'export const isMacPlatform = () => true;');
writeFileSync(`${out}/nativeMotion.mjs`, `
export const canAnimateWindow = () => true;
export async function animateWindow(o) {
  if (globalThis.native.animateDelay) await globalThis.native.animateDelay(o);
  globalThis.native.animations.push(o);
  if (o.bounds) globalThis.native.frame = { ...o.bounds };
}`);
writeFileSync(`${out}/tauri.mjs`, `
const n = () => globalThis.native;
export const invoke = async (cmd, args) => {
  if (cmd === 'pointer_state') return n().pointer();
  if (cmd === 'shown_desktop_notes') return [];
  n().calls?.push({ cmd, args });
  if (cmd === 'show_native_window') {
    const label = args?.label ?? 'main';
    if (label === 'center-dock') n().dockVisible = true;
    else n().visible = true;
    return true;
  }
  if (cmd === 'hide_native_window') {
    const label = args?.label ?? 'main';
    if (label === 'center-dock') n().dockVisible = false;
    else n().visible = false;
    return true;
  }
  return undefined;
};
export const emitTo = async (target, event, payload) => {
  n().events?.push({ target, event, payload });
};
export const emit = async (event, payload) => {
  n().events?.push({ event, payload });
};
export const listen = async (event, handler) => {
  const entry = { event, handler };
  n().listeners.add(entry);
  return () => { n().listeners.delete(entry); };
};
export class LogicalPosition { constructor(x, y) { Object.assign(this, { x, y }); } }
export class PhysicalPosition extends LogicalPosition {}
export class LogicalSize { constructor(width, height) { Object.assign(this, { width, height }); } }
const size = (w, h) => ({ width: w, height: h, toLogical: () => ({ width: w, height: h }) });
export const getCurrentWindow = () => ({
  label: 'main',
  outerPosition: async () => ({ x: n().frame.x, y: n().frame.y }),
  outerSize: async () => size(n().frame.width, n().frame.height),
  innerSize: async () => size(n().frame.width, n().frame.height),
  scaleFactor: async () => 1,
  show: async () => { n().visible = true; n().calls?.push({ cmd: 'show', label: 'main' }); },
  hide: async () => { n().visible = false; n().calls?.push({ cmd: 'hide', label: 'main' }); },
  setFocus: async () => { n().calls?.push({ cmd: 'focus', label: 'main' }); },
  setAlwaysOnTop: async () => {}, setMinSize: async () => {},
  setPosition: async (p) => { n().frame.x = p.x; n().frame.y = p.y; },
  setSize: async () => {},
});
export const availableMonitors = async () => { if (n().displayDelay) await n().displayDelay(); return n().monitors.map(m => ({ ...m, position: m.workArea.position, size: m.workArea.size })); };
const makeDock = () => ({
  label: 'center-dock',
  isVisible: async () => n().dockVisible,
  outerPosition: async () => n().dock ?? { x: 0, y: 0 },
  outerSize: async () => size(24, 96),
  scaleFactor: async () => 1,
  setAlwaysOnTop: async () => {},
  setSize: async () => {},
  show: async () => { n().dockVisible = true; },
  hide: async () => { n().dockVisible = false; },
  setPosition: async (p) => { n().dock = { x: p.x, y: p.y }; },
  once(event, handler) {
    const entry = { event, handler };
    n().dockOnce.add(entry);
    return Promise.resolve(() => { n().dockOnce.delete(entry); });
  },
});
export class WebviewWindow {
  constructor(label, options) {
    const instance = makeDock();
    instance.label = label;
    n().dockExists = true;
    n().createdDocks.push({ label, options });
    if (n().autoCreateDock !== false) {
      queueMicrotask(() => {
        for (const entry of [...n().dockOnce]) {
          if (entry.event === 'tauri://created') {
            n().dockOnce.delete(entry);
            entry.handler({ payload: null });
          }
        }
      });
    }
    return instance;
  }
  static async getByLabel(label) {
    if (label === 'center-dock' && n().dockExists === false) return null;
    return makeDock();
  }
}`);
let form = compileModule(esm('centerForm.svelte.ts'), { generate: 'client', filename: 'centerForm.svelte.js' }).js.code;
writeFileSync(`${out}/centerForm.mjs`, form);
const { CenterForm, createCenterStartupGate, createDesktopRestoreQueue, reportMainWindowReady, restoreCenterStartup } = await import(pathToFileURL(`${out}/centerForm.mjs`).href);

const work = { position: { x: 0, y: 25 }, size: { width: 1512, height: 957 } };
const second = { position: { x: 1512, y: 0 }, size: { width: 1920, height: 1080 } };
function setup({ monitors = [work], persist = async () => {}, dockExists = true } = {}) {
  const store = new Map();
  globalThis.localStorage = { getItem: k => store.get(k) ?? null, setItem: (k, v) => store.set(k, v) };
  const native = globalThis.native = {
    frame: { x: 300, y: 200, width: 900, height: 600 }, visible: true, dockVisible: false, dock: null,
    dockExists, autoCreateDock: true, createdDocks: [], dockOnce: new Set(), listeners: new Set(),
    animations: [], calls: [], events: [], monitors: monitors.map((workArea, i) => ({ name: `D${i}`, scaleFactor: 1, workArea })),
    press: [], pointer: async () => native.press.shift() ?? { pressed: false },
    fire(event, payload = null) {
      for (const entry of [...native.listeners]) {
        if (entry.event === event) entry.handler({ payload });
      }
    },
  };
  const statuses = [];
  const form = new CenterForm({ persist, notes: () => [], title: () => '', status: s => statuses.push(s), edgeSnap: () => true });
  form.normal = { x: 300, y: 200, width: 900, height: 600, scaleFactor: 1 };
  return { form, native, statuses };
}
const tick = () => new Promise(r => setTimeout(r, 0));

test('drag-to-edge collapse fades out from where it was released, not back toward the old frame', async () => {
  const { form, native } = setup();
  // The user drags the window from (300,200) to the right edge and releases there.
  native.frame = { x: 1512 - 900 + 40, y: 420, width: 900, height: 600 };
  native.press = [{ pressed: true, x: 1508, y: 440 }, { pressed: true, x: 1510, y: 440 }, { pressed: false, x: 1510, y: 440 }];
  form.windowChanged('moved');
  await new Promise(r => setTimeout(r, 250));
  assert.equal(form.mode, 'handle');
  const exit = native.animations.find(a => a.alpha === 0 && a.duration > 0);
  assert.ok(exit, 'an exit animation ran');
  assert.ok(exit.bounds.x >= 1512 - 900 + 40, `exit starts at the release point and moves outward (x=${exit.bounds.x})`);
  assert.equal(exit.bounds.y, 420, 'no vertical travel toward the old frame');
  assert.deepEqual({ ...form.normal }, { x: 300, y: 200, width: 900, height: 600, scaleFactor: 1 }, 'the frame to come back to is the one before the drag');
  assert.equal(native.frame.x, 300, 'the hidden window is parked back at the normal frame');
  await form.expand();
  assert.equal(form.mode, 'window');
  assert.equal(native.frame.x, 300); assert.equal(native.frame.y, 200);
});

test('the collapse button keeps the window in place for its exit and restores it exactly', async () => {
  const { form, native } = setup();
  await form.collapse('left');
  const exit = native.animations.find(a => a.alpha === 0 && a.duration > 0);
  assert.equal(exit.bounds.y, 200); assert.ok(exit.bounds.x < 300 && exit.bounds.x > 250, 'a short nudge, not a flight');
  await form.expand();
  assert.deepEqual([native.frame.x, native.frame.y], [300, 200]);
});

test('resizing a border at the screen edge never snaps', async () => {
  const { form, native } = setup();
  native.frame = { x: 600, y: 200, width: 900, height: 600 };
  const grow = () => { native.frame.width += 6; return { pressed: true, x: 1509, y: 400 }; };
  native.pointer = async () => native.press.length ? native.press.shift()() : { pressed: false };
  native.press = [grow, grow, grow, () => ({ pressed: false, x: 1510, y: 400 })];
  form.windowChanged('moved'); // a left/top resize also moves the origin
  await new Promise(r => setTimeout(r, 300));
  assert.equal(form.mode, 'window');
  form.windowChanged('resized');
  await tick();
  assert.equal(form.mode, 'window');
});

test('one pull-out gesture can end on the other edge and docks there', async () => {
  const { form, native } = setup();
  await form.collapse('right');
  assert.equal(form.mode, 'handle');
  await form.dockAction({ action: 'detach', pointer: { x: 1400, y: 500 } });
  await form.dockAction({ action: 'drag', pointer: { x: 800, y: 500 } });
  assert.equal(form.snapHint, null, 'no hint in the open');
  await form.dockAction({ action: 'drag', pointer: { x: 2, y: 300 } });
  assert.equal(form.snapHint, 'left');
  await form.dockAction({ action: 'drop', pointer: { x: 2, y: 300 } });
  await tick();
  assert.equal(form.mode, 'handle');
  assert.equal(form.dock.side, 'left');
  assert.deepEqual([form.normal.x, form.normal.y], [300, 200], 'expanding later still returns to the original frame');
});

test('a pull-out dropped in the open stays a free window there; a cancelled one returns to its handle', async () => {
  const { form, native } = setup();
  await form.collapse('right');
  await form.dockAction({ action: 'detach', pointer: { x: 1400, y: 500 } });
  await form.dockAction({ action: 'drop', pointer: { x: 900, y: 400 } });
  assert.equal(form.mode, 'window');
  assert.equal(native.dockVisible, false);
  assert.notEqual(form.normal.x, 300, 'the drop point becomes the normal frame');

  await form.collapse('right');
  const dock = { ...form.dock };
  await form.dockAction({ action: 'detach', pointer: { x: 1400, y: 300 } });
  await form.dockAction({ action: 'drag', pointer: { x: 1000, y: 700 } });
  await form.dockAction({ action: 'cancel' });
  await tick();
  assert.equal(form.mode, 'handle');
  assert.deepEqual({ ...form.dock }, dock, 'back on the same edge, same place');
});

test('a dock and a remembered frame on an unplugged display come back on the remaining one', async () => {
  const { form, native } = setup({ monitors: [work, second] });
  form.normal = { x: 2000, y: 300, width: 900, height: 600, scaleFactor: 1 };
  native.frame = { ...form.normal };
  await form.collapse('right');
  native.monitors.pop(); // the external display is unplugged while collapsed
  await form.relayoutHandle();
  assert.ok(form.normal.x + form.normal.width <= 1512, 'the hidden frame was moved onto the built-in display');
  await form.expand();
  assert.ok(native.frame.x >= 0 && native.frame.x + native.frame.width <= 1512);
  // A lost remembered frame falls back to the hidden one, still fitted.
  await form.collapse('left');
  form.normal = undefined; native.frame = { x: 5000, y: 5000, width: 900, height: 600 };
  await form.expand();
  assert.ok(native.frame.x + native.frame.width <= 1512 && native.frame.y + native.frame.height <= 982, 'fallback branch is fitted too');
});

test('rapid collapse/expand requests settle on the last intent', async () => {
  const { form } = setup();
  const a = form.collapse('right'); const b = form.expand(); const c = form.collapse('left'); const d = form.expand();
  await Promise.all([a, b, c, d]);
  assert.equal(form.mode, 'window');
});

test('a delayed drag step from a released or cancelled pull-out never moves the window afterwards', async () => {
  for (const end of ['drop', 'cancel']) {
    const { form, native } = setup();
    await form.collapse('right');
    await form.dockAction({ action: 'detach', pointer: { x: 1400, y: 500 } });
    // The next drag step stalls while measuring displays (a slow IPC round trip).
    let resume; native.displayDelay = () => new Promise(r => { resume = r; });
    const stale = form.dockAction({ action: 'drag', pointer: { x: 4, y: 300 } });
    await tick();
    native.displayDelay = undefined;
    await form.dockAction(end === 'drop' ? { action: 'drop', pointer: { x: 900, y: 400 } } : { action: 'cancel' });
    await tick();
    const settled = { mode: form.mode, frame: { ...native.frame }, side: form.dock.side };
    resume(); await stale; await tick();
    assert.deepEqual({ mode: form.mode, frame: { ...native.frame }, side: form.dock.side }, settled, `${end}: the late step changed nothing`);
    assert.equal(form.snapHint, null, `${end}: no edge hint left behind`);
    if (end === 'drop') assert.equal(form.mode, 'window', 'dropped in the open, not snapped to the stale left edge');
  }
});

test('collapsing waits for the draft to save; a failed save keeps the center expanded', async () => {
  let fail = true;
  const { form, native, statuses } = setup({ persist: async () => { if (fail) throw new Error('磁盘已满'); } });
  await form.collapse('right');
  assert.equal(form.mode, 'window');
  assert.equal(native.visible, true);
  assert.match(statuses.at(-1), /未保存/);
  await form.collapseToBar();
  assert.equal(form.mode, 'window', 'the bar is refused too');
  fail = false; // retry succeeds
  await form.collapse('right');
  assert.equal(form.mode, 'handle');
});

for (const finishAtEdge of [false, true]) {
 test(`snap follows final pointer release ${finishAtEdge ? 'at' : 'away from'} edge`, async () => {
  const {form,native}=setup();
  let step=0;
  native.pointer=async()=>{
   const released=++step>=3;
   const edge=released?finishAtEdge:!finishAtEdge;
   native.frame.x=edge?652:300;
   return {pressed:!released,x:edge?1510:700,y:440};
  };
  form.windowChanged('moved');
  await new Promise(r=>setTimeout(r,250));
  assert.equal(form.mode,finishAtEdge?'handle':'window');
 });
}

test('collapsing and expanding use atomic native visibility commands through real windowVisibility', async () => {
  const { form, native } = setup();
  await form.collapse('right');
  const hideEvents = native.calls.filter(c => c.label === 'main' || c.args?.label === 'main').map(c => c.cmd);
  assert.deepEqual(hideEvents, ['hide_native_window']);
  native.calls.length = 0;
  await form.expand();
  const showEvents = native.calls.filter(c => c.label === 'main' || c.args?.label === 'main').map(c => c.cmd);
  assert.deepEqual(showEvents, ['show_native_window', 'focus']);
});

test('creating a brand-new dock waits for center-dock-hello before showing and cleans up its listener', async () => {
  const { form, native } = setup({ dockExists: false });
  const collapsing = form.collapse('right');
  await tick();
  await tick();
  assert.equal(native.createdDocks.length, 1);
  assert.equal(native.dockVisible, false, 'dock stays hidden until center-dock-hello arrives');
  assert.equal(native.listeners.size, 1);
  native.fire('center-dock-hello');
  await collapsing;
  assert.equal(form.mode, 'handle');
  assert.equal(native.dockVisible, true);
  assert.equal(native.listeners.size, 0);
  const stateSyncIndex = native.events.findIndex(e => e.target === 'center-dock' && e.event === 'center-dock-state');
  assert.notEqual(stateSyncIndex, -1, 'dock state synced before showing');
});

test('a dock whose center-dock-hello never arrives still shows after the fallback timeout', async () => {
  const { form, native } = setup({ dockExists: false });
  const originalSetTimeout = globalThis.setTimeout;
  globalThis.setTimeout = (fn, delay, ...args) => originalSetTimeout(fn, delay === 2000 ? 15 : delay, ...args);
  try {
    await form.collapse('right');
  } finally {
    globalThis.setTimeout = originalSetTimeout;
  }
  assert.equal(form.mode, 'handle');
  assert.equal(native.dockVisible, true);
  assert.equal(native.listeners.size, 0);
});

test('a tray or relaunch reveal arriving mid-collapse during startup is queued and honored after restoration', async () => {
  const { form, native } = setup();
  native.visible = false;
  let ready = false;
  let pendingReveal = false;
  const requestNativeReveal = () => {
    if (ready) {
      native.visible = true;
      void form.adoptShown();
    } else {
      pendingReveal = true;
    }
  };
  let resumeCollapse;
  native.animateDelay = async (o) => {
    if (o.alpha === 0 && o.duration > 0) {
      // Simulate a tray click or single-instance relaunch arriving while startup collapse is in flight.
      requestNativeReveal();
      await new Promise(resolve => { resumeCollapse = resolve; });
    }
  };
  const startup = restoreCenterStartup({
    hidden: false,
    collapsed: 'handle',
    form,
    showWindow: async () => { native.visible = true; },
    markReady: async () => { ready = true; const pending = pendingReveal; pendingReveal = false; return pending; },
  });
  await tick();
  await tick();
  assert.equal(ready, false, 'reveal gate stays closed until initial collapse settles');
  assert.equal(pendingReveal, true, 'concurrent reveal is queued instead of racing with collapse');
  assert.equal(native.visible, false);
  resumeCollapse();
  await startup;
  assert.equal(ready, true);
  assert.equal(form.mode, 'window');
  assert.equal(native.visible, true, 'queued reveal expands the center window');
  assert.equal(native.dockVisible, false, 'handle proxy is hidden after expansion');
});

test('hidden or unknown startup stays hidden without a reveal and opens cleanly when a reveal is queued', async () => {
  for (const hidden of [true, undefined]) {
    const { form, native } = setup();
    native.visible = false;
    form.mode = 'handle';
    await restoreCenterStartup({
      hidden,
      collapsed: 'handle',
      form,
      showWindow: async () => { native.visible = true; },
      markReady: async () => false,
    });
    assert.equal(native.visible, false, `hidden=${hidden} without reveal stays hidden`);
    assert.equal(form.mode, 'handle', `hidden=${hidden} preserves collapsed session mode`);

    await restoreCenterStartup({
      hidden,
      collapsed: 'handle',
      form,
      showWindow: async () => { native.visible = true; },
      markReady: async () => true,
    });
    assert.equal(native.visible, true, `hidden=${hidden} with pending reveal shows window`);
    assert.equal(form.mode, 'window');
  }
});

test('startup retries main_window_ready after an initial IPC failure and consumes a queued reveal', async () => {
  const { form, native } = setup();
  native.visible = false;
  form.mode = 'handle';
  let ready = false;
  let pendingReveal = true;
  let calls = 0;
  let showCount = 0;
  const delays = [];

  const result = await restoreCenterStartup({
    hidden: true,
    collapsed: 'handle',
    form,
    showWindow: async () => { showCount += 1; native.visible = true; },
    markReady: async () => {
      calls += 1;
      if (calls === 1) throw new Error('transient IPC error');
      ready = true;
      const pending = pendingReveal;
      pendingReveal = false;
      return pending;
    },
    readyAttempts: 4,
    readyRetryMs: 25,
    sleep: async ms => { delays.push(ms); },
  });

  assert.deepEqual(result, { reported: true, pendingReveal: true });
  assert.equal(calls, 2);
  assert.deepEqual(delays, [25]);
  assert.equal(ready, true);
  assert.equal(pendingReveal, false);
  assert.equal(showCount, 1);
  assert.equal(native.visible, true);
  assert.equal(form.mode, 'window');
});

test('reportMainWindowReady is bounded on persistent failure and stops immediately on shutdown', async () => {
  let persistentCalls = 0;
  const persistentDelays = [];
  const exhausted = await reportMainWindowReady(async () => {
    persistentCalls += 1;
    throw new Error('always fails');
  }, {
    attempts: 3,
    delayMs: 10,
    sleep: async ms => { persistentDelays.push(ms); },
  });
  assert.deepEqual(exhausted, { reported: false, pendingReveal: false });
  assert.equal(persistentCalls, 3);
  assert.deepEqual(persistentDelays, [10, 20]);

  let stopping = false;
  let stopCalls = 0;
  const stopped = await reportMainWindowReady(async () => {
    stopCalls += 1;
    stopping = true;
    throw new Error('interrupted');
  }, {
    attempts: 5,
    delayMs: 10,
    shouldStop: () => stopping,
    sleep: async () => { throw new Error('should not sleep after shutdown'); },
  });
  assert.deepEqual(stopped, { reported: false, pendingReveal: false });
  assert.equal(stopCalls, 1);
});

test('dock handshake fallback timer starts only after native dock creation succeeds', async () => {
  const { form, native } = setup({ dockExists: false });
  native.autoCreateDock = false;
  const scheduled = [];
  const originalSetTimeout = globalThis.setTimeout;
  globalThis.setTimeout = (fn, delay, ...args) => {
    scheduled.push(delay);
    return originalSetTimeout(fn, delay === 2000 ? 15 : delay, ...args);
  };
  try {
    const collapsing = form.collapse('right');
    await tick();
    await tick();
    assert.equal(native.createdDocks.length, 1);
    assert.equal(scheduled.includes(2000), false, 'handshake timer must not start before tauri://created');
    assert.equal(native.dockVisible, false);

    for (const entry of [...native.dockOnce]) {
      if (entry.event === 'tauri://created') {
        native.dockOnce.delete(entry);
        entry.handler({ payload: null });
      }
    }
    await collapsing;
    assert.equal(scheduled.includes(2000), true, 'handshake timer starts after tauri://created');
    assert.equal(native.dockVisible, true);
    assert.equal(native.listeners.size, 0);
  } finally {
    globalThis.setTimeout = originalSetTimeout;
  }
});

test('startup gate resumes readiness reporting and consumes queued reveal after a cancelled quit', async () => {
  const { form, native } = setup();
  native.visible = false;
  form.mode = 'handle';
  let shuttingDown = true;
  let ready = false;
  let pendingReveal = true;
  let readyCalls = 0;

  const gate = createCenterStartupGate({
    isHidden: () => true,
    form,
    showWindow: async () => { native.visible = true; },
    markReady: async () => {
      readyCalls += 1;
      ready = true;
      const pending = pendingReveal;
      pendingReveal = false;
      return pending;
    },
    shouldStop: () => shuttingDown,
  });

  const interrupted = await gate.restore('handle');
  assert.deepEqual(interrupted, { reported: false, pendingReveal: false });
  assert.equal(readyCalls, 0);
  assert.equal(ready, false);
  assert.equal(native.visible, false);

  // Quit or update save is cancelled: resume opens the native reveal gate and shows Center.
  shuttingDown = false;
  const resumed = await gate.resume();
  assert.deepEqual(resumed, { reported: true, pendingReveal: true });
  assert.equal(readyCalls, 1);
  assert.equal(ready, true);
  assert.equal(pendingReveal, false);
  assert.equal(native.visible, true);
  assert.equal(form.mode, 'window');

  // Calling resume again after completion is a no-op.
  await gate.resume();
  assert.equal(readyCalls, 1);
});

test('startup gate honors a pending reveal deferred mid-IPC once quit fails or cancels', async () => {
  const { form, native } = setup();
  native.visible = false;
  let shuttingDown = false;
  let readyCalls = 0;
  let resolveReady;

  const gate = createCenterStartupGate({
    isHidden: () => false,
    form,
    showWindow: async () => { native.visible = true; },
    markReady: () => {
      readyCalls += 1;
      return new Promise(resolve => { resolveReady = resolve; });
    },
    shouldStop: () => shuttingDown,
  });

  const restoring = gate.restore('handle');
  await tick();
  await tick();
  assert.equal(form.mode, 'handle');
  assert.equal(readyCalls, 1);

  // Quit starts while main_window_ready is already in flight and returns pendingReveal=true.
  shuttingDown = true;
  resolveReady(true);
  const first = await restoring;
  assert.deepEqual(first, { reported: true, pendingReveal: true });
  assert.equal(native.visible, false, 'window stays hidden while quit is in progress');
  assert.equal(form.mode, 'handle');

  // Once quit fails or is cancelled, resume expands Center without re-invoking main_window_ready.
  shuttingDown = false;
  await gate.resume();
  assert.equal(readyCalls, 1);
  assert.equal(form.mode, 'window');
  assert.equal(native.visible, true);
  assert.equal(native.dockVisible, false);
});

test('error recovery interrupted by quit resumes readiness and reveals window cleanly on cancel', async () => {
  const { form, native } = setup();
  native.visible = false;
  form.mode = 'handle'; // Loaded from localStorage before setup threw, so no dock exists.
  let shuttingDown = true;
  let readyCalls = 0;

  const gate = createCenterStartupGate({
    isHidden: () => false,
    form,
    showWindow: async () => { native.visible = true; },
    markReady: async () => { readyCalls += 1; return false; },
    shouldStop: () => shuttingDown,
  });

  await gate.recoverAfterError();
  assert.equal(readyCalls, 0);
  assert.equal(native.visible, false);

  shuttingDown = false;
  await gate.resume();
  assert.equal(readyCalls, 1);
  assert.equal(form.mode, 'window');
  assert.equal(native.visible, true);
});

test('desktop restore queue resumes only remaining notes after quit cancel or failure and never reopens completed ones', async () => {
  const notes = [
    { id: 'n1', lifecycle: 'active', placement: 'desktop' },
    { id: 'n2', lifecycle: 'active', placement: 'desktop' },
    { id: 'n3', lifecycle: 'active', placement: 'center' },
  ];
  let shuttingDown = true;
  let pendingQuit = true;
  const opened = [];

  // Case 1: Quit interrupts before any desktop note opens.
  const queue1 = createDesktopRestoreQueue({
    isHidden: () => false,
    getNotes: () => notes,
    openNote: async note => { opened.push(note.id); },
    hasPendingQuit: async () => pendingQuit,
    shouldStop: () => shuttingDown,
  });
  await queue1.start();
  assert.deepEqual(opened, []);
  assert.equal(queue1.finished, false);

  shuttingDown = false;
  pendingQuit = false;
  await queue1.resume();
  assert.deepEqual(opened, ['n1', 'n2']);
  assert.equal(queue1.finished, true);

  // Subsequent quit-cancel after completion does not reopen anything.
  await queue1.resume();
  assert.deepEqual(opened, ['n1', 'n2']);

  // Case 2: Quit interrupts mid-loop after n1 opened; resume opens only n2, not n1 again.
  const opened2 = [];
  let stopMid = false;
  const queue2 = createDesktopRestoreQueue({
    isHidden: () => false,
    getNotes: () => notes,
    openNote: async note => {
      opened2.push(note.id);
      if (note.id === 'n1') stopMid = true;
    },
    shouldStop: () => stopMid,
  });
  await queue2.start();
  assert.deepEqual(opened2, ['n1']);
  assert.equal(queue2.finished, false);

  stopMid = false;
  await queue2.resume();
  assert.deepEqual(opened2, ['n1', 'n2']);
  assert.equal(queue2.finished, true);

  // Case 3: Hidden startup never restores desktop notes even if resumed.
  const openedHidden = [];
  const queue3 = createDesktopRestoreQueue({
    isHidden: () => true,
    getNotes: () => notes,
    openNote: async note => { openedHidden.push(note.id); },
  });
  await queue3.start();
  await queue3.resume();
  assert.deepEqual(openedHidden, []);
  assert.equal(queue3.finished, true);
});
