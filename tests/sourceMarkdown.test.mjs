import test from 'node:test';
import assert from 'node:assert/strict';
import { listEnter, moveSelectedLines, sourceCommand, sourceTaskInput, wrapPasteUrl } from '../src/lib/sourceMarkdown.ts';

for (const [action, expected] of Object.entries({
  bold: '**内容**', italic: '*内容*', inlineCode: '`内容`', strikethrough: '~~内容~~',
  heading1: '# 内容', heading2: '## 内容', heading3: '### 内容',
  toggleTask: '- [ ] 内容', bulletList: '- 内容', orderedList: '1. 内容', blockquote: '> 内容',
  codeBlock: '```\n内容\n```',
})) {
  test(action + ' formats without losing the selection and toggles back', () => {
    const original = { value: 'a\n内容\nz', start: 2, end: 4 };
    const next = sourceCommand(original.value, 2, 4, action);
    assert.equal(next.value, 'a\n' + expected + '\nz');
    assert.equal(next.value.slice(next.start, next.end), '内容');
    assert.deepEqual(sourceCommand(next.value, next.start, next.end, action), original);
  });
}

test('block conversion replaces old markers and preserves indent, cursor and task body', () => {
  for (const marker of ['- ', '12. ', '## ', '> ']) {
    const result = sourceCommand('  ' + marker + 'abc', marker.length + 3, marker.length + 3, 'toggleTask');
    assert.deepEqual(result, { value: '  - [ ] abc', start: 9, end: 9 });
  }
  assert.deepEqual(sourceCommand('- [X] todo', 8, 8, 'paragraph'), { value: 'todo', start: 2, end: 2 });
  assert.equal(sourceCommand('abc', 1, 1, 'paragraph'), null);
  assert.deepEqual(sourceCommand('', 0, 0, 'bold'), { value: '****', start: 2, end: 2 });
  assert.equal(sourceCommand('a\nb\nc', 0, 4, 'orderedList').value, '1. a\n2. b\nc');
});

test('checking toggles tasks only', () => {
  const next = sourceCommand('- [ ] abc', 7, 7, 'toggleTaskChecked');
  assert.deepEqual(next, { value: '- [x] abc', start: 7, end: 7 });
  assert.equal(sourceCommand(next.value, next.start, next.end, 'toggleTaskChecked').value, '- [ ] abc');
  assert.equal(sourceCommand('- abc', 3, 3, 'toggleTaskChecked'), null);
});

test('move entire selected lines, preserving partial selection and respecting document edges', () => {
  const text = 'a\nbb\nccc\nd';
  assert.deepEqual(moveSelectedLines(text, 3, 6, -1), { value: 'bb\nccc\na\nd', start: 1, end: 4 });
  assert.deepEqual(moveSelectedLines(text, 3, 6, 1), { value: 'a\nd\nbb\nccc', start: 5, end: 8 });
  assert.equal(moveSelectedLines(text, 0, 2, -1), null);
  assert.equal(moveSelectedLines(text, 9, 9, 1), null);
  assert.deepEqual(moveSelectedLines('a\nb\nc', 0, 2, 1), { value: 'b\na\nc', start: 2, end: 4 });
});

test('only one valid HTTP(S) URL pasted over a selection becomes a link', () => {
  assert.deepEqual(wrapPasteUrl('a名称b', 1, 3, ' https://example.com/a(b)\n'),
    { value: 'a[名称](https://example.com/a%28b%29)b', start: 2, end: 4 });
  assert.equal(wrapPasteUrl('a', 0, 1, 'http://localhost:3000').value, '[a](http://localhost:3000)');
  assert.equal(wrapPasteUrl('', 0, 0, 'https://example.org'), null);
  for (const value of ['https://', 'https://x z', 'http://a\nhttps://b', 'ftp://x', 'javascript:alert(1)']) {
    assert.equal(wrapPasteUrl('x', 0, 1, value), null);
  }
});

test('Enter clears an empty list marker but continues populated bullets, numbers and tasks', () => {
  for (const marker of ['- [ ] ', '- ', '1. ', '  + [x] ', '* ']) {
    assert.deepEqual(listEnter('a\n' + marker + '\nz', marker.length + 2), { value: 'a\n\nz', start: 2, end: 2 });
  }
  for (const [line, next] of [['  9. abc', '  10. '], ['- [x] abc', '- [ ] '], ['* abc', '* ']]) {
    assert.equal(listEnter(line, line.length).value, line + '\n' + next);
  }
  assert.equal(listEnter('abc', 3), null);
});

test('brackets followed by space create source tasks at a line start only', () => {
  for (const marker of ['[]', '[ ]', '- []', '[x]', '[X]', '【】', '【 】', '【\u3000】', '- 【】', '【x】', '【X】']) {
    assert.equal(sourceTaskInput(marker, marker.length).value, /x/i.test(marker) ? '- [x] ' : '- [ ] ');
  }
  assert.equal(sourceTaskInput('a[]', 3), null);
  assert.equal(sourceTaskInput('【标题】', 4), null);
});
