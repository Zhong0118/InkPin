import { invoke } from '@tauri-apps/api/core';
import { WebviewWindow } from '@tauri-apps/api/webviewWindow';

export async function openCenter() {
  try {
    await invoke('show_center_window');
    return;
  } catch {
    // Browser preview or fallback when the native command is unavailable.
  }
  const win = await WebviewWindow.getByLabel('main');
  await win?.show();
  await win?.setFocus();
}
