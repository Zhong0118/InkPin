import test from 'node:test';
import assert from 'node:assert/strict';
import { Schema } from '@milkdown/kit/prose/model';
import { __parseFromClipboard } from '@milkdown/kit/prose/view';

test('Milkdown accepts fragments created by the clipboard parser', () => {
  // Code blocks use the real text paste path without needing a browser DOM.
  const schema = new Schema({ nodes: {
    doc: { content: 'code+' },
    code: { content: 'text*', code: true },
    text: {},
  } });
  const block = schema.node('code');
  const context = schema.node('doc', null, [block]).resolve(1);
  const view = { state: { schema }, someProp() {} };
  const slice = __parseFromClipboard(view, '第一行\r\nInk', null, true, context);
  // A second copy of prosemirror-model produces an incompatible Fragment.
  assert.equal(schema.node('code', null, slice.content).textContent, '第一行\nInk');
});
