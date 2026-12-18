import type { UserQuestion } from '../adapters/types.js';
import { isValidTimezone, zonedParts } from '../cron.js';

export interface QuietHours {
  enabled: boolean;
  /** 24-hour "HH:MM", e.g. "23:00". */
  start: string;
  /** 24-hour "HH:MM", e.g. "08:00". */
  end: string;
  /** IANA timezone name, e.g. "Asia/Shanghai". */
  timeZone: string;
}

export function defaultQuietHours(): QuietHours {
  return {
    enabled: false,
    start: '23:00',
    end: '08:00',
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
  };
}

export function parseHHMM(value: string): number | null {
  const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(value.trim());
  if (!m) return null;
  return Number(m[1]) * 60 + Number(m[2]);
}

export function isValidQuietHours(q: QuietHours): boolean {
  return typeof q.enabled === 'boolean'
    && parseHHMM(q.start) !== null
    && parseHHMM(q.end) !== null
    && isValidTimezone(q.timeZone);
}

/** True when `at` falls inside the configured quiet-hours window (supports overnight wrap like 23:00–08:00). */
export function isQuietNow(quiet: QuietHours, at: Date): boolean {
  if (!quiet.enabled) return false;
  const startMin = parseHHMM(quiet.start);
  const endMin = parseHHMM(quiet.end);
  if (startMin === null || endMin === null || startMin === endMin) return false;
  const tz = isValidTimezone(quiet.timeZone) ? quiet.timeZone : undefined;
  const parts = zonedParts(at, tz);
  const cur = parts.hours * 60 + parts.minutes;
  if (startMin < endMin) return cur >= startMin && cur < endMin;
  return cur >= startMin || cur < endMin;
}

// --- Feishu WebSocket payload parsers ---

export interface ParsedCardAction {
  operatorOpenId: string;
  messageId: string;
  chatId: string;
  value: Record<string, string>;
  formValue: Record<string, unknown>;
  option: string;
}

const obj = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {});

/** Parses a `card.action.trigger` v2.0 (or legacy) callback payload into a flat shape. */
export function parseCardAction(payload: Record<string, unknown>): ParsedCardAction | null {
  const event = Object.keys(obj(payload.event)).length ? obj(payload.event) : payload;
  const operator = obj(event.operator);
  const operatorOpenId = String(operator.open_id ?? payload.open_id ?? '').trim();
  const ctx = obj(event.context);
  const messageId = String(ctx.open_message_id ?? event.open_message_id ?? payload.open_message_id ?? '').trim();
  const chatId = String(ctx.open_chat_id ?? event.open_chat_id ?? payload.open_chat_id ?? '').trim();
  const action = obj(event.action);
  const rawVal = obj(action.value);
  const value: Record<string, string> = {};
  for (const [k, v] of Object.entries(rawVal)) {
    if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
      value[k] = String(v);
    }
  }
  const formValue = obj(action.form_value);
  const option = typeof action.option === 'string' ? action.option : '';
  if (!operatorOpenId || !Object.keys(value).length) return null;
  return { operatorOpenId, messageId, chatId, value, formValue, option };
}

export interface ParsedDmMessage {
  messageId: string;
  chatId: string;
  chatType: 'p2p' | 'group';
  threadId: string | null;
  senderOpenId: string;
  parentId: string | null;
  rootId: string | null;
  messageType: string;
  text: string;
}

/** Parses an `im.message.receive_v1` event for private chats and group topic messages. */
export function parseDmMessage(payload: Record<string, unknown>): ParsedDmMessage | null {
  const header = obj(payload.header);
  const eventType = String(header.event_type ?? '');
  if (eventType && eventType !== 'im.message.receive_v1') return null;

  const event = obj(payload.event);
  const sender = obj(event.sender);
  const senderType = String(sender.sender_type ?? '');
  if (senderType && senderType !== 'user') return null;
  const senderOpenId = String(obj(sender.sender_id).open_id ?? '').trim();

  const message = obj(event.message);
  const rawChatType = String(message.chat_type ?? '');
  // Fail closed: an unknown or missing chat type must never be treated as a private chat.
  if (rawChatType !== 'p2p' && rawChatType !== 'group') return null;
  const chatType = rawChatType;
  const messageId = String(message.message_id ?? '').trim();
  const chatId = String(message.chat_id ?? '').trim();
  if (!messageId || !chatId || !senderOpenId) return null;

  const messageType = String(message.message_type ?? '');
  let text = '';
  const rawContent = typeof message.content === 'string' ? message.content : '';
  if (messageType === 'text') {
    try {
      const inner = JSON.parse(rawContent) as { text?: unknown };
      text = typeof inner.text === 'string' ? inner.text : rawContent;
    } catch {
      text = rawContent;
    }
  } else if (messageType === 'post') {
    try {
      const inner = JSON.parse(rawContent) as Record<string, unknown>;
      text = extractPostText(inner);
    } catch {
      text = '';
    }
  }

  const parentId = typeof message.parent_id === 'string' && message.parent_id.trim() ? message.parent_id.trim() : null;
  const rootId = typeof message.root_id === 'string' && message.root_id.trim() ? message.root_id.trim() : null;
  const threadId = typeof message.thread_id === 'string' && message.thread_id.trim() ? message.thread_id.trim() : null;
  return { messageId, chatId, chatType, threadId, senderOpenId, parentId, rootId, messageType, text: text.trim() };
}

export interface ParsedSlashCommand {
  command: 'new' | 'main';
  rest: string;
}

/** `/new [text]` opens a fresh thread; `/main [text]` explicitly uses the durable main conversation. */
export function parseSlashCommand(text: string): ParsedSlashCommand | null {
  const match = /^\/(new|main)(?:\s+([\s\S]*))?$/.exec(text.trim());
  if (!match) return null;
  return { command: match[1] as 'new' | 'main', rest: (match[2] ?? '').trim() };
}

function extractPostText(post: Record<string, unknown>): string {
  const body = (Array.isArray(post.content) ? post : obj(Object.values(post)[0]));
  const lines: string[] = [];
  if (typeof body.title === 'string' && body.title.trim()) lines.push(body.title.trim());
  const rows = Array.isArray(body.content) ? body.content : [];
  for (const row of rows) {
    if (!Array.isArray(row)) continue;
    const chunks: string[] = [];
    for (const node of row) {
      const n = obj(node);
      if (typeof n.text === 'string') chunks.push(n.text);
    }
    const line = chunks.join('').trim();
    if (line) lines.push(line);
  }
  return lines.join('\n').trim();
}

/**
 * Matches a plain text reply under a single-question card: accepts 1-based option index ("1"),
 * exact option label/value, or free text / note when the question permits it.
 */
export function matchTextReplyToQuestion(
  text: string,
  questions: UserQuestion[],
): { answers: Record<string, string[]>; summary: string } | null {
  const trimmed = text.trim();
  if (!trimmed || questions.length !== 1) return null;
  const q = questions[0];

  if (q.options.length > 0) {
    if (/^\d+$/.test(trimmed)) {
      const idx = Number(trimmed) - 1;
      if (idx >= 0 && idx < q.options.length) {
        const picked = q.options[idx];
        return { answers: { [q.id]: [picked.value] }, summary: picked.label };
      }
    }
    const lower = trimmed.toLowerCase();
    const matched = q.options.find((o) => o.label.trim().toLowerCase() === lower || o.value.trim().toLowerCase() === lower);
    if (matched) {
      return { answers: { [q.id]: [matched.value] }, summary: matched.label };
    }
  }

  if (q.freeText || q.options.length === 0) {
    return { answers: { [q.id]: [trimmed] }, summary: trimmed };
  }
  if (q.note) {
    return { answers: { [q.id]: [], [q.note.id]: [trimmed] }, summary: trimmed };
  }
  return null;
}
