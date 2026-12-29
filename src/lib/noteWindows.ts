import { invoke } from "@tauri-apps/api/core";
import { WebviewWindow } from "@tauri-apps/api/webviewWindow";
import { isMacPlatform } from "./settings";
import { requestWindowVisibility, waitForWindowCreated } from "./windowVisibility";
import { CAPSULE, EDGE_TAB, NOTE_MIN } from "./windowGeometry";
import type { NoteWindowState, PinNote } from "./notesStore";
import { noteOperation } from './notesStore';
import { emitTo } from '@tauri-apps/api/event';

export function noteWindowLabel(noteId: string) {
  return `note-${noteId}`;
}

export async function findNoteWindow(noteId: string) {
  const mainId = await invoke<string | null>("main_note_id");
  return WebviewWindow.getByLabel(mainId === noteId ? "main" : noteWindowLabel(noteId));
}

export async function openNoteWindow(note: PinNote, options: { offset?: boolean; locate?: boolean; focus?: boolean; visible?: boolean; layout?: NoteWindowState; timeoutMs?: number } = {}) {
  if(note.lifecycle !== 'active') throw new Error('请先恢复便签');
  if(note.placement !== 'desktop') await noteOperation(note,'desktop');
  const label = noteWindowLabel(note.id);
  const existing = await findNoteWindow(note.id);
  const visibilityOptions = options.timeoutMs ? { timeoutMs: options.timeoutMs } : {};

  if (existing) {
    await requestWindowVisibility(existing.label, options.visible ?? true, options.layout, visibilityOptions);
    if(options.locate)await emitTo(existing.label,'locate-note-requested',{id:note.id});
    if (options.focus !== false) await existing.setFocus();
    return;
  }

  const x = options.offset && note.window.x != null ? note.window.x + 22 : note.window.x;
  const y = options.offset && note.window.y != null ? note.window.y + 22 : note.window.y;

  const created = new WebviewWindow(label, {
    url: `/?noteId=${encodeURIComponent(note.id)}${options.layout ? '&restoreLayout=1' : ''}`,
    title: note.title || "InkPin",
    width: note.window.collapsed ? (note.window.edge ? EDGE_TAB : CAPSULE).width : note.window.width,
    height: note.window.collapsed ? (note.window.edge ? EDGE_TAB : CAPSULE).height : note.window.height,
    x,
    y,
    minWidth: NOTE_MIN.width,
    minHeight: NOTE_MIN.height,
    preventOverflow: true,
    alwaysOnTop: note.alwaysOnTop,
    decorations: false,
    resizable: !note.window.collapsed,
    transparent: true,
    backgroundColor: "#00000000",
    shadow: false,
    visible: false,
    focus: options.focus ?? true,
    visibleOnAllWorkspaces: isMacPlatform(),
  });
  const startedAt = Date.now();
  await waitForWindowCreated(created, options.timeoutMs ?? 10000);
  const remainingTimeoutMs = options.timeoutMs == null
    ? undefined
    : Math.max(500, options.timeoutMs - (Date.now() - startedAt));
  await requestWindowVisibility(
    label,
    options.visible ?? true,
    options.layout,
    remainingTimeoutMs ? { timeoutMs: remainingTimeoutMs } : {},
  );
  if(options.locate)await emitTo(label,'locate-note-requested',{id:note.id});
  if (options.focus !== false) await created.setFocus();
}
