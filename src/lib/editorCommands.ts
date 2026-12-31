import type { Ctx } from "@milkdown/kit/ctx";
import {
  blockquoteKeymap, bulletListKeymap, codeBlockKeymap, emphasisKeymap, headingKeymap,
  inlineCodeKeymap, orderedListKeymap, paragraphKeymap, strongKeymap,
} from "@milkdown/kit/preset/commonmark";
import { strikethroughKeymap } from "@milkdown/kit/preset/gfm";
import { toggleMark } from "@milkdown/kit/prose/commands";
import { closeHistory } from "@milkdown/kit/prose/history";
import { InputRule } from "@milkdown/kit/prose/inputrules";
import { NodeRange, type Node, type ResolvedPos } from "@milkdown/kit/prose/model";
import { TextSelection, type EditorState, type Transaction } from "@milkdown/kit/prose/state";
import { findWrapping, liftTarget, StepMap } from "@milkdown/kit/prose/transform";
import type { EditorShortcutAction } from "./editorShortcuts";
import type { SlashCommand, SlashTrigger } from "./slashCommands";

// An empty array registers no binding. The same preset also handles heading deletion.
export function configureEditorKeymaps(ctx: Ctx) {
  const formatting = [
    strongKeymap, emphasisKeymap, inlineCodeKeymap, strikethroughKeymap, headingKeymap,
    paragraphKeymap, bulletListKeymap, orderedListKeymap, blockquoteKeymap, codeBlockKeymap,
  ];
  for (const map of formatting) {
    ctx.update(map.key.name, (keys: Record<string, { shortcuts: string | string[] }>) =>
      Object.fromEntries(Object.entries(keys).map(([name, config]) =>
        [name, name === "DowngradeHeading" ? config : { shortcuts: [] }])));
  }
}

function ancestor(pos: ResolvedPos, name: string) {
  for (let depth = pos.depth; depth > 0; depth--) {
    if (pos.node(depth).type.name === name) return depth;
  }
  return 0;
}

function unwrap(tr: Transaction, depth: number) {
  const { $from } = tr.selection;
  // Lifting only the first paragraph would strand nested lists in an invalid list_item.
  const range = $from.node(depth).type.name === "list_item"
    ? new NodeRange(tr.doc.resolve($from.start(depth)), tr.doc.resolve($from.end(depth)), depth)
    : $from.blockRange($from, node => node === $from.node(depth));
  if (!range) return null;
  const target = liftTarget(range);
  return target == null ? null : tr.lift(range, target);
}

function listCommand(tr: Transaction, action: "toggleTask" | "bulletList" | "orderedList", checked = false) {
  const { $from } = tr.selection;
  const { nodes } = tr.doc.type.schema;
  const task = action === "toggleTask";
  const ordered = action === "orderedList";
  const list = ordered ? nodes.ordered_list : nodes.bullet_list;
  const depth = ancestor($from, "list_item");
  if (depth) {
    const item = $from.node(depth);
    const pos = $from.before(depth);
    if (task) {
      if (item.attrs.checked != null) return unwrap(tr, depth);
      return tr.setNodeAttribute(pos, "checked", checked);
    }
    if (item.attrs.checked == null && $from.node(depth - 1).type === list) return unwrap(tr, depth);
    if (!unwrap(tr, depth)) return null;
  }
  const cursor = tr.selection.$from;
  if (!cursor.parent.isTextblock || cursor.parent.type.spec.code) return null;
  if (cursor.parent.type !== nodes.paragraph) tr.setBlockType(cursor.pos, cursor.pos, nodes.paragraph);
  const range = tr.selection.$from.blockRange();
  if (!range || !range.parent.canReplaceWith(range.startIndex, range.endIndex, list)) return null;
  return tr.wrap(range, [
    { type: list },
    { type: nodes.list_item, attrs: { checked: task ? checked : null, spread: false,
      ...(ordered ? { listType: "ordered", label: "1." } : {}) } },
  ]);
}

function blockCommand(tr: Transaction, action: EditorShortcutAction) {
  const { nodes } = tr.doc.type.schema;
  const { $from, $to, from, to } = tr.selection;
  if (action === "toggleTask" || action === "bulletList" || action === "orderedList") return listCommand(tr, action);
  if (action === "toggleTaskChecked") {
    const depth = ancestor($from, "list_item");
    if (!depth || $from.node(depth).attrs.checked == null) return null;
    const pos = $from.before(depth);
    const checked = !$from.node(depth).attrs.checked;
    if (checked) tr.setMeta("celebrateTask", pos);
    return tr.setNodeAttribute(pos, "checked", checked);
  }
  if (action === "blockquote") {
    const depth = ancestor($from, "blockquote");
    if (depth) return unwrap(tr, depth);
    const range = $from.blockRange($to);
    const wrap = range && findWrapping(range, nodes.blockquote);
    return range && wrap ? tr.wrap(range, wrap) : null;
  }
  if (action === "paragraph") {
    const depth = ancestor($from, "list_item") || ancestor($from, "blockquote");
    if (depth) return unwrap(tr, depth);
    return tr.setBlockType(from, to, nodes.paragraph);
  }
  if (action === "codeBlock") return tr.setBlockType(from, to, $from.parent.type === nodes.code_block ? nodes.paragraph : nodes.code_block);
  const level = Number(action.at(-1));
  return tr.setBlockType(from, to, nodes.heading, { level });
}

const marks = { bold: "strong", italic: "emphasis", inlineCode: "inlineCode", strikethrough: "strike_through" };

export function editorCommand(state: EditorState, action: EditorShortcutAction): Transaction | null {
  if (action in marks) {
    const type = state.schema.marks[marks[action as keyof typeof marks]];
    let result: Transaction | null = null;
    toggleMark(type)(state, tr => { result = tr; });
    return result;
  }
  return blockCommand(state.tr, action);
}

export function taskInputRule(enabled: () => boolean) {
  return new InputRule(/^(?:\[([ xX]?)\]|【([ \u3000xX]?)】) $/, (state, match, start, end) => {
    const { $from, empty } = state.selection;
    if (!enabled() || !empty || $from.parent.type.name !== "paragraph" || start !== $from.start()) return null;
    const depth = ancestor($from, "list_item");
    if (depth && $from.node(depth).attrs.checked != null) return null;
    return listCommand(state.tr.delete(start, end), "toggleTask", /x/i.test(match[1] ?? match[2] ?? ""));
  });
}

export function pasteLink(state: EditorState, href: string) {
  const { selection, schema, doc } = state;
  if (!href || !(selection instanceof TextSelection) || selection.empty) return null;
  const { from, to } = selection;
  let code = false;
  doc.nodesBetween(from, to, node => {
    if (node.type.spec.code || node.marks.some(mark => mark.type.spec.code)) code = true;
    return !code;
  });
  return code ? null : state.tr.addMark(from, to, schema.marks.link.create({ href }));
}

export function moveBlock(state: EditorState, direction: -1 | 1) {
  const { $from, to } = state.selection;
  const depth = ancestor($from, "list_item") || 1;
  const parent = $from.node(depth - 1);
  const index = $from.index(depth - 1) + direction;
  const current = $from.depth ? $from.node(depth) : $from.nodeAfter;
  const pos = $from.depth ? $from.before(depth) : $from.pos;
  if (!current || index < 0 || index >= parent.childCount || to > pos + current.nodeSize) return null;
  const sibling = parent.child(index);
  const up = direction === -1;
  const start = pos - (up ? sibling.nodeSize : 0);
  const tr = closeHistory(state.tr).replaceWith(start, start + current.nodeSize + sibling.nodeSize,
    up ? [current, sibling] : [sibling, current]);
  return tr.setSelection(state.selection.map(tr.doc, StepMap.offset(direction * sibling.nodeSize)));
}

export function slashCommand(state: EditorState, trigger: SlashTrigger, id: SlashCommand["id"], table?: Node, now = new Date()) {
  const { from, to } = trigger;
  const { nodes } = state.schema;
  const tr = closeHistory(state.tr.delete(from, to));
  if (id === "image") return tr;
  if (id === "date" || id === "time") {
    const pad = (n: number) => String(n).padStart(2, "0");
    const date = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
    return tr.insertText(id === "date" ? date : `${pad(now.getHours())}:${pad(now.getMinutes())}`);
  }
  if (id === "hr" || id === "table") {
    const block = id === "hr" ? nodes.hr.create() : table;
    if (!block) return null;
    const { $from } = tr.selection;
    const empty = $from.depth === 1 && !$from.parent.content.size;
    const pos = empty ? $from.before(1) : $from.after(1);
    tr.replaceWith(pos, $from.after(1), id === "hr" ? [block, nodes.paragraph.create()] : block);
    return tr.setSelection(TextSelection.near(tr.doc.resolve(pos + (id === "hr" ? block.nodeSize : 1))));
  }
  return blockCommand(tr, id);
}

/** Isolate both sides of the replacement from adjacent typing in ProseMirror history. */
export function replaceBody(state: EditorState, next: Node) {
  next.check();
  return closeHistory(state.tr.replaceWith(0, state.doc.content.size, next.content)).setTime(0);
}
