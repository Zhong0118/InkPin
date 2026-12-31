import { invoke } from '@tauri-apps/api/core';
import { WebviewWindow } from '@tauri-apps/api/webviewWindow';
import { isMissingNativeCommand, showNativeWindow } from './windowVisibility';

export async function openCenter() {
  const handled = await invoke<boolean>('show_center_window').catch(error => {
    if (isMissingNativeCommand(error)) return false;
    throw error;
  });
  if (handled === true) return;
  const win = await WebviewWindow.getByLabel('main');
  if (win) await showNativeWindow(win, true);
}
