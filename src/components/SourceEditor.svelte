<script lang="ts">
  import FindBar from "./FindBar.svelte";

  import { createEditorShortcutLookup, defaultEditorShortcuts, type EditorShortcutConfig } from "$lib/editorShortcuts";
  import { listEnter, moveSelectedLines, sourceCommand, sourceTaskInput, wrapPasteUrl, type EditResult } from "$lib/sourceMarkdown";

  type Props = {
    editorShortcuts?: EditorShortcutConfig;
    readonly?: boolean;
    value: string;
    onChange: (value: string) => void;
    autoFocus?: boolean;
  };
  type HistoryEntry = { text: string; start: number; end: number };

  let { value, onChange, autoFocus = false, readonly = false, editorShortcuts = defaultEditorShortcuts }: Props = $props();
  const shortcuts = createEditorShortcutLookup();
  $effect(() => shortcuts.update(editorShortcuts));
  let composing = false;
  let textarea = $state<HTMLTextAreaElement>();
  let findBar = $state<FindBar>();
  let findOpen = $state(false);
  let findQuery = $state('');
  let findIndex = $state(0);
  let findOffsets = $state<number[]>([]);

  function computeMatches(text: string, q: string) {
    const needle = q.trim().toLowerCase();
    if (!needle) return [];
    const lower = text.toLowerCase();
    const hits: number[] = [];
    let at = lower.indexOf(needle);
    while (at >= 0) {
      hits.push(at);
      at = lower.indexOf(needle, at + needle.length);
    }
    return hits;
  }
  function selectMatch(idx: number) {
    if (!textarea || !findOffsets.length) return;
    const pos = findOffsets[idx] ?? 0;
    const len = findQuery.trim().length;
    textarea.setSelectionRange(pos, pos + len);
    const before = value.slice(0, pos);
    const lineNo = before.split('\n').length - 1;
    const lineHeight = parseFloat(getComputedStyle(textarea).lineHeight) || 21;
    textarea.scrollTop = Math.max(0, lineNo * lineHeight - textarea.clientHeight * 0.35);
  }
  function runFind(q: string, keep = false) {
    findQuery = q;
    findOffsets = computeMatches(value, q);
    findIndex = findOffsets.length ? (keep ? Math.min(findIndex, findOffsets.length - 1) : 0) : 0;
    if (findOffsets.length) selectMatch(findIndex);
  }
  function stepFind(delta: number) {
    if (!findOffsets.length) return;
    findIndex = (findIndex + delta + findOffsets.length) % findOffsets.length;
    selectMatch(findIndex);
  }
  export function openFind() {
    findOpen = true;
    requestAnimationFrame(() => {
      findBar?.focus();
      if (findQuery) runFind(findQuery, true);
    });
  }
  export function closeFind() {
    findOpen = false;
    textarea?.focus();
  }
  let history: HistoryEntry[] = [];
  let historyIndex = 0;
  let lastKnownValue = "";
  let lastInputAt = 0;
  let lastInputKind = "";
  let lastInputLength = 0;
  let canMergeInput = false;
  let initializedHistory = false;
  let lastExternalValue = "";

  export function focus() {
    textarea?.focus();
  }

  $effect(() => {
    if (autoFocus && textarea) textarea.focus();
  });

  $effect(() => {
    const current = value;

    if (!initializedHistory) {
      resetHistory(current);
      initializedHistory = true;
      lastExternalValue = current;
      return;
    }

    if (current !== lastExternalValue && current !== lastKnownValue) {
      resetHistory(current);
    }

    lastExternalValue = current;
  });

  function handleKeydown(event: KeyboardEvent) {
    if (!textarea || readonly || composing || event.isComposing || event.keyCode === 229) return;
    const mod = event.metaKey || event.ctrlKey;
    const { selectionStart: start, selectionEnd: end } = textarea;

    if (mod || event.altKey) {
      if (event.altKey && !mod && !event.shiftKey && (event.key === "ArrowUp" || event.key === "ArrowDown")) {
        event.preventDefault();
        updateSelection(moveSelectedLines(value, start, end, event.key === "ArrowUp" ? -1 : 1));
        return;
      }
      const action = shortcuts.match(event);
      if (action) {
        event.preventDefault();
        updateSelection(sourceCommand(value, start, end, action));
      } else if (mod && !event.altKey && event.key.toLowerCase() === "z") {
        event.preventDefault();
        if (event.shiftKey) redo();
        else undo();
      } else if (mod && !event.altKey && !event.shiftKey && event.key.toLowerCase() === "y") {
        event.preventDefault();
        redo();
      }
      return;
    }
    if (event.key === "Tab") {
      event.preventDefault();
      updateSelection(event.shiftKey ? unindentSelection(value, textarea) : indentSelection(value, textarea));
    } else if (!event.shiftKey && start === end && (event.key === "Enter" || event.key === " ")) {
      const result = event.key === "Enter" ? listEnter(value, start) : sourceTaskInput(value, start);
      if (!result) return;
      event.preventDefault();
      updateSelection(result);
    }
  }

  function handlePaste(event: ClipboardEvent) {
    if (!textarea || readonly || composing || !event.clipboardData || textarea.selectionStart === textarea.selectionEnd) return;
    const result = wrapPasteUrl(value, textarea.selectionStart, textarea.selectionEnd, event.clipboardData.getData("text/plain"));
    if (!result) return;
    event.preventDefault();
    updateSelection(result);
  }

  function handleInput(event: Event) {
    if (readonly) return;
    const next = event.currentTarget instanceof HTMLTextAreaElement ? event.currentTarget.value : value;
    const inputEvent = event instanceof InputEvent ? event : undefined;
    const merge = shouldMergeInput(next, inputEvent?.inputType ?? "input");
    commit(next, {
      merge,
      inputChange: true,
    });
  }

  function updateSelection(result: EditResult | null) {
    if (!result || readonly) return;
    commit(result.value, { merge: false, inputChange: false, selection: [result.start, result.end] });
    queueSelection(result.start, result.end);
  }

  export function applyAI(next: string) {
    if (!textarea || readonly || composing) return false;
    commit(next, { merge: false, inputChange: false, selection: [next.length, next.length] });
    textarea.focus();
    queueSelection(next.length, next.length);
    return true;
  }

  function commit(next: string, options: { merge: boolean; inputChange: boolean; selection?: [number, number] }) {
    lastKnownValue = next;
    if (next === history[historyIndex]?.text) return;
    const [start, end] = options.selection ?? [textarea?.selectionStart ?? next.length, textarea?.selectionEnd ?? next.length];
    const entry: HistoryEntry = { text: next, start, end };

    if (options.merge && canMergeInput && history.length > 1) {
      history = [...history.slice(0, historyIndex), entry, ...history.slice(historyIndex + 1)];
    } else {
      history = [...history.slice(0, historyIndex + 1), entry].slice(-100);
      historyIndex = history.length - 1;
    }

    canMergeInput = options.inputChange;
    lastExternalValue = next;
    onChange(next);
  }

  function resetHistory(next: string) {
    history = [{ text: next, start: next.length, end: next.length }];
    historyIndex = 0;
    lastKnownValue = next;
    lastExternalValue = next;
    lastInputAt = 0;
    lastInputKind = "";
    lastInputLength = next.length;
    canMergeInput = false;
  }

  function shouldMergeInput(next: string, inputType: string) {
    const now = Date.now();
    const lengthDelta = Math.abs(next.length - lastInputLength);
    const sameInputKind = inputType === lastInputKind;
    const merge =
      canMergeInput &&
      sameInputKind &&
      now - lastInputAt < 900 &&
      (inputType.startsWith("insertText") ||
        inputType === "insertCompositionText" ||
        inputType === "deleteContentBackward" ||
        inputType === "deleteContentForward") &&
      lengthDelta <= 6;

    lastInputAt = now;
    lastInputKind = inputType;
    lastInputLength = next.length;
    return merge;
  }

  function undo() {
    if (historyIndex <= 0) return;
    historyIndex -= 1;
    applyHistoryValue(history[historyIndex]);
  }

  function redo() {
    if (historyIndex >= history.length - 1) return;
    historyIndex += 1;
    applyHistoryValue(history[historyIndex]);
  }

  function applyHistoryValue(entry: HistoryEntry) {
    lastKnownValue = entry.text;
    lastExternalValue = entry.text;
    lastInputAt = 0;
    canMergeInput = false;
    onChange(entry.text);
    const len = entry.text.length;
    queueSelection(Math.min(entry.start, len), Math.min(entry.end, len));
  }

  function queueSelection(start: number, end: number) {
    requestAnimationFrame(() => {
      textarea?.setSelectionRange(start, end);
    });
  }

  function indentSelection(text: string, input: HTMLTextAreaElement): EditResult {
    const { lineStart, lineEnd, selectedLines } = selectedLineRange(text, input);
    const replacement = selectedLines.map((line) => `  ${line}`).join("\n");

    return {
      value: text.slice(0, lineStart) + replacement + text.slice(lineEnd),
      start: input.selectionStart + 2,
      end: input.selectionEnd + selectedLines.length * 2,
    };
  }

  function unindentSelection(text: string, input: HTMLTextAreaElement): EditResult {
    const { lineStart, lineEnd, selectedLines } = selectedLineRange(text, input);
    let removedBeforeStart = 0;
    let removedTotal = 0;
    let offset = 0;

    const replacement = selectedLines
      .map((line) => {
        const removeCount = line.startsWith("  ") ? 2 : line.startsWith("\t") ? 1 : line.startsWith(" ") ? 1 : 0;
        if (lineStart + offset < input.selectionStart) removedBeforeStart += removeCount;
        removedTotal += removeCount;
        offset += line.length + 1;
        return line.slice(removeCount);
      })
      .join("\n");

    return {
      value: text.slice(0, lineStart) + replacement + text.slice(lineEnd),
      start: Math.max(lineStart, input.selectionStart - removedBeforeStart),
      end: Math.max(lineStart, input.selectionEnd - removedTotal),
    };
  }

  function selectedLineRange(text: string, input: HTMLTextAreaElement) {
    const lineStart = text.lastIndexOf("\n", input.selectionStart - 1) + 1;
    const lineEndIndex = text.indexOf("\n", input.selectionEnd);
    const lineEnd = lineEndIndex === -1 ? text.length : lineEndIndex;
    const selectedLines = text.slice(lineStart, lineEnd).split("\n");

    return { lineStart, lineEnd, selectedLines };
  }
</script>

<div class="source-wrap">
  {#if findOpen}
    <FindBar bind:this={findBar} query={findQuery} matchIndex={findIndex} matchCount={findOffsets.length} onQuery={q => runFind(q)} onNext={() => stepFind(1)} onPrev={() => stepFind(-1)} onClose={closeFind} />
  {/if}
  <textarea
    bind:this={textarea}
    class="source-editor"
    aria-label="Markdown 源码编辑"
    spellcheck="false"
    {...{ autocorrect: 'off' }}
    autocapitalize="off"
    {readonly}
    value={value}
    oncompositionstart={() => composing = true}
    oncompositionend={() => composing = false}
    onpaste={handlePaste}
    oninput={handleInput}
    onkeydown={handleKeydown}
  ></textarea>
</div>

<style>
  .source-wrap {
    position: relative;
    width: 100%;
    height: 100%;
    min-height: 0;
  }
  .source-editor {
    width: 100%;
    height: 100%;
    min-height: 0;
    resize: none;
    border: 0;
    outline: 0;
    padding: 8px 16px 18px;
    color: var(--pin-text);
    background: transparent var(--paper-grid) 8px 0;
    font-family: "Cascadia Code", "SFMono-Regular", Consolas, monospace;
    font-size: calc(var(--editor-font-size, 14px) - 0.5px);
    line-height: 1.68;
  }
</style>
