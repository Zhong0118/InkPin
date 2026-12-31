import { fromMarkdown } from 'mdast-util-from-markdown';
import type { Nodes } from 'mdast';

/**
 * Lightweight inline token parser for the Quick Capture HUD:
 * - `#tag` tokens (outside hex colors and markdown headings) -> tags[]
 * - `@10m`, `@2h`, `@30分`, `@1小时`, `@18:30`, `@今晚`, `@明天`, `@明天9:00` -> reminderAt
 * - Leading `[] ` shorthand -> `- [ ] ` checklist item
 */
export type QuickCaptureParsed = {
  content: string;
  tags: string[];
  tagOverflow: boolean;
  reminderAt: number | null;
  reminderLabel: string;
};

const dayPattern = /明天|后天|今晚|(?:周|星期)[一二三四五六日天]|tomorrow|tonight|Sunday|Monday|Tuesday|Wednesday|Thursday|Friday|Saturday/i;
const weekdays = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
const dated = new RegExp(`^(${dayPattern.source})(.*)$`, 'i');
// Take the entire clock-like word, even when malformed. Never silently turn
// "tomorrow 25:30" into a default 09:00 reminder.
const tokens = new RegExp(String.raw`^\[\](?= )|(^|[^\S\r\n])(#\S+|@(?:${dayPattern.source})[ \t]{1,3}(?:[+-]?\d|上午|下午|晚上|中午|早上)\S*(?:[ \t]{1,3}(?:am|pm)(?=\s|$))?|@\S+)`, 'gim');

function calendarTime(token: string, now: number) {
  const match = dated.exec(token);
  const day = match?.[1].toLowerCase();
  const clock = match ? match[2].trim().toLowerCase() : token;
  const tonight = day === '今晚' || day === 'tonight';
  let h = tonight ? 20 : 9, m = 0;
  if (clock) {
    const time = /^(上午|下午|晚上|中午|早上)?(\d{1,2})(?:[:：](\d{2})|点(半|\d{1,2}分?)?)?(?:[ \t]{0,3}(am|pm))?$/.exec(clock);
    if (!time || (!day && time[3] === undefined)) return null;
    const [, period, hours, minutes, point, meridiem] = time;
    h = Number(hours);
    m = point === '半' ? 30 : parseInt(minutes ?? point ?? '0', 10);
    if (h > 23 || m > 59 || (meridiem && (period || clock.includes('点')))) return null;
    if (period || meridiem) {
      if (!h || h > 12) return null;
      h = h % 12 + (['下午', '中午', '晚上', 'pm'].includes(period ?? meridiem) ? 12 : 0);
    } else if (tonight && h > 0 && h < 12) h += 12;
  }

  const today = new Date(now);
  let days = 0;
  if (day === '明天' || day === 'tomorrow') days = 1;
  else if (day === '后天') days = 2;
  else {
    const weekly = day && !tonight;
    if (weekly) {
      const weekday = weekdays.includes(day) ? weekdays.indexOf(day) : '日一二三四五六'.indexOf(day.slice(-1).replace('天', '日'));
      days = (weekday - today.getDay() + 7) % 7;
    }
    if (!days && h * 60 + m <= today.getHours() * 60 + today.getMinutes()) days = weekly ? 7 : 1;
  }
  // Calendar arithmetic (not 24h offsets), with a round trip to reject DST gaps.
  const date = new Date(today.getFullYear(), today.getMonth(), today.getDate() + days, h, m);
  const expected = new Date(Date.UTC(today.getFullYear(), today.getMonth(), today.getDate() + days));
  if (date.getHours() !== h || date.getMinutes() !== m || date.getDate() !== expected.getUTCDate() || date.getTime() <= now) return null;
  const label = days === 0 ? (tonight ? '今晚' : '今天') : days === 1 ? '明天' : days === 2 ? '后天' : `${date.getMonth() + 1}月${date.getDate()}日`;
  return { at: date.getTime(), label: `${label} ${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}` };
}

export function parseQuickCapture(raw: string, now = Date.now(), literalTags: readonly string[] = [], literalReminder = false): QuickCaptureParsed {
  const tags: string[] = [];
  let reminderAt: number | null = null;
  let reminderLabel = '';

  let tagOverflow = false;
  const protectedRanges: [number, number][] = [];
  function collectCode(node: Nodes) {
    if (node.type === 'code' || node.type === 'inlineCode' || node.type === 'html') {
      if (node.position) protectedRanges.push([node.position.start.offset!, node.position.end.offset!]);
    } else if ('children' in node) {
      node.children.forEach(collectCode);
    }
  }
  if (/[#@]|^\[\] /m.test(raw)) collectCode(fromMarkdown(raw));
  let range = 0;
  const content = raw.replace(tokens,
    (full, lead: string | undefined, mark: string | undefined, offset: number) => {
      const start = offset + (lead?.length ?? 0);
      while (range < protectedRanges.length && protectedRanges[range][1] <= start) range++;
      if (range < protectedRanges.length && protectedRanges[range][0] < offset + full.length) return full;
      if (!mark) return '- [ ]';
      const prefix = mark[0], token = mark.slice(1);
      // Consume at most the single space that separates metadata from prose.
      const separator = lead === ' ' ? '' : lead ?? '';
      if (prefix === '#') {
        if (token.length > 20 || token.includes('#') || /^[0-9a-f]{3}([0-9a-f]{3})?$/i.test(token)) return full;
        const key = token.toLowerCase();
        if (literalTags.includes(key)) return full;
        if (!tags.some(t => t.toLowerCase() === key)) {
          if (tags.length === 8) { tagOverflow = true; return full; }
          tags.push(token);
        }
        return separator;
      }
      if (literalReminder || reminderAt !== null) return full;
      const relMin = token.match(/^(\d+)(?:m|min|分|分钟)$/i);
      if (relMin) {
        const mins = Number(relMin[1]);
        if (mins > 0 && mins <= 10080) {
          reminderAt = now + mins * 60_000;
          reminderLabel = `${mins} 分钟后`;
          return separator;
        }
      }
      const relHour = token.match(/^(\d+)(?:h|hr|小时|时)$/i);
      if (relHour) {
        const hrs = Number(relHour[1]);
        if (hrs > 0 && hrs <= 720) {
          reminderAt = now + hrs * 3_600_000;
          reminderLabel = `${hrs} 小时后`;
          return separator;
        }
      }
      if (dated.exec(token)?.[2] === '' && /^[ \t]{4,}(?:[+-]?\d|上午|下午|晚上|中午|早上)/.test(raw.slice(offset + full.length))) return full;
      const calendar = calendarTime(token, now);
      if (calendar) {
        reminderAt = calendar.at;
        reminderLabel = calendar.label;
        return separator;
      }
      return full;
    });

  return { content, tags, tagOverflow, reminderAt, reminderLabel };
}
