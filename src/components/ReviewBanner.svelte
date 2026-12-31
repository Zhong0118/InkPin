<script lang="ts">
  import { invoke } from '@tauri-apps/api/core';
  import { listen } from '@tauri-apps/api/event';
  import { reviews, textDiff, type Proposal } from '$lib/review';

  let { noteId }: { noteId?: string } = $props();
  const items = $derived(noteId ? $reviews.filter(p => p.id === noteId) : $reviews);
  let selected = $state('');
  const item = $derived(items.find(p => p.reviewId === selected) ?? items[0]);
  const currentId = $derived(item?.reviewId);
  const currentNoteId = $derived(item?.id);
  let proposal = $state.raw<Proposal>();
  let busy = $state(false);
  let full = $state(false);
  let error = $state('');
  const fields = ['title', 'content'] as const;

  $effect(() => {
    const id = currentNoteId, reviewId = currentId;
    proposal = undefined;
    error = '';
    full = false;
    if (!reviewId) return;
    let version = 0;
    let stopped = false;
    async function load() {
      if (stopped) return;
      const request = ++version;
      try {
        const detail = await invoke<Proposal>('integration_proposal', { reviewId });
        if (version === request) proposal = detail;
      } catch (e) { if (version === request) error = String(e); }
    }
    const stop = listen<{ id: string; op: string }>('notes-changed', ({ payload }) => {
      if (payload.id === id && !['appearance', 'focus', 'window'].includes(payload.op)) void load();
    });
    void stop.then(load);
    return () => { stopped = true; version++; void stop.then(unlisten => unlisten()); };
  });

  async function decide(accept: boolean) {
    if (busy) return;
    const reviewId = item.reviewId;
    busy = true;
    error = '';
    try { await invoke('integration_review', { reviewId, accept }); }
    catch (e) { if (item?.reviewId === reviewId) error = String(e); }
    finally { busy = false; }
  }
</script>

{#if item}
  <section class="review" aria-label="待审核的修改">
    <header>
      <b>待审核 {items.indexOf(item) + 1}/{items.length}</b>
      <span>{item.client || '未知客户端'} · {proposal?.current?.title || item.id} · v{item.expectedRevision}</span>
      {#if items.length > 1}
        <button disabled={busy} onclick={() => selected = items[(items.indexOf(item) + 1) % items.length].reviewId}>下一条</button>
      {/if}
    </header>
    {#if proposal?.reviewId === item.reviewId}
      {#each fields as key}
        {@const proposed = proposal.patch[key]}
        {#if proposed !== undefined}
          {@const diff = textDiff(proposal.current?.[key] ?? '', proposed, full)}
          <div class="field">{key === 'title' ? '标题' : '正文'}</div>
          <pre>{diff.prefix}<del>{diff.removed}</del><ins>{diff.added}</ins>{diff.suffix}</pre>
        {/if}
      {/each}
      {#if proposal.current?.revision !== item.expectedRevision}
        <p>便签已修改或删除，无法接受。可拒绝后请客户端重新读取。</p>
      {/if}
    {/if}
    {#if error}<p role="alert">{error}</p>{/if}
    <div class="actions">
      <button aria-expanded={full} onclick={() => full = !full}>{full ? '收起上下文' : '完整上下文'}</button>
      <button disabled={busy} onclick={() => decide(false)}>拒绝</button>
      <button class="accept" disabled={busy || proposal?.reviewId !== item.reviewId || proposal?.current?.revision !== item.expectedRevision} onclick={() => decide(true)}>接受修改</button>
    </div>
  </section>
{/if}

<style>
  .review { flex: none; margin: 4px var(--banner-inset, 8px) 8px; padding: 8px 10px; border: 1px solid var(--border); border-radius: var(--radius); background: var(--surface-raised); color: var(--text); font-size: 12px; max-height: 38vh; overflow: auto; }
  header, .actions { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
  span { flex: 1; min-width: 4em; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; color: var(--muted); }
  .field { margin-top: 6px; color: var(--muted); }
  pre { white-space: pre-wrap; overflow-wrap: anywhere; user-select: text; font: inherit; line-height: 1.5; margin: 3px 0 8px; max-height: 15vh; overflow: auto; }
  del { background: var(--warning-soft); color: var(--warning-text); }
  ins { background: var(--accent-soft); color: var(--accent); }
  p { color: var(--warning-text); overflow-wrap: anywhere; }
  button { border: 0; font: inherit; color: var(--accent); background: transparent; padding: 4px 6px; border-radius: var(--radius-sm); cursor: pointer; }
  button:hover, .accept { background: var(--accent-soft); }
  button:disabled { opacity: .5; cursor: default; }
  .actions button:first-child { margin-right: auto; }
</style>
