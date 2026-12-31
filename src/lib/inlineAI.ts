import { invoke, isTauri } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { readable } from 'svelte/store';
import type { PinNote } from './notesStore';

export type AIStatus = { enabled: boolean; configured: boolean; baseUrl: string; host: string; model: string; hasKey: boolean };
export const aiStatus = readable<AIStatus | null>(null, set => {
  if (!isTauri()) return;
  let request = 0, disposed = false;
  async function refresh() {
    const version = ++request;
    const status = await invoke<AIStatus>('ai_status').catch(() => null);
    if (!disposed && request === version) set(status);
  }
  const stop = listen('ai-config-changed', refresh);
  void stop.then(refresh);
  return () => { disposed = true; void stop.then(unlisten => unlisten()); };
});

const actions = [
  { id: 'extract_tasks', label: '整理待办', keywords: 'ai tasks daiban' },
  { id: 'summarize', label: '提炼要点', keywords: 'ai summarize yaodian' },
  { id: 'polish', label: '润色整理', keywords: 'ai polish runse' },
  { id: 'suggest_tags', label: '建议标签', keywords: 'ai tags biaoqian' },
] as const;

export type AIAction = typeof actions[number]['id'];
export type AIMenu = ReturnType<typeof aiMenu>;
export function aiMenu(status: AIStatus | null, run: (action: AIAction, status: AIStatus) => void) {
  if (!status?.enabled || !status.configured) return;
  return {
    hint: `发送正文到 ${status.host} (${status.model})`,
    items: actions.map(item => ({ ...item, run: () => run(item.id, status) })),
  };
}

export function aiError(error: unknown) {
  const messages: Record<string, string> = {
    invalid_url: '请填写 HTTPS 服务地址，只有本机服务可使用 HTTP。地址中不能含账号、查询参数或片段',
    invalid_model: '请填写有效的模型名称',
    missing_key: '请为这个服务地址填写 API Key',
    credential: '无法使用系统凭据，请检查权限或重新填写密钥',
    config: '无法读取或保存本机配置',
    changed: '便签、编辑位置或配置已更改，请重新运行',
    forbidden: '请在便签中心设置',
    empty: '请先输入正文',
    input_too_large: '正文超过 64 KiB，请缩短后重试',
    response_too_large: '服务返回的内容超过 1 MiB',
    invalid_response: '服务未返回可用内容，请检查模型和接口',
    redirect: '已阻止重定向，请填写最终服务地址',
    auth: '认证失败，请检查密钥和模型权限',
    rate_limited: '请求受限，请检查额度或稍后重试',
    upstream: '服务返回错误，请检查地址和模型',
    network: '无法连接服务，请检查网络和地址',
    timeout: '请求超时，请稍后重试',
    cancelled: '请求已取消',
  };
  return messages[String(error)] ?? '操作未完成，请检查便签保存状态和 AI 配置';
}

export function editorOwner(note: PinNote) {
  if (note.lifecycle !== 'active') return null;
  return note.placement === 'desktop' && !note.window.collapsed ? 'note-' + note.id : 'main';
}

export type AISnapshot = { id: string; revision: number; generation: number; owner: string; content: string };
export function matchesSnapshot(snapshot: AISnapshot, saved: PinNote, current: PinNote, generation: number, dirty: boolean) {
  return !dirty && generation === snapshot.generation && saved.revision === snapshot.revision &&
    [saved, current].every(n => n.id === snapshot.id && n.content === snapshot.content && editorOwner(n) === snapshot.owner);
}

export function appendProposal(before: string, proposal: string) {
  return before.replace(/(?:\r?\n)+$/, '') + '\n\n' + proposal.replace(/^(?:\r?\n)+/, '');
}

export const tagLimit = 12;
export function newTags(current: string[], candidates: unknown[]) {
  const seen = new Set(current.map(t => t.toLowerCase()));
  const result = [];
  for (const value of candidates) {
    if (typeof value !== 'string') continue;
    const tag = value.trim().replace(/^#+/, '').trim();
    const key = tag.toLowerCase();
    if (!tag || [...tag].length > 20 || /\p{Cc}/u.test(tag) || seen.has(key)) continue;
    seen.add(key);
    result.push(tag);
    if (result.length === tagLimit) break;
  }
  return result;
}

export function suggestedTags(raw: string, current: string[]) {
  const text = raw.trim().replace(/^```(?:json)?\s*|\s*```$/gi, '');
  try {
    const tags = JSON.parse(text);
    return Array.isArray(tags) ? newTags(current, tags) : [];
  } catch {
    return newTags(current, text.split(/[,，、\n]/));
  }
}

export function mergeTags(current: string[], selected: string[]) {
  return [...current, ...newTags(current, selected).slice(0, Math.max(0, tagLimit - current.length))];
}
