import test from 'node:test';
import assert from 'node:assert/strict';
import { history, undo } from '@milkdown/kit/prose/history';
import { filterSlashCommands, slashCommands, slashTrigger } from '../src/lib/slashCommands.ts';
import { slashCommand } from '../src/lib/editorCommands.ts';
import { schema, stateFor, p, table } from './editorFixture.mjs';

const trigger = (text, readonly = false) => slashTrigger(stateFor(p(text), text.length + 1), readonly);

test('slash triggers only at a boundary, with a bounded query before an empty cursor', () => {
  assert.deepEqual(trigger('/'), { from: 1, to: 2, query: '' });
  assert.deepEqual(trigger('前缀 /待办'), { from: 4, to: 7, query: '待办' });
  assert.equal(trigger('a'.repeat(100) + ' /' + 'b'.repeat(24)).query.length, 24);
  for (const text of ['word/todo', 'https://foo', '、', '、todo', '//', '/x y', '/foo/', '/' + 'a'.repeat(25), 'a/' + 'b'.repeat(24)]) {
    assert.equal(trigger(text), null, text);
  }
  assert.equal(trigger('/todo', true), null);
  assert.equal(slashTrigger(stateFor(p('/todo'), 2, 4), false), null);
  assert.equal(slashTrigger(stateFor(schema.node('code_block', null, schema.text('/td')), 4), false), null);
  const inline = schema.node('paragraph', null, schema.text('/todo', [schema.marks.inlineCode.create()]));
  assert.equal(slashTrigger(stateFor(inline, 3), false), null);
  assert.equal(slashTrigger(stateFor(inline, 6), false), null);
});

test('commands filter on Chinese, case-insensitive aliases and pinyin and hide native images on web', () => {
  for (const [query, command] of [['待办', 'toggleTask'], ['DAIBAN', 'toggleTask'], ['Td', 'toggleTask'], ['H2', 'heading2'], ['biaoge', 'table'], ['分割', 'hr']]) {
    assert.equal(filterSlashCommands(query, true)[0].id, command);
  }
  assert.equal(filterSlashCommands('标题', false).length, 3);
  assert.equal(filterSlashCommands('img', false).length, 0);
  assert.equal(filterSlashCommands('', false).length, 12);
  assert.equal(filterSlashCommands('tupian', true)[0].id, 'image');
});

for (const { id, keywords } of slashCommands) {
  test('/' + id + ' deletes query and applies the command in one history step', () => {
    const text = '/' + keywords.split(' ')[0];
    const initial = stateFor(p(''), 1, 1, [history()]);
    const state = initial.apply(initial.tr.insertText(text));
    const tr = slashCommand(state, slashTrigger(state, false), id, id === 'table' ? table() : undefined, new Date(2026, 2, 4, 5, 6));
    const result = state.apply(tr);
    result.doc.check();
    const first = result.doc.firstChild;
    assert.equal(result.doc.childCount, id === 'hr' ? 2 : 1);
    assert.equal(result.doc.textContent, id === 'date' ? '2026-03-04' : id === 'time' ? '05:06' : '');
    if (id.startsWith('heading')) assert.equal(first.attrs.level, Number(id.at(-1)));
    else if (id === 'toggleTask') assert.equal(first.firstChild.attrs.checked, false);
    else if (id === 'table') {
      assert.equal(first.childCount, 3);
      assert.equal(first.firstChild.childCount, 2);
      assert.equal(result.selection.$from.node(-1).type.name, 'table_header');
      assert.equal(result.selection.from, 4);
    } else {
      assert.equal(first.type.name, ({ bulletList: 'bullet_list', orderedList: 'ordered_list', blockquote: 'blockquote', codeBlock: 'code_block', hr: 'hr' })[id] ?? 'paragraph');
    }
    assert.ok(undo(result, step => assert.ok(step.doc.eq(state.doc))));
  });
}

test('non-empty slash commands preserve existing text on both sides of the caret', () => {
  const state = stateFor(p('前缀 /todo后缀'), 9);
  const tr = slashCommand(state, slashTrigger(state, false), 'toggleTask');
  assert.equal(tr.doc.textContent, '前缀 后缀');
  assert.equal(tr.doc.firstChild.firstChild.attrs.checked, false);
  assert.equal(tr.selection.$from.parentOffset, 3);
});
