import type { EditorShortcutAction } from "./editorShortcuts";

export type EditResult = { value: string; start: number; end: number };

function lineStart(text: string, pos: number) {
  return pos ? text.lastIndexOf("\n", pos - 1) + 1 : 0;
}

function lineEnd(text: string, pos: number) {
  const end = text.indexOf("\n", pos);
  return end === -1 ? text.length : end;
}

function lines(text: string, start: number, end: number) {
  const from = lineStart(text, start);
  const to = lineEnd(text, end > start && text[end - 1] === "\n" ? end - 1 : end);
  return { from, to, body: text.slice(from, to) };
}

function wrap(text: string, start: number, end: number, left: string, right = left): EditResult {
  const selected = text.slice(start, end);
  if (start >= left.length && text.startsWith(left, start - left.length) && text.startsWith(right, end)) {
    return {
      value: text.slice(0, start - left.length) + selected + text.slice(end + right.length),
      start: start - left.length, end: end - left.length,
    };
  }
  return {
    value: text.slice(0, start) + left + selected + right + text.slice(end),
    start: start + left.length, end: end + left.length,
  };
}

const marks = { bold: "**", italic: "*", inlineCode: "`", strikethrough: "~~" };
const list = /^([-*+]|\d+[.)])\s+(?:\[([ xX])\](?:\s+|$))?/;
const prefix = /^(?:#{1,6}\s+|>\s?|(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\](?:\s+|$))?)/;

export function sourceCommand(text: string, start: number, end: number, action: EditorShortcutAction): EditResult | null {
  if (action in marks) return wrap(text, start, end, marks[action as keyof typeof marks]);
  const { from, to, body } = lines(text, start, end);
  if (action === "codeBlock") {
    const result = wrap(text, from, to, "```\n", "\n```");
    const shift = result.start - from;
    return { value: result.value, start: start + shift, end: end + shift };
  }

  let offset = from, nextStart = start, nextEnd = end;
  const replacement = body.split("\n").map((line, index) => {
    const indent = line.match(/^\s*/)![0];
    const content = line.slice(indent.length);
    const marker = content.match(list);
    let old = content.match(prefix)?.[0] ?? "";
    let next = "";
    if (action === "toggleTaskChecked") {
      if (marker?.[2]) next = old.replace(/\[[ xX]\]/, marker[2] === " " ? "[x]" : "[ ]");
      else next = old;
    } else if (action === "toggleTask") {
      next = marker?.[2] ? "" : "- [ ] ";
    } else if (action === "blockquote") {
      old = content.match(/^>\s?/)?.[0] ?? "";
      next = old ? "" : "> ";
    } else if (action === "bulletList") {
      next = marker && !marker[2] && !/^\d/.test(marker[1]) ? "" : "- ";
    } else if (action === "orderedList") {
      next = marker && !marker[2] && /^\d/.test(marker[1]) ? "" : `${index + 1}. `;
    } else if (action.startsWith("heading")) {
      const heading = "#".repeat(Number(action.at(-1))) + " ";
      next = old === heading ? "" : heading;
    }
    const pos = offset + indent.length;
    const shift = (point: number) => point < pos ? 0 : next.length - Math.min(old.length, point - pos);
    if (next !== old) {
      nextStart += shift(start);
      nextEnd += shift(end);
    }
    offset += line.length + 1;
    return indent + next + content.slice(old.length);
  }).join("\n");
  if (replacement === body) return null;
  return { value: text.slice(0, from) + replacement + text.slice(to), start: nextStart, end: nextEnd };
}

export function moveSelectedLines(text: string, start: number, end: number, direction: -1 | 1): EditResult | null {
  const { from, to, body } = lines(text, start, end);
  let value: string, shift: number;
  if (direction < 0) {
    if (!from) return null;
    const prev = lineStart(text, from - 1);
    value = text.slice(0, prev) + body + "\n" + text.slice(prev, from - 1) + text.slice(to);
    shift = prev - from;
  } else {
    if (to === text.length) return null;
    const next = lineEnd(text, to + 1);
    value = text.slice(0, from) + text.slice(to + 1, next) + "\n" + body + text.slice(next);
    shift = next - to;
  }
  return { value, start: start + shift, end: Math.min(value.length, end + shift) };
}

export function singleUrl(clipboard: string) {
  const url = clipboard.trim();
  return /^https?:\/\/[^\s/][^\s]*$/i.test(url) && URL.canParse(url) ? url : "";
}

export function wrapPasteUrl(text: string, start: number, end: number, clipboard: string): EditResult | null {
  if (start === end) return null;
  const url = singleUrl(clipboard);
  if (!url) return null;
  const href = url.replaceAll("(", "%28").replaceAll(")", "%29");
  return wrap(text, start, end, "[", "](" + href + ")");
}

export function listEnter(text: string, cursor: number): EditResult | null {
  const from = lineStart(text, cursor);
  const line = text.slice(from, lineEnd(text, cursor));
  const indent = line.match(/^\s*/)![0];
  const match = line.slice(indent.length).match(list);
  if (!match) return null;
  const size = indent.length + match[0].length;
  if (cursor < from + size) return null;
  if (size === line.length) {
    return { value: text.slice(0, from) + text.slice(from + size), start: from, end: from };
  }
  const marker = match[1].replace(/^\d+/, n => String(Number(n) + 1));
  const insertion = "\n" + indent + marker + (match[2] ? " [ ] " : " ");
  const pos = cursor + insertion.length;
  return { value: text.slice(0, cursor) + insertion + text.slice(cursor), start: pos, end: pos };
}

export function sourceTaskInput(text: string, cursor: number): EditResult | null {
  const prev = text[cursor - 1];
  if (prev !== "]" && prev !== "】") return null;
  const from = lineStart(text, cursor);
  const match = text.slice(from, cursor).match(/^(\s*)([-*+]\s+)?(?:\[([ xX]?)\]|【([ \u3000xX]?)】)$/);
  if (!match) return null;
  const inner = match[3] ?? match[4] ?? "";
  const marker = match[1] + (match[2] || "- ") + (/x/i.test(inner) ? "[x] " : "[ ] ");
  const pos = from + marker.length;
  return { value: text.slice(0, from) + marker + text.slice(cursor), start: pos, end: pos };
}
