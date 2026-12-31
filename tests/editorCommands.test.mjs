import test from 'node:test';
import assert from 'node:assert/strict';
import { inputRules } from '@milkdown/kit/prose/inputrules';
import { history, undo } from '@milkdown/kit/prose/history';
import { editorCommand, moveBlock, pasteLink, taskInputRule } from '../src/lib/editorCommands.ts';
import { schema, stateFor, p, li } from './editorFixture.mjs';

const list = (...items) => schema.node('bullet_list', null, items);
const run = (state, action) => {
  const tr = editorCommand(state, action);
  tr.doc.check();
  return state.apply(tr);
};

for (const block of [p('甲乙'), schema.node('heading', { level: 2 }, schema.text('甲乙'))]) {
  test(block.type.name + ' becomes an unchecked task and unwraps to a paragraph at the same offset', () => {
    let state = run(stateFor(block, 2), 'toggleTask');
    assert.equal(state.doc.firstChild.type.name, 'bullet_list');
    assert.equal(state.doc.firstChild.firstChild.attrs.checked, false);
    assert.equal(state.selection.$from.parentOffset, 1);
    const tr = editorCommand(state, 'toggleTaskChecked');
    assert.equal(tr.getMeta('celebrateTask'), 1);
    state = state.apply(tr);
    assert.equal(state.doc.firstChild.firstChild.attrs.checked, true);
    state = run(state, 'toggleTaskChecked');
    assert.equal(state.doc.firstChild.firstChild.attrs.checked, false);
    state = run(state, 'toggleTask');
    assert.ok(state.doc.firstChild.eq(p('甲乙')));
    assert.equal(state.selection.from, 2);
    assert.equal(editorCommand(state, 'toggleTaskChecked'), null);
  });
}

for (const kind of ['bullet_list', 'ordered_list']) {
  test(kind + ' turns just the current item into a task and lifts it without dropping siblings', () => {
    const block = schema.node(kind, null, [li('a'), li('middle'), li('z')]);
    let state = run(stateFor(block, 10), 'toggleTask');
    assert.equal(state.doc.firstChild.child(1).attrs.checked, false);
    assert.equal(state.doc.firstChild.child(0).attrs.checked, null);
    assert.equal(state.selection.from, 10);
    state = run(state, 'toggleTask');
    assert.equal(state.doc.childCount, 3);
    assert.ok(state.doc.child(1).eq(p('middle')));
    assert.equal(state.doc.textContent, 'amiddlez');
    assert.equal(state.selection.$from.parentOffset, 2);
  });
}

test('blockquote and list commands toggle without nesting', () => {
  for (const action of ['blockquote', 'orderedList', 'bulletList', 'codeBlock']) {
    const state = stateFor(p('abc'), 2);
    const wrapped = run(state, action);
    assert.ok(!wrapped.doc.eq(state.doc));
    const lifted = run(wrapped, action);
    assert.ok(lifted.doc.eq(state.doc));
    assert.ok(lifted.selection.eq(state.selection));
  }
});

test('formatting uses the actual Milkdown mark names and toggles marks', () => {
  for (const [action, mark] of Object.entries({ bold: 'strong', italic: 'emphasis', inlineCode: 'inlineCode', strikethrough: 'strike_through' })) {
    const state = stateFor(p('abc'), 1, 3);
    const marked = run(state, action);
    assert.equal(marked.doc.firstChild.firstChild.marks[0].type.name, mark);
    assert.ok(run(marked, action).doc.eq(state.doc));
  }
});

test('task input rule handles ASCII and full-width brackets in paragraphs and bullets', () => {
  const rules = inputRules({ rules: [taskInputRule(() => true)] });
  for (const marker of ['[]', '[ ]', '[x]', '[X]', '【】', '【 】', '【\u3000】', '【x】', '【X】']) {
    for (const bullet of [false, true]) {
      const cursor = marker.length + (bullet ? 3 : 1);
      const view = {
        state: stateFor(bullet ? list(li(marker + '后文')) : p(marker + '后文'), cursor),
        dispatch(tr) { this.state = this.state.apply(tr); },
      };
      assert.equal(rules.props.handleTextInput(view, cursor, cursor, ' '), true);
      assert.equal(view.state.doc.firstChild.firstChild.attrs.checked, /x/i.test(marker));
      assert.equal(view.state.doc.textContent, '后文');
      assert.equal(view.state.selection.$from.parentOffset, 0);
    }
  }
  for (const [block, cursor] of [[p('a[]'), 4], [p('【标题】'), 5], [list(li('[]', false)), 5], [schema.node('code_block', null, schema.text('[]')), 3]]) {
    assert.equal(rules.props.handleTextInput({ state: stateFor(block, cursor) }, cursor, cursor, ' '), false);
  }
  assert.equal(rules.props.handleTextInput({ state: stateFor(p('[]'), 3), composing: true }, 3, 3, ' '), false);
  assert.equal(taskInputRule(() => false).handler(stateFor(p('[]'), 3), ['[] ', ''], 1, 3), null);
});

test('URL paste adds a link without replacing the selected text and skips code', () => {
  const state = stateFor(p('abc'), 2, 4);
  const url = 'https://example.test/path';
  const tr = pasteLink(state, url);
  assert.equal(tr.doc.textContent, 'abc');
  assert.equal(tr.doc.firstChild.lastChild.marks[0].attrs.href, url);
  assert.ok(tr.selection.eq(state.selection));
  assert.equal(pasteLink(stateFor(p('abc')), url), null);
  assert.equal(pasteLink(run(state, 'inlineCode'), url), null);
  assert.equal(pasteLink(run(state, 'codeBlock'), url), null);
});

test('moving a block preserves reversed selection, sibling order and one-step undo', () => {
  const state = stateFor([p('one'), p('two'), p('three')], 9, 7, [history()]);
  const moved = state.apply(moveBlock(state, -1));
  assert.equal(moved.doc.textContent, 'twoonethree');
  assert.equal(moved.selection.anchor, 4);
  assert.equal(moved.selection.head, 2);
  assert.equal(moveBlock(moved, -1), null);
  assert.ok(moveBlock(moved, 1).doc.eq(state.doc));
  assert.ok(undo(moved, tr => assert.ok(tr.doc.eq(state.doc))));
});

test('moving a list item stays inside its list and keeps checked state and cursor', () => {
  const state = stateFor([list(li('甲', true), li('乙乙', false)), p('尾')], 4);
  const moved = state.apply(moveBlock(state, 1));
  assert.equal(moved.doc.textContent, '乙乙甲尾');
  assert.equal(moved.doc.firstChild.lastChild.attrs.checked, true);
  assert.equal(moved.selection.$from.parentOffset, 1);
  assert.equal(moveBlock(moved, 1), null);
  assert.ok(moveBlock(moved, -1).doc.eq(state.doc));
});

test('preset formatting keys are disabled without changing heading, list, table or hardbreak navigation', async () => {
  const { Clock, Container, Ctx } = await import('@milkdown/kit/ctx');
  const cm = await import('@milkdown/kit/preset/commonmark');
  const gfm = await import('@milkdown/kit/preset/gfm');
  const { configureEditorKeymaps } = await import('../src/lib/editorCommands.ts');
  const ctx = new Ctx(new Container(), new Clock());
  const maps = Object.entries({ ...cm, ...gfm }).filter(([name]) => name.endsWith('Keymap'));
  for (const [, map] of maps) await map.ctx(ctx)();
  const allBindings = () => Object.fromEntries(maps.flatMap(([, map]) => Object.entries(ctx.get(map.key))));
  const before = allBindings();
  configureEditorKeymaps(ctx);
  const after = allBindings();
  for (const [name, value] of Object.entries(after)) {
    const keep = ['DowngradeHeading', 'NextListItem', 'SinkListItem', 'LiftListItem', 'LiftFirstListItem',
      'InsertHardbreak', 'NextCell', 'PrevCell', 'ExitTable'];
    if (keep.includes(name)) assert.deepEqual(value.shortcuts, before[name].shortcuts, name);
    else assert.deepEqual(value.shortcuts, [], name);
  }
  assert.deepEqual(after.DowngradeHeading.shortcuts, ['Delete', 'Backspace']);
  assert.equal(after.NextListItem.shortcuts, 'Enter');
  assert.equal(after.InsertHardbreak.shortcuts, 'Shift-Enter');
  assert.ok(after.NextCell.shortcuts.includes('Tab'));
  assert.ok(after.PrevCell.shortcuts.includes('Shift-Tab'));
});

test('unwrapping a task with a nested list keeps its children, siblings and cursor', () => {
  const nested = list(li('child', true));
  const first = schema.node('list_item', { checked: true }, [p('parent'), nested]);
  const state = run(stateFor(list(first, li('sibling')), 5), 'toggleTask');
  assert.equal(state.selection.from, 3);
  assert.ok(state.doc.firstChild.eq(p('parent')));
  assert.ok(state.doc.child(1).eq(nested));
  assert.equal(state.doc.lastChild.textContent, 'sibling');
});
