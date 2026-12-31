import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import { createRequire } from 'node:module';

const exports = {};
runInNewContext(
  ts.transpileModule(readFileSync('src/lib/quickCapture.ts', 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText,
  { exports, require: createRequire(import.meta.url) },
);
const { parseQuickCapture } = exports;

test('keeps fenced code, indentation, blank lines and Markdown hard breaks byte for byte', () => {
  const raw = '\n```python\r\n    if ready:  #TODO\r\n        run(" @30m")\r\n```\r\nline  \r\nnext\t  \n';
  const result = parseQuickCapture(raw);
  assert.equal(result.content, raw);
  assert.equal(result.tags.length, 0);
  assert.equal(result.reminderAt, null);
});

test('protects nested fences, inline and indented code while accepting adjacent metadata', () => {
  const code = '> ~~~\n> [] #inside @2h\n> ~~~\n\n    #script @1h\n\nUse ``a ` #literal @30m b``';
  const result = parseQuickCapture(`${code} #real`);
  assert.equal(result.content, code);
  assert.deepEqual([...result.tags], ['real']);
  assert.equal(result.reminderAt, null);
});

test('keeps overflow and overlong tags whole', () => {
  const long = '#' + 'a'.repeat(21);
  const result = parseQuickCapture(`text #a #b #c #d #e #f #g #h #ninth ${long}  `);
  assert.equal(result.tags.length, 8);
  assert.equal(result.content, `text #ninth ${long}  `);
  assert.equal(result.tagOverflow, true);
});

test('declined metadata stays literal through submission, including repeated tags', () => {
  const raw = 'draft  #Keep #real @30m #keep  ';
  const result = parseQuickCapture(raw, Date.now(), ['keep'], true);
  assert.equal(result.content, 'draft  #Keep @30m #keep  ');
  assert.deepEqual([...result.tags], ['real']);
  assert.equal(result.reminderAt, null);
});

test('tonight after 20:00 names the actual next day across a year boundary', () => {
  const result = parseQuickCapture('call @今晚', new Date(2026, 11, 31, 21).getTime());
  assert.equal(result.reminderAt, new Date(2027, 0, 1, 20).getTime());
  assert.equal(result.reminderLabel, '明天 20:00');
});

test('extracts inline #tags and @relative reminders while keeping text clean', () => {
  const now = new Date(2026, 4, 10, 14, 0, 0).getTime();
  const res = parseQuickCapture('买牛奶 #生活 #待办 @30m', now);
  assert.equal(res.content, '买牛奶');
  assert.deepEqual(JSON.parse(JSON.stringify(res.tags)), ['生活', '待办']);
  assert.equal(res.reminderAt, now + 30 * 60_000);
  assert.equal(res.reminderLabel, '30 分钟后');
});

test('supports [] checklist shorthand, @clock times, and preserves hex colors and markdown headings', () => {
  const now = new Date(2026, 4, 10, 14, 0, 0).getTime();
  const res = parseQuickCapture('[] 配色使用 #2563eb @18:30 #设计', now);
  assert.equal(res.content, '- [ ] 配色使用 #2563eb');
  assert.deepEqual(JSON.parse(JSON.stringify(res.tags)), ['设计']);
  assert.equal(res.reminderAt, new Date(2026, 4, 10, 18, 30, 0).getTime());
  assert.equal(res.reminderLabel, '今天 18:30');

  const heading = parseQuickCapture('# 项目周报\n整理进度 @明天10:00', now);
  assert.equal(heading.content, '# 项目周报\n整理进度');
  assert.deepEqual(JSON.parse(JSON.stringify(heading.tags)), []);
  assert.equal(heading.reminderAt, new Date(2026, 4, 11, 10, 0, 0).getTime());
  assert.equal(heading.reminderLabel, '明天 10:00');
});

test('local calendar reminders use the longest complete clock and roll across months and years', () => {
  const now = new Date(2026, 11, 31, 17, 30).getTime();
  for (const [token, day, hour, minute = 0] of [
    ['明天9点', 1, 9], ['明天9:00', 1, 9], ['明天  9点半', 1, 9, 30],
    ['后天下午3点', 2, 15], ['后天 晚上8点15分', 2, 20, 15], ['周五18:00', 1, 18],
    ['今晚8点', 0, 20], ['tomorrow 9am', 1, 9], ['FRIDAY 6pm', 1, 18],
    ['tonight 8pm', 0, 20], ['tomorrow 12:30 am', 1, 0, 30], ['tomorrow 12pm', 1, 12],
    ['Thursday 5pm', 7, 17], ['星期四18:00', 0, 18], ['周日 9:15', 3, 9, 15],
    ['2h', 0, 19, 30], ['18:00', 0, 18],
  ]) {
    const result = parseQuickCapture(`call @${token} #work  \r\n`, now);
    assert.equal(result.reminderAt, new Date(2026, 11, 31 + day, hour, minute).getTime(), token);
    assert.equal(result.content, 'call  \r\n', token);
    assert.deepEqual([...result.tags], ['work']);
  }
});

test('invalid or partially valid time tokens remain literal', () => {
  for (const token of ['明天25点', '明天 -1点', '明天 25:00', 'tomorrow 13pm', 'tomorrow 0am', '今晚8点60分',
    'Friday 6pmx', 'tomorrow    9am', '周八18:00', '后天下午14点', '明天9点半钟', '明天 9:0', '30mXYZ', '24:00']) {
    const raw = `提醒 @${token}  `;
    const parsed = parseQuickCapture(raw);
    assert.equal(parsed.reminderAt, null, token);
    assert.equal(parsed.content, raw);
  }
});

test('natural times leave code, email, declined tokens, subsequent reminders and whitespace intact', () => {
  const raw = 'x@Friday 6pm  `@明天9点`\r\n\r\n    @tomorrow 9am\r\n\r\n正文  @tomorrow 9am\t@今晚8点  ';
  assert.equal(parseQuickCapture(raw, Date.now(), [], true).content, raw);
  assert.equal(parseQuickCapture(raw).content, raw.replace('正文  @tomorrow 9am', '正文 '));
});

test('spring-forward gap is rejected and the next calendar morning remains at 9', () => {
  const old = process.env.TZ;
  try {
    process.env.TZ = 'America/New_York';
    const now = new Date(2026, 2, 7, 12).getTime();
    const gap = parseQuickCapture('test @tomorrow 2:30am', now);
    assert.equal(gap.reminderAt, null);
    assert.equal(gap.content, 'test @tomorrow 2:30am');
    assert.equal(parseQuickCapture('@明天9点', now).reminderAt, new Date(2026, 2, 8, 9).getTime());
  } finally {
    if (old === undefined) delete process.env.TZ;
    else process.env.TZ = old;
  }
});
