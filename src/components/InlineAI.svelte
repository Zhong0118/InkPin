<script lang="ts">
  import { onDestroy, tick } from 'svelte';
  import { invoke } from '@tauri-apps/api/core';
  import { aiError, aiStatus, appendProposal, editorOwner, matchesSnapshot, mergeTags, suggestedTags, tagLimit,
    type AIAction, type AISnapshot, type AIStatus } from '$lib/inlineAI';
  import { editGeneration, flushAppliedEdit, flushNoteSave, hasLocalEdits, noteOperation, savedRevision, type PinNote } from '$lib/notesStore';
  import { textDiff } from '$lib/review';

  type Editor = { flush?: () => void; applyAI: (text: string) => boolean };
  let { note, owner, editor, assertReady }: {
    note: PinNote; owner: string; editor?: Editor; assertReady: () => void;
  } = $props();

  type Job = { requestId: string; action: AIAction; target: AIStatus; snapshot: AISnapshot };
  let job = $state.raw<Job>();
  let proposal = $state(''), message = $state(''), applying = $state(false);
  let selected = $state<string[]>([]);
  const tags = $derived(suggestedTags(job?.action === 'suggest_tags' ? proposal : '', note.tags ?? []));
  const room = $derived(tagLimit - (note.tags?.length ?? 0));

  function cancel(reason = '') {
    if (job && !proposal) void invoke('ai_cancel', { requestId: job.requestId }).catch(() => {});
    job = undefined;
    proposal = '';
    selected = [];
    applying = false;
    message = reason;
  }
  onDestroy(() => cancel());

  $effect(() => {
    if (!job || applying) return;
    const { snapshot, target } = job;
    if ($aiStatus !== target || snapshot.id !== note.id || snapshot.owner !== owner || editorOwner(note) !== owner ||
        snapshot.generation !== editGeneration(note.id) || (snapshot.revision && note.revision > snapshot.revision)) {
      cancel(aiError('changed'));
    }
  });

  async function verify(current: Job) {
    const { snapshot } = current;
    const saved = await invoke<PinNote>('saved_note_for_copy', { id: snapshot.id }).catch(() => { throw 'changed'; });
    assertReady();
    if (job !== current || current.target !== $aiStatus || owner !== snapshot.owner || savedRevision(note) !== snapshot.revision ||
        !matchesSnapshot(snapshot, saved, note, editGeneration(note.id), hasLocalEdits(note.id))) throw 'changed';
    return saved;
  }

  export async function run(action: AIAction, target: AIStatus) {
    if (applying) return;
    cancel();
    if (!editor || $aiStatus !== target || editorOwner(note) !== owner) { message = aiError('changed'); return; }
    try { assertReady(); editor.flush?.(); } catch { message = '请先完成输入并保存便签'; return; }
    const id = note.id;
    const snapshot = { id, owner, generation: editGeneration(id), revision: 0, content: '' };
    const current = { requestId: crypto.randomUUID(), target, action, snapshot };
    job = current;
    try {
      await tick();
      if (job !== current) return;
      snapshot.content = note.content;
      await flushNoteSave(id);
      if (job !== current) return;
      snapshot.revision = savedRevision(note);
      await verify(current);
      if (job !== current) return;
      const result = await invoke<string>('ai_run', {
        requestId: current.requestId, run: { id, revision: snapshot.revision, action, baseUrl: target.baseUrl, model: target.model },
      });
      if (job !== current) return;
      await verify(current);
      if (job === current) proposal = result;
    } catch (error) { if (job === current) cancel(aiError(error)); }
  }

  async function apply(mode: 'replace' | 'append' | 'tags') {
    if (!job || applying || !proposal) return;
    const current = job;
    applying = true;
    try {
      const saved = await verify(current);
      if (job !== current) return;
      if (mode === 'tags') {
        const existing = saved.tags ?? [];
        const tags = mergeTags(existing, selected);
        if (tags.length === existing.length) throw 'changed';
        await noteOperation(saved, 'appearance', { expectedRevision: saved.revision, expectedTags: saved.tags ?? null, patch: { tags } })
          .catch(() => { throw 'changed'; });
      } else {
        const text = mode === 'append' ? appendProposal(saved.content, proposal) : proposal;
        if (!editor?.applyAI(text)) throw 'changed';
        await flushAppliedEdit(saved.id);
      }
      if (job === current) cancel();
    } catch (error) { if (job === current) cancel(aiError(error)); }
  }
</script>

{#if job || message}
  <section aria-label="AI 动作">
    {#if job}
      <div class="line">
        <span role="status">{proposal ? '来自' : '正在发送到'} {job.target.host} ({job.target.model}){proposal ? '' : '…'}</span>
        <button disabled={applying} onclick={() => cancel()}>取消</button>
      </div>
      {#if proposal && job.action === 'suggest_tags'}
        <div class="line">
          {#if room <= 0}已有 {tagLimit} 个标签，无法添加
          {:else if !tags.length}没有可添加的新标签
          {:else}
            {#each tags as tag (tag)}
              <button aria-pressed={selected.includes(tag)} disabled={applying || (!selected.includes(tag) && selected.length >= room)}
                onclick={() => selected = selected.includes(tag) ? selected.filter(t => t !== tag) : [...selected, tag]}>#{tag}</button>
            {/each}
            <button disabled={applying || !selected.length} onclick={() => apply('tags')}>添加所选标签</button>
          {/if}
        </div>
      {:else if proposal}
        {@const diff = textDiff(job.snapshot.content, proposal, true)}
        <pre>{diff.prefix}<del>{diff.removed}</del><ins>{diff.added}</ins>{diff.suffix}</pre>
        <div class="line">
          <button disabled={applying || proposal === job.snapshot.content} onclick={() => apply('replace')}>替换正文</button>
          <button disabled={applying} onclick={() => apply('append')}>追加到末尾</button>
        </div>
      {/if}
    {:else}
      <div class="line"><span role="alert">{message}</span><button onclick={() => cancel()}>关闭</button></div>
    {/if}
  </section>
{/if}

<style>
  section { flex: none; margin: 4px var(--banner-inset, 8px); padding: 6px 9px; max-height: 38vh; overflow: auto;
    background: var(--surface-raised); border: 1px solid var(--border); border-radius: var(--radius); font-size: 12px; color: var(--text); }
  .line { display: flex; gap: 4px; flex-wrap: wrap; align-items: center; }
  span { flex: 1; min-width: 5em; color: var(--muted); overflow-wrap: anywhere; }
  pre { font: inherit; line-height: 1.5; margin: 4px 0; max-height: 18vh; overflow: auto; white-space: pre-wrap; overflow-wrap: anywhere; user-select: text; }
  del { background: var(--warning-soft); color: var(--warning-text); }
  ins, button[aria-pressed=true] { background: var(--accent-soft); color: var(--accent); }
  button { padding: 4px 6px; font: inherit; color: var(--accent); border: 0; background: transparent; border-radius: var(--radius-sm); cursor: pointer; }
  button[aria-pressed] { box-shadow: inset 0 0 0 1px var(--border); overflow-wrap: anywhere; }
  button:hover { background: var(--hover); }
  button:disabled { opacity: .5; cursor: default; }
</style>
