import type { UnlistenFn } from "@tauri-apps/api/event";
import { listenWindowCommand, requestWindowCommand } from "./windowCommand";
import { invoke } from "@tauri-apps/api/core";
import type { NoteWindowState } from './notesStore';

const REQUEST_EVENT = "window-visibility-request";
const ACK_EVENT = "window-visibility-complete";
type VisibilityRequest = { visible: boolean; layout?: NoteWindowState };
export type NativeWindowLike = {
  label: string;
  show: () => Promise<void>;
  hide: () => Promise<void>;
  setFocus?: () => Promise<void>;
};

export type CreatedWindowLike = {
  once: (event: string, handler: (event: { payload: unknown }) => void) => Promise<UnlistenFn> | UnlistenFn | void;
};

const DEFAULT_CREATE_TIMEOUT_MS = 10000;

export function isMissingNativeCommand(error: unknown) {
  const message = error instanceof Error ? error.message : String(error ?? '');
  return /command\s+.*not found|unknown command|__TAURI_INTERNALS__/i.test(message);
}

/** Includes overflowed tabs so they can take a slot when another note leaves. */
export async function shownDesktopNotes() {
  return new Set(await invoke<string[]>('shown_desktop_notes'));
}
export function setDesktopVisibility(shown: boolean) {
  return invoke<void>('set_desktop_visibility', { shown });
}

/**
 * Show a native window atomically on the Rust main thread (unminimize + show +
 * Windows WebView2 surface refresh + optional focus). Falls back to JS Window API only when
 * running against browser/test mocks that do not implement the custom command.
 */
export async function showNativeWindow(win: NativeWindowLike, focus = false) {
  const handled = await invoke<boolean>('show_native_window', { label: win.label, focus }).catch(error => {
    if (isMissingNativeCommand(error)) return false;
    throw error;
  });
  if (handled === true) return;
  await win.show();
  if (focus && win.setFocus) await win.setFocus();
}

/** Hide a native window and sync platform state atomically on the Rust main thread. */
export async function hideNativeWindow(win: NativeWindowLike) {
  const handled = await invoke<boolean>('hide_native_window', { label: win.label }).catch(error => {
    if (isMissingNativeCommand(error)) return false;
    throw error;
  });
  if (handled === true) return;
  await win.hide();
}

/** Bound native WebviewWindow creation and clean up both listeners regardless of outcome. */
export function waitForWindowCreated(
  target: CreatedWindowLike,
  timeoutMs = DEFAULT_CREATE_TIMEOUT_MS,
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    const unlisteners: Promise<UnlistenFn | void>[] = [];
    const cleanup = () => {
      clearTimeout(timer);
      for (const pending of unlisteners) {
        void pending.then(unlisten => unlisten?.()).catch(() => undefined);
      }
    };
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      cleanup();
      fn();
    };
    const timer = setTimeout(() => finish(() => reject(new Error('创建窗口超时'))), timeoutMs);
    const created = Promise.resolve(target.once('tauri://created', () => finish(resolve)));
    const errored = Promise.resolve(target.once('tauri://error', e => finish(() => {
      reject(e?.payload instanceof Error ? e.payload : new Error(String(e?.payload ?? '创建窗口失败')));
    })));
    unlisteners.push(created, errored);
    created.catch(error => finish(() => reject(error)));
    errored.catch(error => finish(() => reject(error)));
  });
}

export function requestWindowVisibility(
  label: string,
  visible: boolean,
  layout?: NoteWindowState,
  options: { timeoutMs?: number } = {},
): Promise<void> {
  return requestWindowCommand<VisibilityRequest>(label, REQUEST_EVENT, ACK_EVENT, { visible, layout },
    { fallbackError: "窗口显示状态切换失败", ...options });
}

export function listenWindowVisibility(handler: (visible: boolean, expiresAt: number, layout?: NoteWindowState) => Promise<void>): Promise<UnlistenFn> {
  return listenWindowCommand<VisibilityRequest>(REQUEST_EVENT, ACK_EVENT, (payload, expiresAt) =>
    handler(payload.visible, expiresAt, payload.layout));
}
