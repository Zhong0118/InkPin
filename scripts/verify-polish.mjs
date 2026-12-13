// Run after pnpm build, with Playwright installed outside the app:
// node scripts/verify-polish.mjs [absolute path to playwright/index.mjs]
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { resolve, sep } from 'node:path';

const { webkit } = await import(process.argv[2] || 'playwright');
const browser = await webkit.launch();
const page = await browser.newPage({ viewport: { width: 960, height: 660 } });
page.setDefaultTimeout(15000);
const errors = [];
page.on('pageerror', e => errors.push(e.message));
const root = resolve('build');
await page.route('**/*', route => {
  const { pathname } = new URL(route.request().url());
  const file = resolve(root, ['/', '/center', '/quick'].includes(pathname) ? 'index.html' : pathname.slice(1));
  return file.startsWith(root + sep) ? route.fulfill({ path: file }) : route.abort();
});
const fixture = await readFile('tests/browser-fixture.txt', 'utf8');
await page.addInitScript(fixture + `
  const state = window.__test;
  Object.defineProperty(navigator, 'platform', { value: 'MacIntel' });
  if (location.pathname === '/center') {
    for (const id of ['b', 'c']) state.notes[id] = { ...state.notes.a, id, title: id };
    state.notes.c.placement = 'desktop';
    state.notes.c.window = { ...state.notes.c.window, collapsed: true };
    state.visible = true;
  }
  const invoke = window.__TAURI_INTERNALS__.invoke;
  window.__TAURI_INTERNALS__.invoke = async (cmd, args) => {
    if (cmd === 'plugin:menu|new') {
      if (!state.nativeAction) throw new Error('test compact fallback');
      state.menu = args.options.items;
      return [42, args.options.id];
    }
    if (cmd === 'plugin:menu|popup') {
      const item = state.menu.flatMap(i => i.items ?? [i]).find(i => i.text === state.nativeAction);
      item.handler.onmessage(item.id);
      return;
    }
    if (cmd === 'note_operation' && args.request.op === 'save' && state.hold) {
      await new Promise(resolve => state.release = resolve);
      state.hold = false;
    }
    if (cmd === 'plugin:window|get_all_windows') return ['main', 'note-c'];
    if (cmd === 'shown_desktop_notes') return state.visible ? ['c'] : [];
    if (cmd === 'plugin:event|emit_to' && args.event === 'window-visibility-request') {
      state.visible = args.payload.visible;
      state.emit('window-visibility-complete', { requestId: args.payload.requestId, success: true });
    }
    return invoke(cmd, args);
  };
`);
const row = id => page.locator('aside [data-sort-id="' + id + '"] .note-row');
const title = page.getByLabel('便签标题', { exact: true });
const menu = page.getByRole('menu');
const button = name => page.getByRole('button', { name, exact: true });
try {
  await page.goto('http://localhost/center');
  await row('a').click();
  await page.evaluate(() => window.__test.hold = true);
  await title.fill('草稿 A');
  await row('b').click();
  await page.waitForFunction(() => window.__test.release);
  await row('c').click();
  await page.evaluate(() => window.__test.release());
  await page.waitForFunction(() => !document.querySelector('.work [inert].work-body, .work[inert]'));
  assert.equal(await title.inputValue(), 'c', 'last click wins during a save');
  assert.equal(await page.evaluate(() => window.__test.notes.a.title), '草稿 A');
  await row('c').hover();
  await page.waitForFunction(() => getComputedStyle(document.querySelector('.note-row:hover time')).opacity === '0', null, { timeout: 2500 });
  await page.evaluate(() => window.__test.failWrites = true);
  await title.fill('不能丢失');
  await row('a').click();
  await page.locator('.banner').waitFor();
  assert.equal(await title.inputValue(), '不能丢失');
  await page.evaluate(() => window.__test.failWrites = false);
  await button('重试').click();
  await page.locator('.banner').waitFor({ state: 'hidden' });
  await page.evaluate(() => window.__test.failWrites = true);
  await button('更多操作').click();
  await menu.getByText('归档', { exact: true }).click();
  await page.waitForFunction(() => window.__test.calls.some(c => c.args.request?.op === 'archive') && !document.querySelector('.work-body[inert]'));
  assert.equal(await page.evaluate(() => window.__test.visible), true, 'failed archive restores the visible note');
  await page.evaluate(() => window.__test.failWrites = false);
  await button('更多操作').click();
  await menu.getByText('归档', { exact: true }).click();
  await button('撤销').click();
  await row('c').waitFor();

  await page.setViewportSize({ width: 320, height: 320 });
  await page.goto('http://localhost/?noteId=a');
  await page.locator('.ProseMirror').waitFor();
  assert.equal(await page.locator('.ProseMirror li[data-item-type=task]').count(), 2);
  await page.locator('.ProseMirror h1').click();
  await page.keyboard.type('abc');
  await page.waitForFunction(() => window.__test.notes.a.content.includes('abc'));
  assert.ok((await page.evaluate(() => window.__test.notes.a.content)).includes('- [ ] 阅读源码\n- [x] 整理思路'));
  await title.fill('安静保存');
  await page.waitForFunction(() => window.__test.notes.a.title === '安静保存');
  assert.equal(await page.locator('.status-toast').count(), 0);
  await button('便签菜单').click();
  await menu.waitFor();
  assert.ok(await menu.evaluate(el => el.scrollHeight <= el.clientHeight));
  await menu.getByText('窗口', { exact: true }).click();
  await menu.getByText('收纳到右侧').waitFor();
  await page.keyboard.press('Escape');
  await menu.getByText('窗口', { exact: true }).waitFor();
  await page.keyboard.press('Escape');
  await menu.waitFor({ state: 'hidden' });

  await page.evaluate(() => window.__test.hold = true);
  await title.fill('收起前输入');
  await button('收起便签').click();
  await page.waitForFunction(() => window.__test.release);
  await page.getByText('正在保存…').waitFor();
  assert.equal(await page.locator('.editor-frame').evaluate(el => getComputedStyle(el).opacity), '1');
  await page.evaluate(() => window.__test.release());
  await page.locator('.capsule').waitFor();
  await page.locator('.capsule .mini-button').first().press('Enter');
  await page.waitForFunction(() => window.__test.notes.a.alwaysOnTop);
  assert.equal(await page.locator('.capsule').count(), 1);
  await page.locator('.capsule').press('Space');
  await page.waitForFunction(() => !document.querySelector('main.transitioning, main.collapsed'));
  assert.equal(await title.inputValue(), '收起前输入');
  // A second click while the write is pending should keep the editor open.
  await page.evaluate(() => { window.__test.hold = true; delete window.__test.release; });
  await title.fill('继续编辑');
  await title.evaluate(el => el.setSelectionRange(1, 3));
  await button('收起便签').click();
  await page.waitForFunction(() => window.__test.release);
  await page.locator('.collapse-button').click();
  await page.evaluate(() => window.__test.release());
  await page.waitForFunction(() => !document.querySelector('main.transitioning'));
  assert.equal(await title.isVisible(), true);
  assert.equal(await title.inputValue(), '继续编辑');
  await button('收起便签').click();
  await page.locator('.capsule').click();
  await page.waitForFunction(() => !document.querySelector('main.transitioning, main.collapsed'));
  assert.deepEqual(await title.evaluate(el => [el === document.activeElement, el.selectionStart, el.selectionEnd]), [true, 1, 3]);
  await page.emulateMedia({ colorScheme: 'dark', reducedMotion: 'reduce' });
  await page.setViewportSize({ width: 260, height: 180 });
  assert.ok(await page.locator('.task-tools').evaluate(el => el.clientHeight <= 36 && el.scrollWidth <= el.clientWidth), 'task controls fit in one row at minimum width');
  await page.setViewportSize({ width: 320, height: 320 });
  await page.evaluate(() => window.__test.nativeAction = 'Markdown 源码');
  await button('便签菜单').click();
  const source = page.locator('textarea.source-editor');
  await source.waitFor();
  assert.match(await source.inputValue(), /- \[x\] 整理思路/);
  await page.evaluate(() => window.__test.nativeAction = '不透明度…');
  await button('便签菜单').click();
  await page.getByRole('slider').press('ArrowLeft');
  await page.waitForFunction(() => window.__test.notes.a.opacity === 0.98);
  await page.keyboard.press('Escape');
  await page.keyboard.press('Escape');
  await menu.waitFor({ state: 'hidden' });
  await source.focus();
  await source.evaluate(el => el.setSelectionRange(3, 6, 'backward'));
  await button('收起便签').click();
  await page.locator('.capsule').click();
  await page.waitForFunction(() => !document.querySelector('main.transitioning, main.collapsed'));
  assert.deepEqual(await source.evaluate(el => [el === document.activeElement, el.selectionStart, el.selectionEnd, el.selectionDirection]), [true, 3, 6, 'backward']);

  await page.setViewportSize({ width: 560, height: 174 });
  await page.goto('http://localhost/quick');
  const input = page.getByLabel('快速速记输入');
  await input.fill('未完成的速记');
  await input.evaluate(el => el.setSelectionRange(1, 4));
  const handle = await page.locator('.mark').boundingBox();
  const drags = () => page.evaluate(() => window.__test.calls.filter(c => c.cmd === 'plugin:window|start_dragging').length);
  // A drag must start on press, even over the nested SVG or on a quick retry.
  for (const [x, clickCount, dx] of [[14, 1, -60], [2, 1, 60], [14, 2, 60], [2, 3, -60]]) {
    const before = await drags();
    await page.mouse.move(handle.x + x, handle.y + 14);
    await page.mouse.down({ clickCount });
    assert.equal(await drags(), before + 1, `drag from x=${x}, press ${clickCount}`);
    await page.mouse.move(handle.x + x + dx, handle.y + 14);
    await page.mouse.up({ clickCount });
    assert.equal(await drags(), before + 1);
  }
  assert.deepEqual(await input.evaluate(el => [el.value, el === document.activeElement, el.selectionStart, el.selectionEnd]), ['未完成的速记', true, 1, 4]);
  await page.locator('.mark').click({ button: 'right' });
  await input.click();
  await button('切换便签纸色').click();
  assert.equal(await drags(), 4, 'only left presses on the handle should start dragging');
  assert.deepEqual(errors, []);
  console.log('PASS: selection, draft safety, undo, task round-trip, quiet saves, compact menus, capsule keyboard and quick capture dragging');
} finally {
  await browser.close();
}
