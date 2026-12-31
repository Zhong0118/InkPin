// The note center's window form: a normal window that collapses straight to an edge
// handle (or a free strip). The hidden window always keeps
// its normal frame, so any outside show (tray, relaunch, shortcut) restores it as is.
import { invoke } from '@tauri-apps/api/core';
import { emitTo, listen } from '@tauri-apps/api/event';
import { getCurrentWindow, availableMonitors, LogicalPosition, LogicalSize, PhysicalPosition } from '@tauri-apps/api/window';
import { WebviewWindow } from '@tauri-apps/api/webviewWindow';
import { animateWindow, canAnimateWindow } from './nativeMotion';
import { isMacPlatform } from './settings';
import { displayFor, normalizeBounds, normalizeDisplays, type Bounds, type Display } from './windowGeometry';
import { edgeLayout } from './edgeQueue';
import { hideNativeWindow, showNativeWindow, shownDesktopNotes, waitForWindowCreated } from './windowVisibility';
import type { PinNote } from './notesStore';
import { CENTER_WINDOW_MIN, barBounds, detachedBounds, dockAt, dockDisplay, handleBounds, isResize, migrateSession, nearestSide,
  restoreFrame, snapSide, validWindow, LIST_WIDTH, type CenterDock, type CenterMode, type CenterSide, type Range } from './centerLayout';

const STORE = 'pinnote.center';
const mac = isMacPlatform();
type Pointer = { x: number; y: number };
type DockAction = { action: 'expand' | 'new' | 'detach' | 'drag' | 'drop' | 'cancel' | 'moved'; pointer?: Pointer };

export type CenterFormHost = {
  /** Save the open draft before the window changes form. */
  persist: () => Promise<void>;
  notes: () => PinNote[];
  title: () => string;
  status: (text: string) => void;
  edgeSnap: () => boolean;
  /** Optional guard to abort queued window transitions once shutdown/update begins. */
  canTransition?: () => boolean;
  /**
   * Hold the page at `size` (CSS px) and scale it, so a shrinking or growing window shows the
   * whole page scaled instead of reflowing it. `ms` 0 applies at once; `null` lets it go.
   */
  morph?: (m: { size: { width: number; height: number }; scale: number; ms: number; curve: string } | null) => void;
};

// The native curves (see animate_note_window) as CSS, so page and window move together.
const CSS_CURVE = { out: 'cubic-bezier(.2,.85,.25,1)', inOut: 'cubic-bezier(.45,0,.2,1)', in: 'cubic-bezier(.4,0,1,1)' } as const;
/** How small the window gets as it flies into the handle or strip (and grows back from). */
const MORPH_SCALE = 0.22;


export class CenterForm {
  mode = $state<CenterMode>('window');
  dock = $state<CenterDock>({ display: '', side: 'right', ratio: 0.78 });
  pinned = $state(false);
  /** Shown while a drag would collapse the window into a handle on that side. */
  snapHint = $state<CenterSide | null>(null);
  tabs: string[] = [];
  selected = '';
  order: string[] = [];
  listWidth = LIST_WIDTH.default;
  /** The remembered normal frame (outer, normalized). */
  normal: Bounds | undefined;
  #busy = false;
  #programmaticUntil = 0;
  #tracking = false;
  #rememberTimer: ReturnType<typeof setTimeout> | undefined;
  #dockKind: 'bar' | 'handle' | undefined;
  #detaching: Promise<void> | undefined;
  constructor(private host: CenterFormHost) {}

  // ---- persistence ----
  restore() {
    let raw: unknown;
    try { raw = JSON.parse(localStorage.getItem(STORE) ?? '{}'); } catch { raw = {}; }
    const session = migrateSession(raw);
    this.mode = session.mode; this.dock = session.dock; this.pinned = session.pinned;
    this.normal = session.window; this.tabs = session.tabs; this.selected = session.selected;
    this.order = session.order; this.listWidth = session.listWidth;
    return session;
  }
  save() {
    try {
      localStorage.setItem(STORE, JSON.stringify({ mode: this.mode, dock: this.dock, pinned: this.pinned,
        window: this.normal, tabs: this.tabs, selected: this.selected, order: this.order, listWidth: this.listWidth }));
    } catch { /* storage full: only the remembered layout is lost */ }
  }

  // ---- native helpers ----
  async displays(): Promise<Display[]> { return normalizeDisplays(await availableMonitors(), mac); }
  async readOuter() {
    const win = getCurrentWindow();
    const [p, outer, inner, scale] = await Promise.all([win.outerPosition(), win.outerSize(), win.innerSize(), win.scaleFactor()]);
    const o = outer.toLogical(scale), i = inner.toLogical(scale);
    return { bounds: normalizeBounds({ x: p.x, y: p.y, width: o.width, height: o.height, scaleFactor: scale }, mac),
      chrome: { width: o.width - i.width, height: o.height - i.height } };
  }
  /** Marks the next window events as ours, so they neither overwrite the remembered frame nor snap. */
  #quiet(ms: number) { this.#programmaticUntil = Math.max(this.#programmaticUntil, Date.now() + ms); }
  async applyOuter(bounds: Bounds) {
    this.#quiet(400);
    const win = getCurrentWindow();
    if (mac) { await animateWindow({ bounds, duration: 0 }); return; }
    const { chrome } = await this.readOuter();
    const chromeW = Math.max(0, chrome.width);
    const chromeH = Math.max(0, chrome.height);
    const position = new PhysicalPosition(bounds.x, bounds.y);
    await win.setPosition(position);
    await win.setSize(new LogicalSize(
      Math.max(CENTER_WINDOW_MIN.width, bounds.width - chromeW),
      Math.max(CENTER_WINDOW_MIN.height, bounds.height - chromeH),
    ));
    await win.setPosition(position);
  }
  async #animate(options: Parameters<typeof animateWindow>[0]) {
    this.#quiet((options.duration ?? 0) + 400);
    if (canAnimateWindow() || options.duration === 0) await animateWindow(options);
  }
  #nudge(b: Bounds, toward: CenterSide | 'up', d = 24): Bounds {
    return toward === 'up' ? { ...b, y: b.y + 8 * b.scaleFactor } : { ...b, x: b.x + (toward === 'left' ? -d : d) * b.scaleFactor };
  }
  /** A frame `scale` times the size of `b`, centred on the middle of `at`. */
  #shrunk(b: Bounds, at: Bounds, scale = MORPH_SCALE): Bounds {
    const width = Math.max(48, Math.round(b.width * scale)), height = Math.max(48, Math.round(b.height * scale));
    const cx = at.x + at.width * at.scaleFactor / 2, cy = at.y + at.height * at.scaleFactor / 2;
    return { ...b, x: Math.round(cx - width * b.scaleFactor / 2), y: Math.round(cy - height * b.scaleFactor / 2), width, height };
  }
  /** Page size inside an outer frame (the overlay title bar adds no chrome on macOS). */
  async #pageSize(b: Bounds) {
    const { chrome } = await this.readOuter();
    return { width: b.width - chrome.width, height: b.height - chrome.height };
  }
  /**
   * Grow out of the handle or strip at `from` into `to`: the page is scaled with the window,
   * so it reads as the same page getting bigger rather than reflowing on the way.
   */
  async #grow(to: Bounds, from: Bounds | undefined, toward: CenterSide | 'up') {
    const win = getCurrentWindow(), morph = this.host.morph, ms = 300;
    if (!canAnimateWindow() || !morph || !from) { await this.#showFaded(to, this.#nudge(to, toward), 240); return; }
    const size = await this.#pageSize(to), start = this.#shrunk(to, from);
    morph({ size, scale: start.width / to.width, ms: 0, curve: CSS_CURVE.out });
    try {
      await this.#animate({ bounds: start, alpha: 0, duration: 0 });
      await showNativeWindow(win);
      morph({ size, scale: 1, ms, curve: CSS_CURVE.out });
      await this.#animate({ bounds: to, alpha: 1, duration: ms, curve: 'out' });
    } finally { morph(null); }
  }
  async #showFaded(to: Bounds, from: Bounds = to, ms = 240) {
    const win = getCurrentWindow();
    if (!canAnimateWindow()) { await this.applyOuter(to); await showNativeWindow(win); return; }
    await this.#animate({ bounds: from, alpha: 0, duration: 0 });
    await showNativeWindow(win);
    await this.#animate({ bounds: to, alpha: 1, duration: ms, curve: 'out' });
  }
  /**
   * Fade a short way toward `side` from where the window is now (`from`, e.g. where a
   * drag was released), hide, then park the hidden frame at `restore` for the next show.
   * The exit motion never travels to the remembered frame.
   */
  async #hideFaded(from: Bounds, restore: Bounds, toward: CenterSide | 'up', into?: Bounds) {
    const win = getCurrentWindow(), morph = this.host.morph;
    if (canAnimateWindow() && into && morph) {
      // Shrink along the way into the handle or strip, fading as it goes.
      const end = this.#shrunk(from, into), ms = 280, size = await this.#pageSize(from);
      morph({ size, scale: 1, ms: 0, curve: CSS_CURVE.inOut });
      try {
        morph({ size, scale: end.width / from.width, ms, curve: CSS_CURVE.inOut });
        await this.#animate({ bounds: end, alpha: 0, duration: ms, curve: 'inOut' });
        await hideNativeWindow(win);
      } finally { morph(null); }
    } else {
      if (canAnimateWindow()) await this.#animate({ bounds: this.#nudge(from, toward), alpha: 0, duration: 170, curve: 'in' });
      await hideNativeWindow(win);
    }
    if (mac) await this.#animate({ alpha: 1, duration: 0 });
    else if (Math.abs(from.x - restore.x) <= 1 && Math.abs(from.y - restore.y) <= 1
      && Math.abs(from.width - restore.width) <= 1 && Math.abs(from.height - restore.height) <= 1) return;
    await this.applyOuter(restore);
  }

  // ---- the handle/strip proxy window ----
  /** Note tabs on the dock's edge; the handle keeps clear of them. */
  async #tabRanges(displays: Display[], dock = this.dock): Promise<Range[]> {
    const display = dockDisplay(dock, displays);
    return [...edgeLayout(this.host.notes(), displays, await shownDesktopNotes()).values()]
      .filter(s => !s.overflow && s.side === dock.side && s.display === display)
      .map(s => ({ top: s.bounds.y, bottom: s.bounds.y + s.bounds.height * s.bounds.scaleFactor }));
  }
  async handleFrame(dock = this.dock) {
    const displays = await this.displays();
    return handleBounds(dock, displays, await this.#tabRanges(displays, dock));
  }
  async syncDock() {
    if (!this.#dockKind) return;
    await emitTo('center-dock', 'center-dock-state', { kind: this.#dockKind, side: this.dock.side, title: this.host.title(),
      count: this.host.notes().filter(n => n.lifecycle === 'active').length });
  }
  async #showDock(kind: 'bar' | 'handle', bounds: Bounds) {
    let dock = await WebviewWindow.getByLabel('center-dock');
    let ready: Promise<void> | undefined;
    let cleanupReady: (() => void) | undefined;
    try {
      if (!dock) {
        let resolveReady!: () => void;
        let settledReady = false;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const done = () => { if (!settledReady) { settledReady = true; resolveReady(); } };
        ready = new Promise<void>(resolve => { resolveReady = resolve; });
        const unlisten = await listen('center-dock-hello', done).catch(() => undefined);
        cleanupReady = () => { if (timer !== undefined) clearTimeout(timer); unlisten?.(); done(); };
        dock = new WebviewWindow('center-dock', { url: '/dock', title: 'InkPin', width: bounds.width, height: bounds.height, decorations: false,
          transparent: true, backgroundColor: '#00000000', shadow: false, resizable: false, alwaysOnTop: this.pinned, skipTaskbar: true,
          visible: false, focus: false, visibleOnAllWorkspaces: mac });
        await waitForWindowCreated(dock, 5000);
        // Start the handshake fallback timer only after native creation succeeds,
        // while keeping the listener registered beforehand so an early hello is never missed.
        if (!settledReady) timer = setTimeout(done, 2000);
      }
      this.#dockKind = kind;
      // The proxy follows the center's own pin: it never floats above other apps on its own.
      await dock.setAlwaysOnTop(this.pinned);
      await dock.setSize(new LogicalSize(bounds.width, bounds.height));
      await dock.setPosition(mac ? new LogicalPosition(bounds.x, bounds.y) : new PhysicalPosition(bounds.x, bounds.y));
      if (ready) await ready;
      await this.syncDock();
      await showNativeWindow(dock);
    } finally {
      cleanupReady?.();
    }
  }
  /** Where the handle or strip is now (it may have been dragged since). */
  async #dockFrame(): Promise<Bounds | undefined> {
    try {
      const dock = await WebviewWindow.getByLabel('center-dock');
      if (!dock || !await dock.isVisible()) return undefined;
      const [p, size, scale] = await Promise.all([dock.outerPosition(), dock.outerSize(), dock.scaleFactor()]);
      const s = size.toLogical(scale);
      return normalizeBounds({ x: p.x, y: p.y, width: s.width, height: s.height, scaleFactor: scale }, mac);
    } catch { return undefined; }
  }
  async #hideDock() {
    this.#dockKind = undefined;
    const dock = await WebviewWindow.getByLabel('center-dock');
    if (dock) await hideNativeWindow(dock);
  }
  /** Re-place the handle after its display, work area or neighbouring tabs changed. */
  async relayoutHandle() {
    if (this.mode === 'window' || this.#busy) return;
    const displays = await this.displays();
    // The hidden normal frame follows display changes too, so a later show lands on screen.
    if (this.normal && !validWindow(this.normal, displays)) {
      this.normal = restoreFrame(this.normal, this.normal, displays);
      await this.applyOuter(this.normal); this.save();
    }
    if (this.mode !== 'handle') return;
    const dock = await WebviewWindow.getByLabel('center-dock');
    const b = handleBounds(this.dock, displays, await this.#tabRanges(displays));
    await dock?.setPosition(mac ? new LogicalPosition(b.x, b.y) : new PhysicalPosition(b.x, b.y));
  }

  // ---- transitions ----
  #next: (() => Promise<void>) | undefined;
  #focusOnly = false;
  #aborted = false;
  /** True when the most recent transition exited early because `canTransition()` returned false. */
  get aborted() { return this.#aborted; }
  /** One transition at a time; a request made meanwhile replaces any older queued one,
   * so rapid clicks settle on the latest intent instead of replaying every step. */
  async #run(step: () => Promise<void>) {
    if (this.#busy) { this.#next = step; return; }
    this.#busy = true;
    try {
      for (let current: (() => Promise<void>) | undefined = step; current; current = this.#next, this.#next = undefined) {
        this.#aborted = false;
        try { await current(); }
        catch (error) {
          this.host.status(`窗口切换失败：${error}`);
          if (!this.#focusOnly && this.normal) {
            const displays = await this.displays().catch(() => []);
            const target = displays.length ? restoreFrame(this.normal, this.normal, displays) : this.normal;
            await getCurrentWindow().setMinSize(new LogicalSize(CENTER_WINDOW_MIN.width, CENTER_WINDOW_MIN.height)).catch(() => {});
            await this.applyOuter(target).catch(() => {});
          }
          if (!this.#focusOnly) {
            if (mac) await animateWindow({ alpha: 1, duration: 0 }).catch(() => {});
            await showNativeWindow(getCurrentWindow()).catch(() => {});
          }
          this.mode = 'window';
          try { await this.#hideDock(); }
          catch {
            console.warn('重试隐藏便签中心小条');
            await this.#hideDock().catch(() => this.host.status('无法隐藏便签中心小条，请重新收起再展开'));
          }
        } finally {
          this.#focusOnly = false;
        }
      }
    } finally { this.#busy = false; this.save(); }
  }
  /**
   * Collapse straight to the edge handle. `pointer` comes from a drag released at an edge;
   * `normal` is the frame to come back to (the one before that drag); `dock` re-docks exactly.
   */
  collapse(side?: CenterSide, pointer?: Pointer, normal?: Bounds, dock?: CenterDock) {
    return this.#run(async () => {
      if (this.host.canTransition && !this.host.canTransition()) { this.#aborted = true; return; }
      if (this.mode === 'handle' && side && side !== this.dock.side) {
        this.dock = { ...this.dock, side };
        await this.#showDock('handle', await this.handleFrame());
        return;
      }
      if (this.mode !== 'window') return;
      if (!await this.#saved()) return;
      if (this.host.canTransition && !this.host.canTransition()) { this.#aborted = true; return; }
      const current = (await this.readOuter()).bounds;
      const displays = await this.displays();
      const keep = restoreFrame(normal, current, displays);
      this.normal = keep;
      const nextSide = side ?? dock?.side ?? nearestSide(current, displayFor(current, displays) ?? displays[0]);
      this.dock = dock ?? (pointer ? dockAt(pointer, nextSide, displays)
        : { ...this.dock, side: nextSide, display: dockAt({ x: current.x + current.width * current.scaleFactor / 2, y: current.y }, nextSide, displays).display });
      const handle = await this.handleFrame();
      if (this.host.canTransition && !this.host.canTransition()) { this.#aborted = true; return; }
      await this.#showDock('handle', handle);
      if (this.host.canTransition && !this.host.canTransition()) {
        this.#aborted = true;
        await this.#hideDock().catch(() => {});
        return;
      }
      await this.#hideFaded(current, keep, nextSide, handle);
      this.mode = 'handle';
      this.host.status('已收起到边缘 · 点击把手恢复');
    });
  }
  collapseToBar() {
    return this.#run(async () => {
      if (this.host.canTransition && !this.host.canTransition()) { this.#aborted = true; return; }
      if (this.mode !== 'window') return;
      if (!await this.#saved()) return;
      if (this.host.canTransition && !this.host.canTransition()) { this.#aborted = true; return; }
      const current = (await this.readOuter()).bounds;
      const displays = await this.displays();
      this.normal = restoreFrame(current, current, displays);
      const bar = barBounds(current, displays);
      if (this.host.canTransition && !this.host.canTransition()) { this.#aborted = true; return; }
      await this.#showDock('bar', bar);
      if (this.host.canTransition && !this.host.canTransition()) {
        this.#aborted = true;
        await this.#hideDock().catch(() => {});
        return;
      }
      await this.#hideFaded(current, this.normal, 'up', bar);
      this.mode = 'bar';
      this.host.status('已收起为条 · 点击条恢复');
    });
  }
  /**
   * The open draft must be saved before the window hides: a failed save or an open version
   * conflict keeps the center expanded, so its banner and retry stay in view.
   */
  async #saved() {
    try { await this.host.persist(); return true; }
    catch (error) {
      await this.#hideDock();
      this.host.status(String((error as Error)?.message ?? error).startsWith('VERSION_CONFLICT') ? '先处理版本冲突，再收起' : '草稿未保存，便签中心保持展开 · 重试后再收起');
      return false;
    }
  }
  /** Restore the remembered normal frame from the handle or strip. */
  expand() {
    return this.#run(async () => {
      if (this.mode === 'window') { await showNativeWindow(getCurrentWindow(), true); return; }
      const from = this.mode;
      const displays = await this.displays();
      // The remembered frame, or (if it was lost) the hidden one, always on an available display.
      const target = restoreFrame(this.normal, (await this.readOuter()).bounds, displays);
      this.normal = target;
      await getCurrentWindow().setMinSize(new LogicalSize(CENTER_WINDOW_MIN.width, CENTER_WINDOW_MIN.height));
      await this.#grow(target, await this.#dockFrame(), from === 'handle' ? this.dock.side : 'up');
      await this.#hideDock();
      this.mode = 'window';
      await getCurrentWindow().setFocus();
      this.host.status('已恢复便签中心');
    });
  }
  /** Only explicit reveals can interrupt a transition or show the native window. */
  async adoptShown(fromExternalReveal = false) {
    if (this.#detaching || (!fromExternalReveal && (this.#busy || this.mode === 'window'))) return;
    return this.#run(async () => {
      const win = getCurrentWindow();
      this.#focusOnly = !fromExternalReveal;
      if (!fromExternalReveal && win.isVisible && !await win.isVisible().catch(() => false)) return;
      this.mode = 'window';
      if (fromExternalReveal && mac) await animateWindow({ alpha: 1, duration: 0 }).catch(() => {});
      // A display may have gone while hidden: pull the frame back onto one.
      const displays = await this.displays();
      const { bounds } = await this.readOuter();
      if (!validWindow(bounds, displays)) await this.applyOuter(restoreFrame(this.normal, bounds, displays));
      if (fromExternalReveal) await showNativeWindow(win, true);
      await this.#hideDock();
    });
  }
  async setPinned(next: boolean) {
    const previous = this.pinned;
    this.pinned = next;
    try {
      await getCurrentWindow().setAlwaysOnTop(next);
      await (await WebviewWindow.getByLabel('center-dock'))?.setAlwaysOnTop(next);
      this.host.status(next ? '窗口已置顶' : '已取消窗口置顶');
    } catch (error) { this.pinned = previous; this.host.status(`置顶失败：${error}`); }
    this.save();
  }

  // ---- handle drag (events from the dock page) ----
  async dockAction({ action, pointer }: DockAction) {
    if (action === 'expand') return this.expand();
    if (action === 'moved' && pointer && this.mode === 'handle') {
      this.dock = dockAt(pointer, this.dock.side, await this.displays()); this.save();
      return this.relayoutHandle();
    }
    if (action === 'detach' && pointer && this.mode === 'handle' && !this.#busy) {
      this.#busy = true;
      this.#gesture++;
      this.#detachDock = this.dock;
      this.#detaching = (async () => {
        const displays = await this.displays();
        const size = this.normal ?? (await this.readOuter()).bounds;
        const target = detachedBounds({ width: size.width, height: size.height }, pointer, this.dock.side, displays);
        await this.#animate({ bounds: target, alpha: 0, duration: 0 });
        await showNativeWindow(getCurrentWindow());
        await this.#animate({ alpha: 1, duration: 120, curve: 'out' });
        this.mode = 'window';
      })().catch(error => { this.host.status(`展开失败：${error}`); });
      return;
    }
    if (action === 'drag' && pointer && this.#detaching) {
      const gesture = this.#gesture;
      await this.#detaching;
      return this.#dragTo(pointer, gesture);
    }
    if (action === 'drop' && this.#detaching) {
      await this.#detaching;
      // Release ends the gesture: drag steps still in flight must not move the window after it.
      const gesture = ++this.#gesture;
      if (pointer) await this.#dragTo(pointer, gesture);
      await this.#moves;
      const side = this.snapHint;
      this.#detaching = undefined; this.#busy = false; this.snapHint = null;
      if (side && this.mode === 'window') {
        // Released at an edge (this one, the other one, or on another display): dock there.
        // The frame to come back to stays the one from before the handle was pulled out.
        return this.collapse(side, pointer, this.normal);
      }
      // Released in the open: a free window where it was dropped, remembered as normal.
      this.normal = (await this.readOuter()).bounds;
      await this.#hideDock();
      await getCurrentWindow().setFocus();
      this.save();
      return;
    }
    if (action === 'cancel' && this.#detaching) {
      // A cancelled pull (Escape, lost pointer) goes back to the handle it came from.
      await this.#detaching;
      this.#gesture++;
      await this.#moves;
      const dock = this.#detachDock;
      this.#detaching = undefined; this.#busy = false; this.snapHint = null;
      return this.collapse(dock?.side, undefined, this.normal, dock);
    }
  }
  #detachDock: CenterDock | undefined;
  /** Bumped on detach, drop and cancel: a drag step from an ended gesture is dropped. */
  #gesture = 0;
  /** Window moves of a pull-out, applied strictly in order. */
  #moves: Promise<unknown> = Promise.resolve();
  async #dragTo(pointer: Pointer, gesture: number) {
    if (gesture !== this.#gesture) return;
    const displays = await this.displays();
    const size = this.normal ?? (await this.readOuter()).bounds;
    if (gesture !== this.#gesture) return; // released or cancelled while measuring
    const target = detachedBounds({ width: size.width, height: size.height }, pointer, this.#detachDock?.side ?? this.dock.side, displays);
    // The same gesture may carry the window to another edge or display: hint where it would dock.
    this.snapHint = this.host.edgeSnap() ? snapSide(target, pointer, displays) : null;
    const move = this.#moves.then(() => gesture === this.#gesture ? this.applyOuter(target) : undefined);
    this.#moves = move.catch(() => undefined);
    return move;
  }

  // ---- user moves/resizes of the normal window ----
  /** Call from the window's moved/resized events. Programmatic changes are ignored. */
  windowChanged(kind: 'moved' | 'resized' = 'moved') {
    if (this.mode !== 'window' || this.#busy || Date.now() < this.#programmaticUntil) return;
    // Only a move can be a drag toward an edge; a resize never snaps.
    if (kind === 'moved' && !this.#tracking && this.host.edgeSnap()) void this.#trackDrag();
    clearTimeout(this.#rememberTimer);
    this.#rememberTimer = setTimeout(() => void this.#remember(), 200);
  }
  async #remember() {
    if (this.mode !== 'window' || this.#busy || this.#tracking || Date.now() < this.#programmaticUntil) return;
    const { bounds } = await this.readOuter();
    if (validWindow(bounds, await this.displays())) { this.normal = bounds; this.save(); }
  }
  /** Follows a native title-bar drag until release, hinting and then snapping at an edge. */
  async #trackDrag() {
    const first = await invoke<{ pressed: boolean; x?: number; y?: number }>('pointer_state').catch(() => ({ pressed: false }));
    if (!first.pressed) return;
    this.#tracking = true;
    const start = this.normal;
    const startFrame = (await this.readOuter()).bounds;
    let side: CenterSide | null = null;
    let pointer: Pointer | undefined;
    let resizing = false;
    try {
      for (;;) {
        const state = await invoke<{ pressed: boolean; x?: number; y?: number }>('pointer_state');
        if (state.x != null && state.y != null) pointer = { x: state.x, y: state.y };
        const frame = (await this.readOuter()).bounds;
        // Dragging a border at the screen edge changes the size: that is a resize, not a snap.
        resizing ||= isResize(startFrame, frame);
        side = resizing || this.mode !== 'window' || Date.now() < this.#programmaticUntil ? null : snapSide(frame, pointer, await this.displays());
        this.snapHint = side;
        if (!state.pressed) break;
        await new Promise(r => setTimeout(r, 50));
      }
    } finally { this.#tracking = false; this.snapHint = null; }
    // Collapse from where it was released; the frame from before the drag is the one to come back to.
    if (side && this.mode === 'window') await this.collapse(side, pointer, start);
    else void this.#remember();
  }
}

const DEFAULT_READY_ATTEMPTS = 5;
const DEFAULT_READY_RETRY_MS = 150;

/**
 * Report startup readiness to the native reveal gate with bounded linear backoff so a transient
 * startup IPC failure never strands tray/relaunch/Reopen requests behind a closed gate.
 */
export async function reportMainWindowReady(
  invokeReady: () => Promise<boolean>,
  options: {
    attempts?: number;
    delayMs?: number;
    sleep?: (ms: number) => Promise<void>;
    shouldStop?: () => boolean;
  } = {},
): Promise<{ reported: boolean; pendingReveal: boolean }> {
  const attempts = Math.max(1, options.attempts ?? DEFAULT_READY_ATTEMPTS);
  const delayMs = Math.max(0, options.delayMs ?? DEFAULT_READY_RETRY_MS);
  const sleep = options.sleep ?? (ms => new Promise<void>(resolve => setTimeout(resolve, ms)));
  for (let attempt = 0; attempt < attempts; attempt++) {
    if (options.shouldStop?.()) return { reported: false, pendingReveal: false };
    try {
      const pendingReveal = Boolean(await invokeReady());
      return { reported: true, pendingReveal };
    } catch {
      if (attempt + 1 >= attempts || options.shouldStop?.()) break;
      await sleep(delayMs * (attempt + 1));
    }
  }
  return { reported: false, pendingReveal: false };
}

export type CenterStartupGateOptions = {
  isHidden: () => boolean | undefined;
  form: Pick<CenterForm, 'mode' | 'dock' | 'normal' | 'collapse' | 'collapseToBar' | 'expand'> & { aborted?: boolean };
  showWindow: () => Promise<void>;
  markReady: () => Promise<boolean>;
  readyAttempts?: number;
  readyRetryMs?: number;
  sleep?: (ms: number) => Promise<void>;
  shouldStop?: () => boolean;
};

/**
 * Coordinates Center startup restoration with the native reveal gate so:
 * - initial form restoration settles before `main_window_ready` opens the gate;
 * - transient `main_window_ready` IPC errors retry with bounded backoff;
 * - if a quit/update save interrupts readiness reporting or defers a pending reveal and is
 *   later cancelled or fails, `resume()` finishes opening the gate and honors the reveal.
 */
export function createCenterStartupGate(options: CenterStartupGateOptions) {
  let restored = false;
  let dockRestored = false;
  let pendingInitialForm: CenterMode | null = null;
  let reported = false;
  let deferredReveal = false;
  let inFlight: Promise<{ reported: boolean; pendingReveal: boolean }> | null = null;

  const applyInitialForm = async (collapsed: CenterMode) => {
    if (options.shouldStop?.()) {
      pendingInitialForm = collapsed;
      return false;
    }
    const previousMode = options.form.mode;
    options.form.mode = 'window';
    if (collapsed === 'handle') await options.form.collapse(options.form.dock.side, undefined, options.form.normal);
    else if (collapsed === 'bar') await options.form.collapseToBar();
    else await options.showWindow();
    const currentMode = options.form.mode as CenterMode;
    if (collapsed !== 'window' && currentMode !== collapsed && (options.shouldStop?.() || options.form.aborted)) {
      options.form.mode = previousMode;
      pendingInitialForm = collapsed;
      return false;
    }
    dockRestored = true;
    return true;
  };

  const revealIfAllowed = async () => {
    if (!deferredReveal || options.shouldStop?.()) return false;
    deferredReveal = false;
    if (options.isHidden() !== false || !dockRestored || options.form.mode === 'window') {
      options.form.mode = 'window';
      await options.showWindow();
    } else {
      await options.form.expand();
    }
    return true;
  };

  const reportAndReveal = async (): Promise<{ reported: boolean; pendingReveal: boolean }> => {
    if (inFlight) return inFlight;
    inFlight = (async () => {
      if (options.shouldStop?.()) return { reported, pendingReveal: deferredReveal };
      if (pendingInitialForm != null) {
        const nextForm = pendingInitialForm;
        pendingInitialForm = null;
        const applied = await applyInitialForm(nextForm);
        if (!applied || options.shouldStop?.()) return { reported, pendingReveal: deferredReveal };
      }
      let pendingReveal = deferredReveal;
      if (!reported) {
        const result = await reportMainWindowReady(options.markReady, {
          attempts: options.readyAttempts,
          delayMs: options.readyRetryMs,
          sleep: options.sleep,
          shouldStop: options.shouldStop,
        });
        reported = result.reported;
        if (result.pendingReveal) {
          deferredReveal = true;
          pendingReveal = true;
        }
      }
      await revealIfAllowed();
      return { reported, pendingReveal };
    })().finally(() => {
      inFlight = null;
    });
    return inFlight;
  };

  return {
    async restore(collapsed: CenterMode) {
      if (options.isHidden() === false) pendingInitialForm = collapsed;
      restored = true;
      return reportAndReveal();
    },
    async recoverAfterError() {
      pendingInitialForm = null;
      restored = true;
      if (options.isHidden() === false) deferredReveal = true;
      return reportAndReveal();
    },
    async resume() {
      if (inFlight) await inFlight.catch(() => undefined);
      if (!restored || (pendingInitialForm == null && reported && !deferredReveal) || options.shouldStop?.()) {
        return { reported, pendingReveal: deferredReveal };
      }
      return reportAndReveal();
    },
    get reported() { return reported; },
  };
}

/**
 * Drains the initial desktop note restoration queue once per visible startup.
 * If quit/update interrupts before all initial notes are restored, `resume()` finishes only
 * the remaining un-attempted notes once shutdown is cancelled or fails, and never re-runs
 * after startup restoration completes.
 */
export function createDesktopRestoreQueue<T extends { id: string; lifecycle: string; placement: string }>(options: {
  isHidden: () => boolean | undefined;
  getNotes: () => T[];
  openNote: (note: T) => Promise<void>;
  hasPendingQuit?: () => Promise<boolean>;
  shouldStop?: () => boolean;
  onError?: (error: unknown) => void;
}) {
  let initialized = false;
  let finished = false;
  let remainingIds: string[] = [];
  let inFlight: Promise<void> | null = null;

  const initIfNeeded = () => {
    if (initialized) return;
    initialized = true;
    if (options.isHidden() !== false) {
      finished = true;
      return;
    }
    remainingIds = options
      .getNotes()
      .filter(n => n.lifecycle === 'active' && n.placement === 'desktop')
      .map(n => n.id);
    if (remainingIds.length === 0) finished = true;
  };

  const drain = async (): Promise<void> => {
    if (inFlight) return inFlight;
    inFlight = (async () => {
      initIfNeeded();
      if (finished || options.shouldStop?.()) return;
      if (options.hasPendingQuit && await options.hasPendingQuit().catch(() => false)) return;
      while (remainingIds.length > 0) {
        if (options.shouldStop?.()) return;
        const id = remainingIds.shift()!;
        const note = options.getNotes().find(n => n.id === id);
        if (!note || note.lifecycle !== 'active' || note.placement !== 'desktop') continue;
        try {
          await options.openNote(note);
        } catch (error) {
          if (!options.shouldStop?.()) options.onError?.(error);
        }
      }
      finished = true;
    })().finally(() => {
      inFlight = null;
    });
    return inFlight;
  };

  return {
    start() {
      return drain();
    },
    async resume() {
      if (inFlight) await inFlight.catch(() => undefined);
      if (!initialized || finished || options.shouldStop?.()) return;
      return drain();
    },
    get finished() { return finished; },
  };
}

/**
 * Serializes Center page actions with close-to-edge and explicit reopen requests (tray New Note,
 * Open Note, Settings, clipboard note) so reopen requests arriving during an active collapse are
 * never dropped or executed behind a hiding window.
 */
export function createCenterActionQueue(options: {
  canRun?: () => boolean;
  onBusyChange?: (busy: boolean) => void;
  afterStep?: () => Promise<void>;
  onError?: (error: unknown) => void;
}) {
  let busy = false;
  let pendingClose: (() => Promise<void>) | null = null;
  const pendingActions: (() => Promise<void>)[] = [];

  const setBusy = (next: boolean) => {
    busy = next;
    options.onBusyChange?.(next);
  };

  const drain = async (first?: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    try {
      let current: (() => Promise<void>) | undefined = first ?? (async () => {});
      while (current) {
        try {
          await current();
          if (options.afterStep) await options.afterStep();
        } catch (error) {
          pendingClose = null;
          options.onError?.(error);
        }
        if (options.canRun && !options.canRun()) {
          pendingActions.length = 0;
          pendingClose = null;
          break;
        }
        if (pendingActions.length > 0) {
          current = pendingActions.shift();
        } else if (pendingClose) {
          current = pendingClose;
          pendingClose = null;
        } else {
          current = undefined;
        }
      }
    } finally {
      pendingActions.length = 0;
      pendingClose = null;
      setBusy(false);
    }
  };

  return {
    get busy() { return busy; },
    run(action?: () => Promise<void>) {
      return drain(action);
    },
    queueReopen(action: () => Promise<void>) {
      if (options.canRun && !options.canRun()) return Promise.resolve();
      pendingClose = null;
      if (busy) {
        pendingActions.push(action);
        return Promise.resolve();
      }
      return drain(action);
    },
    queueClose(action: () => Promise<void>) {
      if (options.canRun && !options.canRun()) return Promise.resolve();
      pendingActions.length = 0;
      if (busy) {
        pendingClose = action;
        return Promise.resolve();
      }
      return drain(action);
    },
    cancelPendingClose() {
      pendingClose = null;
    },
    clearPending() {
      pendingActions.length = 0;
      pendingClose = null;
    },
  };
}

/**
 * Restore the center window's initial form before opening the native reveal gate,
 * then honor any tray/relaunch/Reopen reveal queued while startup was in flight.
 */
export function restoreCenterStartup(options: {
  hidden: boolean | undefined;
  collapsed: CenterMode;
  form: Pick<CenterForm, 'mode' | 'dock' | 'normal' | 'collapse' | 'collapseToBar' | 'expand'>;
  showWindow: () => Promise<void>;
  markReady: () => Promise<boolean>;
  readyAttempts?: number;
  readyRetryMs?: number;
  sleep?: (ms: number) => Promise<void>;
  shouldStop?: () => boolean;
}) {
  return createCenterStartupGate({
    isHidden: () => options.hidden,
    form: options.form,
    showWindow: options.showWindow,
    markReady: options.markReady,
    readyAttempts: options.readyAttempts,
    readyRetryMs: options.readyRetryMs,
    sleep: options.sleep,
    shouldStop: options.shouldStop,
  }).restore(options.collapsed);
}
