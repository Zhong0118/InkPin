import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import * as shortcuts from '../src/lib/editorShortcuts.ts';

const { createEditorShortcutLookup, defaultEditorShortcuts: defaults, editorShortcutConflict, editorShortcutFromEvent,
  normalizeEditorShortcut, normalizeEditorShortcuts } = shortcuts;

test('editor defaults are portable, unique and conflict-free', () => {
  assert.equal(defaults.toggleTask, 'CmdOrCtrl+D');
  assert.equal(new Set(Object.values(defaults)).size, 14);
  for (const [action, key] of Object.entries(defaults)) {
    assert.equal(editorShortcutConflict(action, key, defaults, { toggleWindow: 'CmdOrCtrl+Option+N' }), '');
    assert.equal(normalizeEditorShortcut(key), key);
  }
  assert.equal(normalizeEditorShortcut(' shift + control + option + keyd '), 'CmdOrCtrl+Alt+Shift+D');
  assert.equal(normalizeEditorShortcut('Shift+E'), '');
});

test('recording and lookup work with Option-generated symbols, dead keys, Ctrl and Cmd', () => {
  const lookup = createEditorShortcutLookup();
  lookup.update(defaults);
  for (const [key, code, action] of [['¡', 'Digit1', 'heading1'], ['Dead', 'KeyC', 'codeBlock'], ['º', 'Digit0', 'paragraph']]) {
    for (const modifier of ['metaKey', 'ctrlKey']) {
      const event = { key, code, [modifier]: true, altKey: true };
      assert.equal(lookup.match(event), action);
      assert.equal(editorShortcutFromEvent({ ...event, isComposing: true }), '');
      assert.equal(editorShortcutFromEvent({ ...event, keyCode: 229 }), '');
    }
  }
  assert.equal(editorShortcutFromEvent({ key: 'd', code: 'KeyD' }), '');
});

test('prevents app, system, global and editor conflicts, including aliases', () => {
  const conflict = key => editorShortcutConflict('toggleTask', key, defaults, { quickCapture: 'CmdOrCtrl+Option+Space' });
  for (const key of [...'KNFWST/,123456789CVXAZYQHM=-0', 'Shift+F', 'Shift+G', 'Shift+=']) {
    assert.match(conflict('Ctrl+' + key), /保留/);
  }
  assert.match(conflict('Alt+ArrowUp'), /保留/);
  assert.match(conflict('Cmd+Alt+Space'), /全局/);
  assert.match(conflict('Ctrl+B'), /加粗/);
  assert.match(conflict('Alt+Cmd+Digit1'), /标题/);
  assert.equal(conflict(''), '');
  assert.equal(conflict('Ctrl+D'), '');
});

test('missing, malformed and duplicated values are repaired, while unbindings and reassignments survive', () => {
  assert.deepEqual(normalizeEditorShortcuts(), defaults);
  const config = normalizeEditorShortcuts({ toggleTask: 'Cmd+L', bold: '', italic: 'Cmd+L', heading2: 'INVALID',
    heading3: 3, codeBlock: 'Ctrl+N', other: 'Ctrl+A' });
  assert.deepEqual(config, { ...defaults, toggleTask: 'CmdOrCtrl+L', bold: '' });
  const lookup = createEditorShortcutLookup();
  const match = key => lookup.match({ ctrlKey: true, key, code: 'Key' + key });
  lookup.update(defaults);
  assert.equal(match('D'), 'toggleTask');
  assert.equal(match('B'), 'bold');
  lookup.update(config);
  assert.equal(match('B'), undefined);
  assert.equal(match('D'), undefined);
  assert.equal(match('L'), 'toggleTask');
  assert.equal(lookup.match({ key: 'l', code: 'KeyL' }), undefined);
  lookup.update({ ...defaults });
  assert.equal(match('D'), 'toggleTask');
  assert.equal(match('L'), undefined);
  assert.equal(normalizeEditorShortcuts({ bold: 'Ctrl+I', italic: 'Ctrl+B' }).italic, 'CmdOrCtrl+B');
  assert.equal(normalizeEditorShortcuts({}, { newNote: 'Ctrl+D' }).toggleTask, '');
});

test('settings migrate old JSON and keep editor overrides independent of defaults', async () => {
  let saved = { opacity: 0.7, theme: 'mint' };
  const exports = {};
  const { outputText } = ts.transpileModule(readFileSync('src/lib/settings.ts', 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  runInNewContext(outputText, {
    exports, navigator: { platform: 'MacIntel' },
    require(name) {
      if (name === './editorShortcuts') return shortcuts;
      if (name === '$app/environment') return { browser: true };
      if (name === '@tauri-apps/api/core') return { invoke: async () => JSON.stringify(saved) };
      throw new Error(name);
    },
  });
  const old = await exports.loadSettings();
  assert.deepEqual({ ...old.editorShortcuts }, defaults);
  assert.equal(old.defaultNote.opacity, 0.7);
  assert.equal(old.defaultNote.theme, 'mint');
  old.editorShortcuts.bold = '';
  assert.equal(exports.createDefaultSettings().editorShortcuts.bold, 'CmdOrCtrl+B');
  saved = { editorShortcuts: { toggleTask: '', bold: 'Cmd+Option+Digit9' } };
  const current = await exports.loadSettings();
  assert.deepEqual(current.editorShortcuts, { ...defaults, toggleTask: '', bold: 'CmdOrCtrl+Alt+9' });
});

for (const [path, handler] of [['src/routes/center/+page.svelte', 'handleGlobalKeydown'], ['src/routes/+page.svelte', 'handleKeydown']]) {
  test(path + ' preserves zoom shortcuts without capturing modified editor keys', () => {
    const source = readFileSync(path, 'utf8').split('  function ' + handler)[1].split('\n  }')[0];
    const fn = ts.transpile('function ' + handler + source + '\n}', { target: ts.ScriptTarget.ESNext });
    const actions = [];
    const keydown = runInNewContext(fn + ';' + handler, {
      ready: true, document: { body: {} }, statsOpen: false, todoBoardOpen: false, settingsOpen: false,
      paletteOpen: false, versionsOpen: false, reminderOpen: false, templatesOpen: false,
      adjustFontSize: n => actions.push(n),
    });
    for (const key of ['0', '-', '=', 'f', 's', 't', 'n', 'w', '/', ',', 'k']) {
      keydown({ key, ctrlKey: true, altKey: true, preventDefault: () => assert.fail(key) });
    }
    for (const key of ['0', '-', 's', 't', 'n', 'w', '/', ',', 'k']) {
      keydown({ key, metaKey: true, shiftKey: true, preventDefault: () => assert.fail(key) });
    }
    keydown({ key: '0', ctrlKey: true, preventDefault() {} });
    keydown({ key: '+', ctrlKey: true, shiftKey: true, preventDefault() {} });
    assert.deepEqual(actions, ['reset', 1]);
  });
}
