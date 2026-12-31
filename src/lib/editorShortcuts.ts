export const defaultEditorShortcuts = {
  toggleTask: "CmdOrCtrl+D",
  toggleTaskChecked: "CmdOrCtrl+Shift+Enter",
  bold: "CmdOrCtrl+B",
  italic: "CmdOrCtrl+I",
  inlineCode: "CmdOrCtrl+E",
  strikethrough: "CmdOrCtrl+Shift+X",
  heading1: "CmdOrCtrl+Alt+1",
  heading2: "CmdOrCtrl+Alt+2",
  heading3: "CmdOrCtrl+Alt+3",
  paragraph: "CmdOrCtrl+Alt+0",
  bulletList: "CmdOrCtrl+Alt+8",
  orderedList: "CmdOrCtrl+Alt+7",
  blockquote: "CmdOrCtrl+Shift+B",
  codeBlock: "CmdOrCtrl+Alt+C",
};

export type EditorShortcutAction = keyof typeof defaultEditorShortcuts;
export type EditorShortcutConfig = Record<EditorShortcutAction, string>;
export const editorActions = Object.keys(defaultEditorShortcuts) as EditorShortcutAction[];
export const editorActionLabels: EditorShortcutConfig = {
  toggleTask: "插入或移除待办项", toggleTaskChecked: "勾选或取消当前待办",
  bold: "加粗", italic: "斜体", inlineCode: "行内代码", strikethrough: "删除线",
  heading1: "一级标题", heading2: "二级标题", heading3: "三级标题", paragraph: "正文",
  bulletList: "无序列表", orderedList: "有序列表", blockquote: "引用", codeBlock: "代码块",
};

const reserved = new Set([
  ..."KNFWST/,123456789CVXAZYQHM=-0".split("").map(key => "CmdOrCtrl+" + key),
  "CmdOrCtrl+Shift+F", "CmdOrCtrl+Shift+G", "CmdOrCtrl+Shift+Z", "CmdOrCtrl+Shift+=",
  "Alt+ArrowUp", "Alt+ArrowDown",
]);

function binding(mod: boolean, alt: boolean, shift: boolean, key: string) {
  return key && (mod || alt)
    ? (mod ? "CmdOrCtrl+" : "") + (alt ? "Alt+" : "") + (shift ? "Shift+" : "") + key
    : "";
}

export function editorShortcutFromEvent(event: KeyboardEvent) {
  if (event.isComposing || event.keyCode === 229 || !(event.ctrlKey || event.metaKey || event.altKey)) return "";
  const key = shortcutKeyFromEvent(event);
  if (["Control", "Meta", "Shift", "Alt"].includes(key)) return "";
  return binding(event.ctrlKey || event.metaKey, event.altKey, event.shiftKey, key === "+" ? "=" : key);
}

export function normalizeEditorShortcut(value: string) {
  let mod = false, alt = false, shift = false, key = "";
  for (const part of value.split("+")) {
    const token = part.trim();
    if (/^(ctrl|control|cmd|command|super|cmdorctrl|cmdorcontrol|commandorctrl|commandorcontrol)$/i.test(token)) mod = true;
    else if (/^(alt|option)$/i.test(token)) alt = true;
    else if (/^shift$/i.test(token)) shift = true;
    else if (!key && /^(?:Key[A-Z]|Digit\d|.|F\d{1,2}|Enter|Space|Arrow(?:Up|Down|Left|Right)|Home|End|PageUp|PageDown|Insert)$/i.test(token))
      key = formatShortcutKey(token);
    else return "";
  }
  return binding(mod, alt, shift, key);
}

export function editorShortcutConflict(
  action: EditorShortcutAction, value: string, config: EditorShortcutConfig, globals: Record<string, string>,
) {
  if (!value) return "";
  const key = normalizeEditorShortcut(value);
  if (!key) return "请使用 Ctrl、Cmd 或 Alt 搭配一个按键";
  if (reserved.has(key)) return "此组合键已由应用或系统保留，请换一个";
  if (Object.values(globals).some(s => normalizeEditorShortcut(s) === key)) return "此组合键与全局快捷键冲突，请换一个";
  const other = editorActions.find(a => a !== action && config[a] && normalizeEditorShortcut(config[a]) === key);
  return other ? `此组合键已用于「${editorActionLabels[other]}」，请先清除原绑定` : "";
}

export function normalizeEditorShortcuts(saved?: Partial<EditorShortcutConfig>, globals: Record<string, string> = {}) {
  const config = { ...defaultEditorShortcuts };
  const used = new Set([...reserved, ...Object.values(globals).map(normalizeEditorShortcut)]);
  // Preserve explicit bindings before filling missing actions from older settings.
  for (const action of editorActions) {
    const raw = saved?.[action];
    const key = typeof raw === "string" ? normalizeEditorShortcut(raw) : "";
    config[action] = raw === "" ? "" : key || defaultEditorShortcuts[action];
  }
  for (const action of editorActions) {
    if (!config[action] || config[action] === defaultEditorShortcuts[action]) continue;
    if (used.has(config[action])) config[action] = defaultEditorShortcuts[action];
    else used.add(config[action]);
  }
  for (const action of editorActions) {
    if (config[action] === defaultEditorShortcuts[action] && used.has(config[action])) config[action] = "";
  }
  return config;
}

// A settings broadcast also clones unchanged bindings. Rebuild only on a real edit.
export function createEditorShortcutLookup() {
  let previous: EditorShortcutConfig | undefined;
  const bindings = new Map<string, EditorShortcutAction>();
  return {
    update(config: EditorShortcutConfig) {
      if (previous && editorActions.every(action => previous![action] === config[action])) return;
      previous = { ...config };
      bindings.clear();
      for (const action of editorActions) if (config[action]) bindings.set(config[action], action);
    },
    match(event: KeyboardEvent) {
      const shortcut = editorShortcutFromEvent(event);
      return shortcut ? bindings.get(shortcut) : undefined;
    },
  };
}

export function shortcutKeyFromEvent(event: Pick<KeyboardEvent, "key" | "code">) {
  // Native global shortcuts use physical keys, even when Option produces a dead key.
  if (/^(Key[A-Z]|Digit[0-9])$/.test(event.code)) return formatShortcutKey(event.code);
  if (["Dead", "Process", "Unidentified"].includes(event.key)) return "";
  return formatShortcutKey(event.key);
}

export function formatShortcutKey(key: string) {
  const aliases: Record<string, string> = {
    " ": "Space",
    ARROWUP: "ArrowUp",
    ARROWDOWN: "ArrowDown",
    ARROWLEFT: "ArrowLeft",
    ARROWRIGHT: "ArrowRight",
    ESC: "Escape",
    ENTER: "Enter", SPACE: "Space", HOME: "Home", END: "End",
    PAGEUP: "PageUp", PAGEDOWN: "PageDown", INSERT: "Insert",
  };
  const upper = key.toUpperCase();
  if (/^KEY[A-Z]$/.test(upper)) return upper.slice(3);
  if (/^DIGIT[0-9]$/.test(upper)) return upper.slice(5);
  return aliases[upper] ?? (key.length === 1 || /^F\d{1,2}$/.test(upper) ? upper : key);
}
