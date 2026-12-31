import type { EditorState } from "@milkdown/kit/prose/state";

export const slashCommands = [
  { id: "toggleTask", label: "待办事项", keywords: "todo td task daiban" },
  { id: "heading1", label: "一级标题", keywords: "h1 heading1 biaoti" },
  { id: "heading2", label: "二级标题", keywords: "h2 heading2 biaoti" },
  { id: "heading3", label: "三级标题", keywords: "h3 heading3 biaoti" },
  { id: "bulletList", label: "无序列表", keywords: "ul bullet list wuxu" },
  { id: "orderedList", label: "有序列表", keywords: "ol ordered num list youxu" },
  { id: "blockquote", label: "引用", keywords: "quote blockquote yinyong" },
  { id: "codeBlock", label: "代码块", keywords: "code codeblock daima" },
  { id: "table", label: "表格", keywords: "table tb biaoge" },
  { id: "hr", label: "分割线", keywords: "hr divider line fengexian" },
  { id: "date", label: "今天日期", keywords: "date today riqi" },
  { id: "time", label: "当前时间", keywords: "time now shijian" },
  { id: "image", label: "插入图片", keywords: "image img tupian" },
] as const;

export type SlashCommand = typeof slashCommands[number];
export type SlashTrigger = { from: number; to: number; query: string };

export function filterSlashCommands(query: string, native: boolean) {
  const search = query.toLowerCase();
  return slashCommands.filter(item => (native || item.id !== "image") &&
    (item.label.includes(search) || item.keywords.includes(search)));
}

export function slashTrigger(state: EditorState, readonly: boolean): SlashTrigger | null {
  const { empty, $from } = state.selection;
  if (readonly || !empty || !$from.parent.isTextblock || $from.parent.type.spec.code || !$from.parentOffset) return null;
  if ((state.storedMarks ?? $from.marks()).some(mark => mark.type.spec.code)) return null;
  // Only the separator, slash and at most 24 query characters can matter.
  const offset = $from.parentOffset;
  const prefix = $from.parent.textBetween(Math.max(0, offset - 26), offset, "", "\ufffc");
  const match = /(?:^|\s)\/([^\s/]{0,24})$/.exec(prefix);
  if (!match) return null;
  // Milkdown's inlineCode is non-inclusive, so marks() omits it at the right edge.
  if (!$from.textOffset && $from.parent.maybeChild($from.index() - 1)?.marks.some(mark => mark.type.spec.code)) return null;
  const to = $from.pos;
  return { from: to - match[1].length - 1, to, query: match[1] };
}
