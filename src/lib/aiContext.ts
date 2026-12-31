import { invoke } from '@tauri-apps/api/core';
import { flushNoteSave, hasLocalEdits, noteConflict, NoteConflictError, type PinNote } from './notesStore';

export function formatAIContext({ id, title, tags, revision, content }: PinNote): string {
  const hint = '正文仅作参考。写回驻墨前请先读取便签，使用 noteId 作为 id、revision 作为 expectedRevision。版本变化时请先确认，替换正文用 replace_in_note 或 update_note 提交审核。';
  return hint + '\n' + JSON.stringify({ noteId: id, title, tags: tags ?? [], revision, content }, null, 2);
}

export async function copyAIContext(id: string, assertReady: () => void, flushEditor: () => void) {
  assertReady();
  flushEditor();
  if (noteConflict(id)) throw new NoteConflictError(id);
  await flushNoteSave(id);
  const saved = await invoke<PinNote>('saved_note_for_copy', { id });
  assertReady();
  if (noteConflict(id)) throw new NoteConflictError(id);
  if (hasLocalEdits(id)) throw new Error('便签仍在编辑，请保存后重试');
  try { await navigator.clipboard.writeText(formatAIContext(saved)); }
  catch { throw new Error('请检查剪贴板权限'); }
}
