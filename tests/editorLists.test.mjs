import assert from 'node:assert/strict';
import test from 'node:test';
import { fromMarkdown } from 'mdast-util-from-markdown';
import { nodesCtx } from '@milkdown/kit/core';
import { Clock, Container, Ctx } from '@milkdown/kit/ctx';
import { Schema } from '@milkdown/kit/prose/model';
import { ParserState } from '@milkdown/kit/transformer';
import { bulletListSchema, docSchema, orderedListSchema, paragraphSchema, textSchema } from '@milkdown/kit/preset/commonmark';
import { extendListItemSchemaForTask } from '@milkdown/kit/preset/gfm';

// Exercise Milkdown's Markdown runners with the same node types as the editor.
// A validation failure can silently drop a list while preserving its neighbours.
for (const kind of ['bullet', 'ordered', 'task']) {
  test('the editor keeps ' + kind + ' lists between paragraphs', async () => {
    const ctx = new Ctx(new Container(), new Clock());
    const specs = [docSchema, textSchema, paragraphSchema, bulletListSchema, orderedListSchema, extendListItemSchemaForTask];
    ctx.inject(nodesCtx, []);
    for (const plugin of specs.flat()) await plugin(ctx)();
    const nodes = Object.fromEntries(ctx.get(nodesCtx));
    const list = kind === 'ordered' ? '1. 甲\n2. 乙' : '- 甲\n- 乙';
    const tree = fromMarkdown('开始\n\n' + list + '\n\n结束');
    if (kind === 'task') tree.children[1].children.forEach((item, i) => item.checked = i === 1);
    const parser = new ParserState(new Schema({ nodes }));
    parser.next(tree);
    const doc = parser.toDoc();
    assert.equal(doc.textContent, '开始甲乙结束');
    assert.equal(doc.child(1).type.name, kind === 'ordered' ? 'ordered_list' : 'bullet_list');
    if (kind === 'task') assert.equal(doc.child(1).lastChild.attrs.checked, true);
  });
}
