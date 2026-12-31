import { remarkStringifyOptionsCtx, marksCtx, nodesCtx, schemaCtx } from '@milkdown/kit/core';
import { Clock, Container, Ctx } from '@milkdown/kit/ctx';
import { Schema } from '@milkdown/kit/prose/model';
import { EditorState, TextSelection } from '@milkdown/kit/prose/state';
import * as cm from '@milkdown/kit/preset/commonmark';
import * as gfm from '@milkdown/kit/preset/gfm';

const ctx = new Ctx(new Container(), new Clock());
ctx.inject(remarkStringifyOptionsCtx, {}).inject(nodesCtx, []).inject(marksCtx, []);
const specs = [
  cm.docSchema, cm.textSchema, cm.paragraphSchema, cm.bulletListSchema, cm.orderedListSchema,
  gfm.extendListItemSchemaForTask, cm.headingIdGenerator, cm.headingSchema, cm.blockquoteSchema, cm.codeBlockSchema,
  cm.hrSchema, cm.strongSchema, cm.emphasisSchema, cm.inlineCodeSchema, cm.linkSchema, gfm.strikethroughSchema,
  gfm.tableSchema, gfm.tableHeaderRowSchema, gfm.tableRowSchema, gfm.tableHeaderSchema, gfm.tableCellSchema,
];
for (const plugin of specs.flat()) await plugin(ctx)();
export const schema = new Schema({ nodes: Object.fromEntries(ctx.get(nodesCtx)), marks: Object.fromEntries(ctx.get(marksCtx)) });
ctx.inject(schemaCtx, schema);
export const table = () => gfm.createTable(ctx, 3, 2);
export const p = text => schema.node('paragraph', null, text ? schema.text(text) : []);
export const li = (text, checked = null) => schema.node('list_item', { checked }, p(text));
export function stateFor(content, anchor = 1, head = anchor, plugins = []) {
  const doc = schema.node('doc', null, content);
  return EditorState.create({ schema, doc, selection: TextSelection.create(doc, anchor, head), plugins });
}
