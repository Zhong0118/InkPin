import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import { history, undo, redo } from '@milkdown/kit/prose/history';
import { aiMenu, aiError, matchesSnapshot, editorOwner, appendProposal, suggestedTags, mergeTags } from '../src/lib/inlineAI.ts';
import * as ai from '../src/lib/inlineAI.ts';
import { textDiff } from '../src/lib/review.ts';
import { replaceBody } from '../src/lib/editorCommands.ts';
import { slashCommands } from '../src/lib/slashCommands.ts';
import { p, schema, stateFor } from './editorFixture.mjs';

const status = { enabled: true, configured: true, host: '127.0.0.1:11434', baseUrl: 'http://127.0.0.1:11434/v1', model: 'test' };
const saved = { id: 'a', revision: 4, lifecycle: 'active', placement: 'center', content: '正文', window: {} };
const snapshot = { ...saved, generation: 3, owner: 'main' };

test('the shared More and slash actions require both opt-in and configuration', () => {
  for (const inactive of [null, { ...status, enabled: false }, { ...status, configured: false }]) {
    assert.equal(aiMenu(inactive, assert.fail), undefined);
  }
  const calls = [];
  const menu = aiMenu(status, (action, target) => calls.push([action, target]));
  assert.equal(slashCommands.length, 13);
  assert.match(menu.hint, /正文.*127\.0\.0\.1:11434.*test/);
  menu.items.forEach(item => item.run());
  assert.deepEqual(calls, ['extract_tasks', 'summarize', 'polish', 'suggest_tags'].map(id => [id, status]));
});

test('invalidation includes edits reverted to identical text, dirty drafts, owner and stored revision', () => {
  const desktop = { ...saved, placement: 'desktop' };
  assert.equal(editorOwner(desktop), 'note-a');
  assert.equal(editorOwner({ ...desktop, window: { collapsed: true } }), 'main');
  assert.ok(matchesSnapshot(snapshot, saved, saved, 3, false));
  for (const args of [
    [saved, saved, 4, false], [saved, saved, 3, true], [saved, desktop, 3, false],
    [desktop, saved, 3, false], [{ ...saved, revision: 5 }, saved, 3, false],
    [saved, { ...saved, id: 'b' }, 3, false], [saved, { ...saved, lifecycle: 'trash' }, 3, false],
    [{ ...saved, content: 'changed' }, saved, 3, false],
  ]) assert.equal(matchesSnapshot(snapshot, ...args), false);
});

test('tag suggestions filter duplicates and invalid tags, and merge only selected tags within capacity', () => {
  const tags = suggestedTags('```json\n[" #工作 ", "new", "NEW", "ok", null, "x\\ny", "123456789012345678901"]\n```', ['工作']);
  assert.deepEqual(tags, ['new', 'ok']);
  assert.deepEqual(mergeTags(['工作'], [tags[1]]), ['工作', 'ok']);
  const existing = Array.from({ length: 11 }, (_, i) => 't' + i);
  assert.deepEqual(mergeTags(existing, ['T1', 'last', 'over']), [...existing, 'last']);
  assert.deepEqual(suggestedTags('读书，工作、项目', ['工作']), ['读书', '项目']);
});

test('preview is lossless escaped text and append adds one blank line', () => {
  const proposal = '正文<img src="https://example.invalid/track">![x](https://example.invalid/x)';
  const diff = textDiff(saved.content, proposal, true);
  assert.equal(diff.prefix + diff.added + diff.suffix, proposal);
  assert.equal(appendProposal('正文\r\n\r\n', '\n结果'), '正文\n\n结果');
  const component = readFileSync('src/components/InlineAI.svelte', 'utf8');
  assert.match(component, /<ins>\{diff.added\}<\/ins>/);
  assert.doesNotMatch(component, /\{@html|<img|<MilkdownEditor/);
  assert.doesNotMatch(aiError('https://example.invalid?key=secret'), /secret/);
});

test('Milkdown replacement is one isolated history event even between adjacent keystrokes', () => {
  let state = stateFor(p('abc'), 4, 4, [history()]);
  const dispatch = tr => { state = state.apply(tr); };
  dispatch(state.tr.insertText('d'));
  const before = state.doc;
  const proposal = schema.node('doc', null, [p('one'), p('two')]);
  const tr = replaceBody(state, proposal);
  assert.equal(tr.steps.length, 1);
  dispatch(tr);
  dispatch(state.tr.insertText('!'));
  assert.ok(undo(state, dispatch));
  assert.ok(state.doc.eq(proposal));
  assert.ok(undo(state, dispatch));
  assert.ok(state.doc.eq(before));
  assert.ok(redo(state, dispatch));
  assert.ok(state.doc.eq(proposal));
});

// Exercise the actual component script, substituting only Svelte lifecycle, DOM and IPC boundaries.
function script(name, props, api, extra) {
  const body = readFileSync('src/components/' + name + '.svelte', 'utf8').split('</script>')[0].split('<script lang="ts">')[1];
  const { outputText } = ts.transpileModule(body + '\n' + extra, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  const exports = {};
  const identity = x => x;
  runInNewContext(outputText, {
    exports, require: () => api, crypto: globalThis.crypto, $aiStatus: status,
    $props: () => props, $state: Object.assign(identity, { raw: identity }), $effect: fn => fn(), $derived: identity,
    requestAnimationFrame: fn => fn(),
  });
  return exports;
}

test('SourceEditor replace and append each undo in one step via keyboard and normal onChange', () => {
  const values = [];
  const editor = script('SourceEditor', { value: 'body', onChange: text => values.push(text) }, {
    createEditorShortcutLookup: () => ({ update() {}, match: () => null }),
  }, 'textarea = {focus() {}, setSelectionRange() {}}; export { handleKeydown };');
  for (const [modifier, value] of [['metaKey', 'replace'], ['ctrlKey', 'body\n\nappend']]) {
    assert.ok(editor.applyAI(value));
    editor.handleKeydown({ key: 'z', [modifier]: true, preventDefault() {} });
    assert.deepEqual(values.slice(-2), [value, 'body']);
  }
});

function panel(response = () => '建议') {
  let generation = 1, revision = saved.revision;
  const applied = [], calls = [];
  const component = script('InlineAI', {
    note: saved, owner: 'main', assertReady() {},
    editor: { applyAI: text => { applied.push(text); return true; } },
  }, {
    ...ai, onDestroy() {}, tick: async () => {}, editGeneration: () => generation, savedRevision: () => revision,
    hasLocalEdits: () => false, flushNoteSave: async () => {}, flushAppliedEdit: async id => calls.push('flush:' + id),
    async invoke(command, args) {
      calls.push(command);
      if (command === 'saved_note_for_copy') return { ...saved, revision };
      if (command === 'ai_run') { assert.equal(args.run.revision, 4); return response(); }
    },
  }, 'export { apply, cancel }; export const result = () => ({proposal, message});');
  return { ...component, applied, calls, edit: () => generation++, change: () => revision++ };
}

test('a response cannot auto-apply and both receipt and acceptance revalidate the saved note', async () => {
  const view = panel();
  await view.run('polish', status);
  assert.equal(view.result().proposal, '建议');
  assert.deepEqual(view.applied, []);
  await view.apply('append');
  assert.deepEqual(view.applied, ['正文\n\n建议']);
  assert.deepEqual(view.calls, ['saved_note_for_copy', 'ai_run', 'saved_note_for_copy', 'saved_note_for_copy', 'flush:a']);
  for (const change of ['edit', 'change']) {
    const stale = panel();
    await stale.run('summarize', status);
    stale[change]();
    await stale.apply('replace');
    assert.deepEqual(stale.applied, []);
    assert.match(stale.result().message, /已更改/);
  }
});

test('late responses cannot reopen a cancelled preview or overwrite an edited note', async () => {
  for (const invalidate of ['cancel', 'edit', 'change']) {
    const started = Promise.withResolvers(), response = Promise.withResolvers();
    const view = panel(() => { started.resolve(); return response.promise; });
    const running = view.run('polish', status);
    await started.promise;
    view[invalidate]();
    response.resolve('late');
    await running;
    assert.equal(view.result().proposal, '');
    assert.deepEqual(view.applied, []);
    if (invalidate === 'cancel') assert.ok(view.calls.includes('ai_cancel'));
    else assert.match(view.result().message, /已更改/);
  }
});
