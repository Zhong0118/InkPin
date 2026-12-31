<script lang="ts">
  import type { AIMenu } from "$lib/inlineAI";
  import { Sparkles, ChevronLeft, ChevronRight, Monitor, Palette, Pencil, SlidersHorizontal, Folder, Archive, ArrowDownToLine, Bell, CheckCheck, Code2, Copy, CornerDownRight, Download, EyeOff, Ghost, LayoutTemplate, List, MoreHorizontal, PanelLeftClose, PanelRightClose, Plus, Trash2, Undo2 } from "lucide-svelte";
  import { tick } from 'svelte';
  import { Menu, type MenuOptions } from '@tauri-apps/api/menu';
  import { LogicalPosition } from '@tauri-apps/api/dpi';
  import { getCurrentWindow } from '@tauri-apps/api/window';
  import { isMacPlatform, isNativeApp } from '$lib/settings';
  import { popup, reveal } from "$lib/motion";

  type Props = {
    disabled: boolean;
    sourceMode: boolean;
    opacity?: number;
    onOpacityChange?: (value: number, commit: boolean) => void;
    onPickColor: () => void;
    onToggleSource: () => void;
    onOpenNotes: () => void;
    onOpenTemplates: () => void;
    onCopy?: () => void;
    ai?: AIMenu;
    onCopyAI?: () => void;
    onExport: () => void;
    onDelete: () => void;
    onQuit: () => void;
    onNewNote?: () => void;
    onArchive?: () => void;
    onReturn?: () => void;
    onReminder?: () => void;
    onMoveCompletedBottom?: () => void;
    onRolloverTasks?: () => void;
    onCompleteAll?: () => void;
    onDock?: (side:'left'|'right') => void;
    onGhost?: () => void;
  };

  let { disabled, sourceMode, onPickColor, opacity, onOpacityChange, onToggleSource, onOpenNotes,
    onOpenTemplates, onCopy, ai, onCopyAI, onExport, onDelete, onQuit, onNewNote, onArchive, onReturn, onReminder, onMoveCompletedBottom, onRolloverTasks, onCompleteAll, onDock, onGhost }: Props = $props();
  let open = $state(false);
  let trigger = $state<HTMLButtonElement>();
  let nativeOpen = $state(false);
  let menu = $state<HTMLDivElement>();
  let section = $state('');
  type Action = { label: string; icon: typeof Plus; run: () => void; danger?: boolean };
  type Group = { label: string; icon: typeof Plus; items: Action[] };
  const actions = $derived<(Action | Group)[]>([
    ...(onNewNote ? [{ label: '新建便签', icon: Plus, run: onNewNote }] : []),
    ...(onReminder ? [{ label: '设置提醒…', icon: Bell, run: onReminder }] : []),
    { label: '编辑', icon: Pencil, items: [
      { label: '模板…', icon: LayoutTemplate, run: onOpenTemplates },
      { label: sourceMode ? '返回可视化编辑' : 'Markdown 源码', icon: Code2, run: onToggleSource },
      ...(onMoveCompletedBottom ? [{ label: '已完成项移到底部', icon: ArrowDownToLine, run: onMoveCompletedBottom }] : []),
      ...(onRolloverTasks ? [{ label: '未完成项转到新便签', icon: CornerDownRight, run: onRolloverTasks }] : []),
      ...(onCompleteAll ? [{ label: '全部标为完成（可撤销）', icon: CheckCheck, run: onCompleteAll }] : []),
    ] },
    { label: '外观', icon: Palette, items: [
      { label: '便签颜色…', icon: Palette, run: onPickColor },
    ] },
    { label: '窗口', icon: Monitor, items: [
      { label: '打开便签中心', icon: List, run: onOpenNotes },
      ...(onDock ? [
        { label: '收纳到左侧', icon: PanelLeftClose, run: () => onDock?.('left') },
        { label: '收纳到右侧', icon: PanelRightClose, run: () => onDock?.('right') },
      ] : []),
      ...(onGhost ? [{ label: '穿透参考模式', icon: Ghost, run: onGhost }] : []),
      { label: '隐藏窗口', icon: EyeOff, run: onQuit },
    ] },
    ...(ai ? [{ label: 'AI 动作', icon: Sparkles, items: ai.items.map(item => ({ ...item, icon: Sparkles })) }] : []),
    ...(onCopyAI ? [{ label: ai ? '带上下文复制给 AI' : '带上下文复制', icon: Copy, run: onCopyAI }] : []),
    ...(onCopy ? [{ label: '复制正文', icon: Copy, run: onCopy }] : []),
    { label: '导出 Markdown…', icon: Download, run: onExport },
    ...(onReturn ? [{ label: '收回中心', icon: Undo2, run: onReturn }] : []),
    { label: '管理', icon: Folder, items: [
      ...(onArchive ? [{ label: '归档', icon: Archive, run: onArchive }] : []),
      { label: '移到回收站', icon: Trash2, run: onDelete, danger: true },
    ] },
  ]);
  const group = $derived(actions.find((a): a is Group => 'items' in a && a.label === section));
  const showOpacity = $derived(section === '外观' && opacity !== undefined && onOpacityChange !== undefined);

  function close() { open = false; }
  async function navigate(label: string) {
    const previous = section;
    section = label;
    await tick();
    const target = label ? menu?.querySelector<HTMLElement>('input, [role=menuitem]:not(.back)')
      : menu?.querySelector<HTMLElement>(`[data-section="${previous}"]`);
    target?.focus({ preventScroll: true });
    if (menu) menu.scrollTop = 0;
  }
  function choose(action: Action | Group) {
    if ('items' in action) return void navigate(action.label);
    trigger?.focus({ preventScroll: true });
    close();
    action.run();
  }
  function navigateKey(event: KeyboardEvent) {
    const target = event.target;
    if (!(target instanceof HTMLElement)) return;
    if (target.matches('input') && event.key !== 'Escape') {
      event.stopPropagation();
      return;
    }
    if (section && (event.key === 'Escape' || event.key === 'ArrowLeft')) {
      event.stopPropagation();
      event.preventDefault();
      void navigate('');
    } else if (event.key === 'ArrowRight' && target.dataset.section) {
      event.preventDefault();
      void navigate(target.dataset.section);
    }
  }

  // Native submenus can extend beyond a small note. Keep the continuous slider
  // in the webview, and use the same actions if the native menu is unavailable.
  async function toggle() {
    if (open) return close();
    if (nativeOpen || !trigger) return;
    section = '';
    if (isMacPlatform() && isNativeApp()) {
      nativeOpen = true;
      try {
        const prefix = getCurrentWindow().label + ':toolbar:';
        const item = (a: Action) => ({ id: prefix + a.label, text: a.label, action: () => a.run() });
        const items: NonNullable<MenuOptions['items']> = [];
        for (const action of actions) {
          if (action.label === '编辑' || action.label === '收回中心') items.push({ item: 'Separator' });
          if ('items' in action) {
            const children = action.items.map(item);
            if (action.label === '外观' && onOpacityChange) children.push(item({
              label: '不透明度…', icon: SlidersHorizontal,
              run: () => { section = '外观'; open = true; void navigate(section); },
            }));
            if (action.label === 'AI 动作' && ai) {
              items.push({ text: action.label, items: [{ text: ai.hint, enabled: false }, ...children] });
            } else items.push({ text: action.label, items: children });
          } else items.push(item(action));
        }
        const rect = trigger.getBoundingClientRect();
        const native = await Menu.new({ id: prefix + 'menu', items });
        try { await native.popup(new LogicalPosition(rect.left, rect.bottom + 2)); }
        finally { await native.close().catch(() => {}); }
        return;
      } catch { /* Use the compact menu below. */ }
      finally { nativeOpen = false; }
    }
    open = true;
  }
</script>

<div class="toolbar" inert={disabled}>
  <button bind:this={trigger} data-menu-trigger class="menu-trigger" type="button" aria-label="便签菜单"
    title="便签菜单" aria-haspopup="menu" aria-expanded={open || nativeOpen} onclick={toggle}
    onkeydown={event => { if (event.key === "ArrowDown" && !open) { event.preventDefault(); void toggle(); } }}>
    <MoreHorizontal size={16} />
  </button>
  {#if open}
    <div bind:this={menu} class="menu" role="menu" aria-label={section || '便签操作'} tabindex="-1"
      use:popup={{ close, trigger }} onkeydowncapture={navigateKey} transition:reveal>
      {#if group}
        <button class="back" type="button" role="menuitem" aria-label="返回便签菜单" onclick={() => navigate('')}>
          <ChevronLeft size={14} />{group.label}
        </button>
        {#if group.label === 'AI 动作' && ai}<small style="display:block;padding:4px 8px;overflow-wrap:anywhere">{ai.hint}</small>{/if}
        <hr />
      {/if}
      {#if showOpacity}
        <label class="opacity-row" title="按住 Option 或 Alt 在标题栏滚动也可调整">
          <span>不透明度</span>
          <input type="range" min="0.6" max="1" step="0.02" value={opacity} aria-label="这张便签的不透明度"
            oninput={e => onOpacityChange?.(Number(e.currentTarget.value), false)}
            onchange={e => onOpacityChange?.(Number(e.currentTarget.value), true)} />
          <small>{Math.round((opacity ?? 1) * 100)}%</small>
        </label>
      {/if}
      {#each group?.items ?? actions as action (action.label)}
        {#if !group && (action.label === '编辑' || action.label === '收回中心')}<hr />{/if}
        <button type="button" role="menuitem" class:danger={'danger' in action && action.danger}
          data-section={'items' in action ? action.label : undefined}
          aria-haspopup={'items' in action ? 'menu' : undefined} onclick={() => choose(action)}>
          <action.icon size={15} />
          <span>{action.label}</span>
          {#if 'items' in action}<ChevronRight size={13} />{/if}
        </button>
      {/each}
    </div>
  {/if}
</div>

<style>
  .toolbar { display: flex; align-items: center; cursor: default; }
  button { border: 0; font: inherit; cursor: pointer; transition: background var(--motion-fast), color var(--motion-fast), transform var(--motion-fast); }
  button:hover { background: var(--pin-hover, var(--hover)); }
  button:active { transform: scale(.98); }
  button:focus-visible { outline: 2px solid var(--accent); outline-offset: -2px; }
  .menu-trigger { display: grid; place-items: center; width: 28px; height: 28px; padding: 0; border-radius: 50%; color: var(--pin-muted, var(--muted)); background: transparent; }
  .menu-trigger:hover { color: var(--pin-text, var(--text)); background: var(--pin-hover, var(--hover)); }
  .menu-trigger[aria-expanded="true"] { color: var(--pin-accent, var(--accent)); background: var(--pin-active, var(--accent-soft)); }
  .menu { position: fixed; z-index: 120; right: 8px; top: 43px; width: min(214px, calc(100vw - 16px)); max-height: calc(100vh - 51px); overflow: auto; padding: 5px; border: 0; border-radius: var(--radius-lg); color: var(--pin-text, var(--text)); background: color-mix(in srgb, var(--pin-bg, var(--surface-raised)) 96%, transparent); -webkit-backdrop-filter: var(--material-blur); backdrop-filter: var(--material-blur); box-shadow: var(--material-shadow); transform-origin: top right; }
  .menu button { display: flex; align-items: center; gap: 10px; width: 100%; min-height: 26px; padding: 3px 9px; border-radius: var(--radius-sm); text-align: left; font-size: 12px; color: inherit; background: transparent; }
  .menu button:hover { background: var(--pin-hover, var(--hover)); }
  .menu button span { flex: 1; }
  .menu button.back { color: var(--pin-muted, var(--muted)); }
  .menu button.danger { color: var(--danger); }
  .menu hr { margin: 3px 6px; border: 0; border-top: 1px solid var(--pin-border, var(--border)); }
  .menu button.danger:hover { background: var(--danger-soft); }
  .opacity-row { display: flex; align-items: center; gap: 7px; padding: 5px 9px; font-size: 11.5px; color: var(--pin-muted, var(--muted)); }
  .opacity-row span { flex: 0 0 auto; }
  .opacity-row input { flex: 1; min-width: 0; accent-color: var(--pin-accent, var(--accent)); cursor: pointer; }
  .opacity-row small { flex: 0 0 30px; text-align: right; font-size: 11px; font-variant-numeric: tabular-nums; }
  @media (prefers-reduced-motion: reduce) { button { transition: none; } }
</style>
