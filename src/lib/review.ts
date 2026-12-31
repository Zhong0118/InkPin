import { readable } from 'svelte/store';
import { invoke, isTauri } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';

type Review = { reviewId: string; id: string; client: string; expectedRevision: number };
type Body = { title: string; content: string };
export type Proposal = { reviewId: string; patch: Partial<Body>; current: { title: string; content?: string; revision: number } | null };

// One subscription per webview. Register before reading so a queue change cannot fall in between.
export const reviews = readable<Review[]>([], set => {
  if (!isTauri()) return;
  let version = 0;
  let stopped = false;
  async function refresh() {
    if (stopped) return;
    const request = ++version;
    const items = await invoke<Review[]>('integration_pending');
    if (request === version) set(items);
  }
  const stop = listen('integration-pending', refresh);
  void stop.then(refresh);
  return () => { stopped = true; version++; void stop.then(unlisten => unlisten()); };
});

export function textDiff(before: string, after: string, full = false) {
  let left = 0, right = 0;
  const length = Math.min(before.length, after.length);
  while (left < length && before[left] === after[left]) left++;
  // A shared high or low surrogate is not a complete character.
  if (left && /[\uD800-\uDBFF]/.test(before[left - 1])) left--;
  while (right < length - left && before[before.length - right - 1] === after[after.length - right - 1]) right++;
  if (right && /[\uDC00-\uDFFF]/.test(before[before.length - right])) right--;
  let start = full ? 0 : Math.max(0, left - 48);
  let end = full ? before.length : Math.min(before.length, before.length - right + 48);
  if (start && /[\uDC00-\uDFFF]/.test(before[start])) start--;
  if (end < before.length && /[\uDC00-\uDFFF]/.test(before[end])) end++;
  return {
    prefix: (start ? '…' : '') + before.slice(start, left),
    removed: before.slice(left, before.length - right),
    added: after.slice(left, after.length - right),
    suffix: before.slice(before.length - right, end) + (end < before.length ? '…' : ''),
  };
}
