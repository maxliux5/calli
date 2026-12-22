import type { PermissionOption, UserInputRequest, UserQuestion } from '../adapters/types.js';

/**
 * Feishu / Lark Card JSON 2.0 builder and Calli notification card renderers.
 * Follows Persona's visual semantics:
 *   - orange: owner action needed (approval, question, plan)
 *   - red: failure / error
 *   - green: completion / digest
 *   - blue: info / notice / scheduled / brief
 *   - grey: resolved / ended (updated in place after action on any surface)
 */

export type CardColor = 'orange' | 'red' | 'green' | 'blue' | 'grey' | 'neutral';
export type ButtonStyle = 'primary' | 'default' | 'danger' | 'text';

const MAX_CARD_BYTES = 24_000;
const MAX_CARD_COMPONENTS = 200;
const MAX_FORM_QUESTIONS = 6;
const MAX_FORM_OPTIONS = 20;
const MAX_PLAN_RUNES = 5_000;
const AGENT_DONE_CLIP = 1_000;
const AGENT_DONE_LEAD = 300;
const TABLE_CELL_CLIP = 120;
const TABLE_OPTION_COLORS = new Set(['red', 'orange', 'yellow', 'green', 'blue', 'purple', 'grey']);

const MD_ENTITIES: Record<string, string> = {
  '\\': '&#92;', '*': '&#42;', _: '&#95;', '`': '&#96;', '[': '&#91;', ']': '&#93;',
  '~': '&#126;', '<': '&#60;', '>': '&#62;', '#': '&#35;', '|': '&#124;',
};
const MD_SAFE_ENTITIES: Record<string, string> = { ...MD_ENTITIES, '(': '&#40;', ')': '&#41;' };

export type CardElement = Record<string, unknown>;
export type CardButton = Record<string, unknown>;

export interface BuiltCard {
  raw: Record<string, unknown>;
  json: string;
  fallback: string;
}

/** Short callback payloads only; the durable action and all prompt text live in SQLite. */
export interface CardDecisionControls {
  id: string;
  options?: Array<{ choice: string; label: string; primary?: boolean }>;
  confirmLabel?: string;
  cancelLabel?: string;
}

/** Adds owner-action buttons to a decision card. CLI rendering strips them again. */
export function appendDecisionControls(card: CardBuilder, decision?: CardDecisionControls): void {
  if (!decision?.id) return;
  const options = decision.options?.length
    ? decision.options
    : [{ choice: 'ok', label: decision.confirmLabel ?? '确定', primary: true }];
  const main = options.slice(0, 3).map((option) => callbackButton(
    option.label,
    option.primary ? 'primary' : 'default',
    { a: 'cd', id: decision.id, choice: option.choice },
  ));
  const extra = options.slice(3);
  if (extra.length) {
    const menu = overflow(
      { a: 'cd', id: decision.id },
      extra.map((option) => ({
        label: option.label,
        value: { a: 'cd', id: decision.id, choice: option.choice },
      })),
    );
    if (menu) main.push(menu);
  }
  main.push(callbackButton(decision.cancelLabel ?? '暂不执行', 'default', {
    a: 'cd', id: decision.id, choice: 'cancel',
  }));
  card.buttons(...main);
}

export function stripEmoji(text: string): string {
  return text
    .replace(/\p{Extended_Pictographic}/gu, '')
    .replace(/[︎️‍⃣]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;

/** Masks conventional email addresses before they reach Feishu's content audit (230028). */
export function maskEmails(text: string): string {
  if (!text.includes('@')) return text;
  return text.replace(EMAIL_RE, '[email]');
}

function plainText(content: string): { tag: 'plain_text'; content: string } {
  return { tag: 'plain_text', content: maskEmails(stripEmoji(content)) };
}

export function oneLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

export function clipRunes(text: string, max: number): string {
  const chars = [...text];
  if (chars.length <= max) return text;
  if (max <= 1) return chars.slice(0, max).join('');
  return chars.slice(0, max - 1).join('') + '…';
}

export function escapeMarkdown(text: string): string {
  return text.replace(/[\\*_`[\]~<>#|]/g, (ch) => MD_ENTITIES[ch] ?? ch);
}

/** Flattens untrusted single-line text and escapes table/link delimiters. */
export function escapeMarkdownSafe(text: string): string {
  const clean = [...text].map((ch) => {
    const code = ch.codePointAt(0) ?? 0;
    if (ch === '\r' || ch === '\n' || ch === '\t') return ' ';
    if (code < 0x20 || code === 0x7f) return '';
    return ch;
  }).join('');
  return oneLine(clean).replace(/[\\*_`[\]()~<>#|]/g, (ch) => MD_SAFE_ENTITIES[ch] ?? ch);
}

function linkAddress(raw: string): string {
  const encoded = (value: string, brackets: boolean) => value
    .replace(/\(/g, '%28').replace(/\)/g, '%29')
    .replace(brackets ? /\[/g : /$^/, '%5B')
    .replace(brackets ? /\]/g : /$^/, '%5D');
  const scheme = raw.indexOf('://');
  if (scheme < 0) return encoded(raw, true);
  let hostEnd = raw.length;
  const boundary = /[/?#]/.exec(raw.slice(scheme + 3));
  if (boundary && boundary.index !== undefined) hostEnd = scheme + 3 + boundary.index;
  return encoded(raw.slice(0, hostEnd), false) + encoded(raw.slice(hostEnd), true);
}

const ALERT_RE = /^( {0,3}>[ \t]*)\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\](?:[ \t]+(.*))?$/i;
const ALERT_LABELS: Record<string, string> = {
  NOTE: 'Note', TIP: 'Tip', IMPORTANT: 'Important', WARNING: 'Warning', CAUTION: 'Caution',
};

function rewriteAlerts(md: string): string {
  const lines = md.split('\n');
  let fence = '';
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (fence) {
      if (trimmed.startsWith(fence) && /^(`{3,}|~{3,})$/.test(trimmed)) fence = '';
      continue;
    }
    if (/^(```|~~~)/.test(trimmed)) {
      fence = trimmed.slice(0, 3);
      continue;
    }
    const match = ALERT_RE.exec(lines[i]);
    if (!match) continue;
    const label = `${match[1]}**${ALERT_LABELS[match[2].toUpperCase()]}:**`;
    lines[i] = match[3]?.trim() ? `${label} ${match[3].trim()}` : label;
  }
  return lines.join('\n');
}

function transformProse(text: string): string {
  let out = '';
  for (let i = 0; i < text.length;) {
    const lt = text.indexOf('<', i);
    if (lt < 0) {
      out += text.slice(i);
      break;
    }
    out += text.slice(i, lt);
    const rest = text.slice(lt);
    const autolink = /^<((?:https?:\/\/|mailto:)[^\s<>]+)>/i.exec(rest);
    const backslashes = (out.match(/\\+$/)?.[0].length ?? 0);
    if (!autolink || backslashes % 2 === 1) {
      out += '&#60;';
      i = lt + 1;
      continue;
    }
    const url = autolink[1];
    const address = linkAddress(url);
    if (out.endsWith('](')) out += address;
    else out += `[${url.replace(/[[\]_*]/g, (ch) => MD_ENTITIES[ch] ?? ch)}](${address})`;
    i = lt + autolink[0].length;
  }
  return out;
}

function transformOutsideInlineCode(text: string): string {
  return text.split(/(`[^`\n]+`)/g).map((part, index) => index % 2 === 1 ? part : transformProse(part)).join('');
}

const LIST_ITEM_RE = /^([ \t]*)(?:[-*+]|\d{1,9}[.)])[ \t]+\S/;

/** Maps CommonMark's marker-width indentation to the four spaces per level Feishu expects. */
function listIndent(md: string): string {
  const lines = md.split('\n');
  const levels: number[] = [];
  let fence = '';
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();
    if (fence) {
      if (trimmed.startsWith(fence) && /^(`{3,}|~{3,})$/.test(trimmed)) fence = '';
      continue;
    }
    const opener = /^(?:`{3,}|~{3,})/.exec(trimmed)?.[0];
    if (opener) { fence = opener.slice(0, 3); continue; }
    const match = LIST_ITEM_RE.exec(line);
    if (!match) {
      if (trimmed && !line.startsWith(' ') && !line.startsWith('\t')) levels.length = 0;
      continue;
    }
    let width = 0;
    for (const ch of match[1]) width += ch === '\t' ? 4 : 1;
    if (!levels.length && width >= 4) continue;
    while (levels.length && width < levels[levels.length - 1]) levels.pop();
    if (!levels.length || width > levels[levels.length - 1]) levels.push(width);
    lines[i] = '    '.repeat(levels.length - 1) + line.slice(match[1].length);
  }
  return lines.join('\n');
}

/**
 * Rewrites GitHub alerts and CommonMark autolinks, escapes raw "<" outside code, and masks emails.
 * Fenced blocks and inline code stay otherwise untouched.
 */
export function cardMarkdown(md: string): string {
  const normalized = listIndent(rewriteAlerts(maskEmails(md.replace(/\r\n/g, '\n'))));
  return normalized.split(/(```[\s\S]*?(?:```|$)|~~~[\s\S]*?(?:~~~|$))/g).map((part, index) => {
    if (index % 2 === 1) return part;
    return transformOutsideInlineCode(part);
  }).join('');
}

/** Feishu Card 2.0 local time; the date is included when it is not today in the reader's zone. */
export function localTime(ms: number, nowMs = Date.now()): string {
  if (!Number.isFinite(ms) || ms <= 0) return '';
  const date = new Date(ms);
  const now = new Date(nowMs);
  const clock = `<local_datetime millisecond='${Math.round(ms)}' format_type='time'></local_datetime>`;
  const sameDay = date.getFullYear() === now.getFullYear()
    && date.getMonth() === now.getMonth()
    && date.getDate() === now.getDate();
  if (sameDay) return clock;
  return `<local_datetime millisecond='${Math.round(ms)}' format_type='date_short'></local_datetime> ${clock}`;
}

function whenLabel(ms: number | undefined, nowMs: number): string {
  if (!ms) return '—';
  const date = new Date(ms);
  const now = new Date(nowMs);
  const hh = String(date.getHours()).padStart(2, '0');
  const mm = String(date.getMinutes()).padStart(2, '0');
  const sameDay = date.getFullYear() === now.getFullYear()
    && date.getMonth() === now.getMonth()
    && date.getDate() === now.getDate();
  if (sameDay) return `${hh}:${mm}`;
  return `${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')} ${hh}:${mm}`;
}


/** Masks tokens, API keys, passwords, authorization headers and PEM private keys before leaving the host. */
export function redactSensitive(text: string): string {
  let out = text;
  out = out.replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, '[REDACTED_PRIVATE_KEY]');
  out = out.replace(/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, '$1[REDACTED]');
  out = out.replace(/\b(sk-[A-Za-z0-9_-]{12,}|ghp_[A-Za-z0-9]{20,}|gho_[A-Za-z0-9]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|cli_[A-Za-z0-9]{12,})\b/g, '[REDACTED]');
  out = out.replace(
    /((?:password|passwd|pwd|secret|api[_-]?key|(?:access[_-]?|refresh[_-]?|auth[_-]?)?token|private[_-]?key|cookie)\s*[:=]\s*["']?)([^\s"',;}\n]{4,})/gi,
    '$1[REDACTED]',
  );
  return maskEmails(out);
}

const SENSITIVE_FIELD_RE = /(?:password|passwd|passcode|otp|2fa|secret|api[_ -]?key|token|private[_ -]?key|密码|口令|验证码|密钥|私钥|支付密码|授权码)/i;

export function hasSensitiveQuestion(questions: UserQuestion[]): boolean {
  return questions.some((q) => {
    const probe = `${q.header ?? ''} ${q.question}`;
    return SENSITIVE_FIELD_RE.test(probe) && (q.freeText || q.options.length === 0 || Boolean(q.note));
  });
}

function isSafeHttpUrl(raw: string): boolean {
  try {
    const u = new URL(raw);
    return (u.protocol === 'http:' || u.protocol === 'https:') && Boolean(u.host) && !u.username && !u.password;
  } catch {
    return false;
  }
}

/** Opens Calli in Feishu desktop's half-width sidebar while keeping mobile links direct. */
export function sidebarUrl(webUrl: string): string {
  return `https://applink.feishu.cn/client/web_url/open?mode=sidebar-semi&url=${encodeURIComponent(webUrl)}`;
}

function validHttpBaseUrl(raw: string): string {
  if (!raw || /[\s\x00-\x1f\x7f\\]/.test(raw)) return '';
  let url: URL;
  try { url = new URL(raw); } catch { return ''; }
  if ((url.protocol !== 'http:' && url.protocol !== 'https:') || !url.host
    || url.username || url.password || url.search || url.hash) return '';
  return raw.replace(/\/+$/, '');
}

function blockedIpv4Host(host: string): boolean {
  return host === '0.0.0.0' || host.startsWith('127.');
}

/** URL normalizes alternate IPv4 and IPv6 spellings before these checks. */
function blockedBindHostname(rawHostname: string): boolean {
  let host = rawHostname.toLowerCase();
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1);
  host = host.replace(/\.+$/, '');
  if (blockedIpv4Host(host) || host === '::' || host === '::1') return true;
  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  if (!host.startsWith('::ffff:')) return false;
  const mapped = host.slice('::ffff:'.length);
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(mapped)) return blockedIpv4Host(mapped);
  const parts = mapped.split(':');
  if (parts.length !== 2 || !parts.every(part => /^[0-9a-f]{1,4}$/.test(part))) return false;
  const high = Number.parseInt(parts[0], 16);
  const low = Number.parseInt(parts[1], 16);
  return (high === 0 && low === 0) || high >> 8 === 127;
}

/**
 * Address used in card links. An explicit setting or public URL wins; a directly reachable
 * non-loopback bind address works without configuration. Invalid explicit values stay invalid
 * instead of silently falling back, and loopback/wildcard binds produce no dead links.
 */
export function resolveEffectiveBaseUrl(
  configured: string | null | undefined,
  env: NodeJS.ProcessEnv = process.env,
): string {
  if (typeof configured === 'string' && configured) return validHttpBaseUrl(configured);
  const publicUrl = env.CALLI_PUBLIC_URL;
  if (publicUrl) return validHttpBaseUrl(publicUrl);

  const host = env.CALLI_HOST;
  if (!host || /[\s\x00-\x1f\x7f/?#@\\]/.test(host)) return '';
  const rawPort = env.CALLI_PORT;
  if (rawPort && !/^\d+$/.test(rawPort)) return '';
  const port = rawPort || '8787';
  const portNumber = Number(port);
  if (!Number.isInteger(portNumber) || portNumber < 1 || portNumber > 65535) return '';

  const urlHost = host.startsWith('[') ? host : host.includes(':') ? `[${host}]` : host;
  let parsed: URL;
  try { parsed = new URL(`http://${urlHost}:${port}`); } catch { return ''; }
  if (blockedBindHostname(parsed.hostname)) return '';
  return validHttpBaseUrl(`http://${urlHost}:${port}`);
}

export function threadWebUrl(baseUrl: string, threadId: string | null, hostId?: string | null): string {
  const clean = baseUrl.trim().replace(/\/+$/, '');
  if (!clean || !isSafeHttpUrl(clean)) return '';
  if (!threadId) return clean;
  const machine = hostId && hostId !== 'local' ? `?machine=${encodeURIComponent(hostId)}` : '';
  return `${clean}/#/thread/${encodeURIComponent(threadId)}${machine}`;
}

export function deskWebUrl(baseUrl: string): string {
  const clean = baseUrl.trim().replace(/\/+$/, '');
  if (!clean || !isSafeHttpUrl(clean)) return '';
  return `${clean}/#/desk`;
}

export function callbackButton(
  label: string,
  style: ButtonStyle,
  value: Record<string, unknown>,
  confirm?: { title: string; text: string },
): CardButton {
  const btn: CardButton = {
    tag: 'button',
    text: plainText(clipRunes(label, 30)),
    type: style,
    behaviors: [{ type: 'callback', value }],
  };
  if (confirm) {
    btn.confirm = { title: plainText(confirm.title), text: plainText(confirm.text) };
  }
  return btn;
}

export function submitButton(
  label: string,
  style: ButtonStyle,
  name: string,
  value: Record<string, unknown>,
): CardButton {
  return {
    ...callbackButton(label, style, value),
    form_action_type: 'submit',
    name,
  };
}

export function pageButton(label: string, url: string, style: ButtonStyle = 'default'): CardButton | null {
  if (!url || /\s/.test(url) || url.length > 2048 || !isSafeHttpUrl(url)) return null;
  return {
    tag: 'button',
    text: plainText(clipRunes(label, 24)),
    type: style,
    behaviors: [{
      type: 'open_url',
      default_url: url,
      pc_url: sidebarUrl(url),
      android_url: url,
      ios_url: url,
    }],
  };
}

/** Callback-only overflow menu. URLs must never be placed in an overflow's options. */
export function overflow(
  base: Record<string, unknown>,
  items: Array<{ label: string; value: Record<string, unknown> }>,
  confirm?: { title: string; text: string },
): CardButton | null {
  const options = items
    .filter((item) => item.label.trim())
    .map((item) => ({
      text: plainText(clipRunes(item.label, 20)),
      value: new URLSearchParams(Object.entries(item.value).map(([k, v]) => [k, String(v)])).toString(),
    }));
  if (!options.length) return null;
  const menu: CardButton = {
    tag: 'overflow',
    width: 'default',
    options,
    behaviors: [{ type: 'callback', value: { ...base, _menu: '1' } }],
  };
  if (confirm) {
    menu.confirm = { title: plainText(confirm.title), text: plainText(confirm.text) };
  }
  return menu;
}

function isOpenUrlButton(button: CardButton | null | undefined): boolean {
  if (!button || button.tag !== 'button' || !Array.isArray(button.behaviors) || button.behaviors.length !== 1) return false;
  return (button.behaviors[0] as Record<string, unknown>).type === 'open_url';
}

function openUrlOf(button: CardButton): string {
  const behavior = Array.isArray(button.behaviors) ? button.behaviors[0] as Record<string, unknown> : undefined;
  return typeof behavior?.default_url === 'string' ? behavior.default_url : '';
}

function buttonRow(buttons: Array<CardButton | null | undefined>): CardElement | null {
  const clean = buttons.filter((b): b is CardButton => Boolean(b));
  if (!clean.length) return null;
  return {
    tag: 'column_set',
    flex_mode: 'flow',
    horizontal_spacing: '8px',
    columns: clean.map((b) => ({ tag: 'column', width: 'auto', elements: [b] })),
  };
}

function plainTagText(text: unknown): string {
  const clean = String(text ?? '').replace(/[\r\n\t]/g, ' ').replace(/[\u0000-\u001f\u007f]/g, '');
  return clipRunes(oneLine(clean), TABLE_CELL_CLIP);
}

export function tableOptionColor(color: string): string {
  const normalized = color.trim().toLowerCase();
  if (TABLE_OPTION_COLORS.has(normalized)) return normalized;
  if (normalized === 'gray' || normalized === 'neutral') return 'grey';
  if (normalized === 'wathet') return 'blue';
  return 'grey';
}

export type TableColumn = {
  name: string;
  displayName: string;
  dataType?: 'lark_md' | 'options';
  align?: 'left' | 'center' | 'right';
};

export type TableCell =
  | { kind: 'option'; text: string; color: string }
  | { kind: 'link'; text: string; url: string };

export function tableOptionCell(text: string, color: string): TableCell {
  return { kind: 'option', text: clipRunes(oneLine(maskEmails(text)), TABLE_CELL_CLIP), color: tableOptionColor(color) };
}

export function tableLinkCell(title: string, url: string): TableCell {
  const safe = url && !/\s/.test(url) && url.length <= 2048 && isSafeHttpUrl(url);
  return { kind: 'link', text: clipRunes(oneLine(maskEmails(title)), TABLE_CELL_CLIP), url: safe ? url : '' };
}

function renderTableCell(column: TableColumn, value: unknown): unknown {
  const optionsColumn = column.dataType === 'options';
  if (value && typeof value === 'object' && (value as TableCell).kind) {
    const cell = value as TableCell;
    if (cell.kind === 'option') {
      return [{ text: plainTagText(cell.text) || '—', color: tableOptionColor(cell.color) }];
    }
    const label = escapeMarkdownSafe(cell.text);
    if (cell.url) return `[${label || cell.url}](${linkAddress(cell.url)})`;
    return label;
  }
  if (optionsColumn) {
    return [{ text: plainTagText(value) || '—', color: 'grey' }];
  }
  if (value === null || value === undefined) return '';
  return escapeMarkdownSafe(maskEmails(clipRunes(oneLine(String(value)), TABLE_CELL_CLIP)));
}

/** Native Card 2.0 table. It is only legal as a top-level body element. */
export function tableBlock(columns: TableColumn[], rows: Array<Record<string, unknown>>, pageSize = 5): CardElement | null {
  const validColumns = columns.filter((column) => column.name.trim());
  if (!validColumns.length || !rows.length) return null;
  const size = Math.max(1, Math.min(10, Math.round(pageSize)));
  return {
    tag: 'table',
    page_size: size,
    row_height: 'low',
    header_style: {
      text_align: 'left', text_size: 'normal', background_style: 'grey', bold: true, lines: 1,
    },
    columns: validColumns.map((column) => ({
      name: column.name,
      display_name: clipRunes(oneLine(column.displayName), 40) || ' ',
      data_type: column.dataType === 'options' ? 'options' : 'lark_md',
      width: 'auto',
      ...(column.align === 'center' || column.align === 'right' ? { horizontal_align: column.align } : {}),
    })),
    rows: rows.map((row) => Object.fromEntries(validColumns.map((column) => [
      column.name,
      renderTableCell(column, row[column.name]),
    ]))),
  };
}

/** Compact weighted metrics row; unlike table it may live inside a collapsible panel. */
export function metricColumnsRow(cells: string[], weights: number[] = [], header = false): CardElement | null {
  if (!cells.length) return null;
  return {
    tag: 'column_set',
    flex_mode: 'none',
    background_style: header ? 'grey' : 'default',
    horizontal_spacing: '8px',
    columns: cells.map((raw, index) => {
      const escaped = escapeMarkdownSafe(maskEmails(clipRunes(oneLine(raw), TABLE_CELL_CLIP))) || '—';
      return {
        tag: 'column',
        width: 'weighted',
        weight: weights[index] > 0 ? weights[index] : 1,
        vertical_align: 'center',
        elements: [{ tag: 'markdown', content: header ? `**${escaped}**` : escaped }],
      };
    }),
  };
}

function elementRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function elementsOf(container: Record<string, unknown>, key = 'elements'): unknown[] {
  return Array.isArray(container[key]) ? container[key]! as unknown[] : [];
}

/** Recursively counts Card 2.0 components, including table cells and panel chrome. */
export function countComponents(input: unknown): number {
  let elements: unknown[];
  if (Array.isArray(input)) elements = input;
  else {
    let root = input;
    if (typeof input === 'string') {
      try { root = JSON.parse(input); } catch { return 0; }
    }
    const record = elementRecord(root);
    if (!record) return 0;
    const body = elementRecord(record.body);
    elements = body ? elementsOf(body) : Array.isArray(record.elements) ? elementsOf(record) : [record];
  }
  let count = 0;
  for (const raw of elements) {
    const el = elementRecord(raw);
    if (!el) continue;
    count++;
    switch (el.tag) {
      case 'table': {
        const rows = Array.isArray(el.rows) ? el.rows.length : 0;
        const cols = Array.isArray(el.columns) ? el.columns.length : 0;
        count += (rows + 1) * cols;
        break;
      }
      case 'column_set':
        for (const rawColumn of elementsOf(el, 'columns')) {
          const column = elementRecord(rawColumn);
          if (!column) continue;
          count++;
          count += countComponents(elementsOf(column));
        }
        break;
      case 'collapsible_panel': {
        const header = elementRecord(el.header);
        if (header?.title) count++;
        if (header?.icon) count++;
        count += countComponents(elementsOf(el));
        break;
      }
      case 'form':
      case 'interactive_container':
        count += countComponents(elementsOf(el));
        break;
      default:
        break;
    }
  }
  return count;
}

/** Returns every container-nesting or empty-container violation; an empty array means valid. */
export function validateCardNesting(input: unknown): string[] {
  let root = input;
  if (typeof input === 'string') {
    try { root = JSON.parse(input); } catch { return ['invalid card JSON']; }
  }
  const record = elementRecord(root);
  if (!record) return ['invalid card'];
  const body = elementRecord(record.body);
  const errors: string[] = [];
  const walk = (elements: unknown[], parent: string): void => {
    for (const raw of elements) {
      const el = elementRecord(raw);
      if (!el) continue;
      const tag = String(el.tag ?? '');
      if (parent && ['table', 'chart', 'form', 'collapsible_panel'].includes(tag)) {
        errors.push(`${tag} nested inside ${parent}`);
      }
      if (tag === 'column_set') {
        const columns = elementsOf(el, 'columns');
        if (!columns.length) errors.push('column_set has empty columns');
        for (const rawColumn of columns) {
          const column = elementRecord(rawColumn);
          if (!column) continue;
          const inner = elementsOf(column);
          if (!inner.length) errors.push('column_set column has empty elements');
          walk(inner, 'column_set');
        }
      } else if (tag === 'collapsible_panel' || tag === 'form' || tag === 'interactive_container') {
        const inner = elementsOf(el);
        if (!inner.length) errors.push(`${tag} has empty elements`);
        walk(inner, tag);
      }
    }
  };
  walk(body ? elementsOf(body) : Array.isArray(record.elements) ? elementsOf(record) : [record], '');
  return errors;
}


function isSmallPrint(el: CardElement | undefined): boolean {
  if (!el) return false;
  if (el.tag === 'div') {
    const text = elementRecord(el.text);
    return text?.text_size === 'notation';
  }
  return el.tag === 'markdown' && el.text_size === 'notation';
}

function isLinkRow(el: CardElement | undefined): boolean {
  if (!el || el.tag !== 'column_set' || el.flex_mode !== 'flow' || !Array.isArray(el.columns)) return false;
  if (!el.columns.length) return false;
  return el.columns.every((rawColumn) => {
    const column = elementRecord(rawColumn);
    const inner = column ? elementsOf(column) : [];
    return inner.length > 0 && inner.every((rawButton) => isOpenUrlButton(rawButton as CardButton));
  });
}

function rowButtons(el: CardElement): CardButton[] {
  const buttons: CardButton[] = [];
  for (const rawColumn of Array.isArray(el.columns) ? el.columns : []) {
    const column = elementRecord(rawColumn);
    for (const rawButton of column ? elementsOf(column) : []) {
      if (elementRecord(rawButton)) buttons.push(rawButton as CardButton);
    }
  }
  return buttons;
}

function cardByteLength(raw: Record<string, unknown>): number {
  return Buffer.byteLength(JSON.stringify(raw), 'utf8');
}

function cardFits(raw: Record<string, unknown>): boolean {
  return cardByteLength(raw) <= MAX_CARD_BYTES
    && countComponents(raw) <= MAX_CARD_COMPONENTS
    && validateCardNesting(raw).length === 0;
}

function cloneCard(raw: Record<string, unknown>): Record<string, unknown> {
  return JSON.parse(JSON.stringify(raw)) as Record<string, unknown>;
}

function clipMarkdownContent(content: string, cap: number): string {
  if ([...content].length <= cap) return content;
  let clipped = clipRunes(content, cap);
  const fences = (clipped.match(/^\s*(```|~~~)/gm) ?? []).length;
  if (fences % 2 === 1) clipped += '\n```';
  if (clipped.includes("<font color='grey'>") && !clipped.includes('</font>')) clipped += '</font>';
  return clipped;
}

function shrinkElements(elements: unknown[], cap: number): void {
  for (const raw of elements) {
    const el = elementRecord(raw);
    if (!el) continue;
    if (el.tag === 'markdown' && typeof el.content === 'string') {
      el.content = clipMarkdownContent(el.content, cap);
    }
    if (Array.isArray(el.elements)) shrinkElements(el.elements, cap);
    if (el.tag === 'column_set' && Array.isArray(el.columns)) {
      for (const rawColumn of el.columns) {
        const column = elementRecord(rawColumn);
        if (column && Array.isArray(column.elements)) shrinkElements(column.elements, cap);
      }
    }
  }
}

function shrinkCard(raw: Record<string, unknown>, cap: number): Record<string, unknown> {
  const copy = cloneCard(raw);
  const body = elementRecord(copy.body);
  if (body && Array.isArray(body.elements)) shrinkElements(body.elements, cap);
  return copy;
}

function removeTopLevelElements(raw: Record<string, unknown>, predicate: (el: Record<string, unknown>) => boolean): Record<string, unknown> {
  const copy = cloneCard(raw);
  const body = elementRecord(copy.body);
  if (body && Array.isArray(body.elements)) {
    body.elements = (body.elements as unknown[]).filter((el) => {
      const record = elementRecord(el);
      return !record || !predicate(record);
    });
  }
  return copy;
}

function trimComponentCount(raw: Record<string, unknown>): Record<string, unknown> {
  let copy = cloneCard(raw);
  const body = elementRecord(copy.body);
  if (!body || !Array.isArray(body.elements)) return copy;
  let elements = body.elements as unknown[];
  while (countComponents(copy) > MAX_CARD_COMPONENTS) {
    const panelIndex = elements.findIndex((el) => elementRecord(el)?.tag === 'collapsible_panel');
    if (panelIndex >= 0) {
      elements.splice(panelIndex, 1);
      continue;
    }
    const table = elements.map(elementRecord).find((el) => el?.tag === 'table' && Array.isArray(el.rows) && el.rows.length > 1);
    if (table && Array.isArray(table.rows)) {
      table.rows.pop();
      continue;
    }
    break;
  }
  return copy;
}

function compactCard(raw: Record<string, unknown>): Record<string, unknown> {
  const copy = cloneCard(raw);
  const body = elementRecord(copy.body);
  const elements = body && Array.isArray(body.elements) ? body.elements as unknown[] : [];
  const kept: unknown[] = [];
  let markdownKept = 0;
  for (const rawEl of elements) {
    const el = elementRecord(rawEl);
    if (!el) continue;
    if (el.tag === 'markdown' && el.text_size !== 'notation' && markdownKept < 2) {
      if (typeof el.content === 'string') el.content = clipMarkdownContent(el.content, 600);
      kept.push(el);
      markdownKept++;
    } else if (el.tag === 'column_set' && rowButtons(el).some((button) => button.tag === 'button' || button.tag === 'overflow')) {
      kept.push(el);
    } else if (el.tag === 'form' && cardByteLength({ schema: '2.0', body: { elements: [el] } } as Record<string, unknown>) < 8_000) {
      kept.push(el);
    }
  }
  kept.push({
    tag: 'markdown',
    text_size: 'notation',
    content: "<font color='grey'>内容较长，完整内容请到 Calli 查看。</font>",
  });
  if (body) body.elements = kept;
  return copy;
}

function fallbackCard(raw: Record<string, unknown>, openUrl?: string): Record<string, unknown> {
  const header = elementRecord(raw.header);
  const title = header?.title ? plainText(String(elementRecord(header.title)?.content ?? 'Calli')) : plainText('Calli');
  const template = typeof header?.template === 'string' ? header.template : 'blue';
  const button = pageButton('打开会话', openUrl ?? '', 'default');
  return {
    schema: '2.0',
    config: { update_multi: true },
    header: { title, template },
    body: {
      elements: [
        { tag: 'markdown', content: '内容较长，飞书卡片无法完整展示，请在 Calli 中查看。' },
        ...(button ? [buttonRow([button])] : []),
      ],
    },
  };
}

export class CardBuilder {
  private header: Record<string, unknown> | undefined;
  private readonly elements: CardElement[] = [];
  private readonly summary: string;

  constructor(title: string, template: CardColor, summary = title) {
    this.summary = clipRunes(oneLine(maskEmails(summary || title)), 60);
    const cleanTitle = plainText(clipRunes(oneLine(title), 60)).content;
    if (cleanTitle) {
      this.header = { title: plainText(cleanTitle), template };
    }
  }

  subtitle(text: string): this {
    const clean = oneLine(text);
    if (clean && this.header) {
      this.header.subtitle = plainText(clipRunes(clean, 60));
    }
    return this;
  }

  tag(label: string, color: CardColor): this {
    const clean = label.trim();
    if (!clean || !this.header) return this;
    const list = (this.header.text_tag_list as CardElement[] | undefined) ?? [];
    if (list.length >= 3) return this;
    list.push({ tag: 'text_tag', text: plainText(clipRunes(clean, 12)), color });
    this.header.text_tag_list = list;
    return this;
  }

  markdown(md: string): this {
    if (!md.trim()) return this;
    this.elements.push({ tag: 'markdown', content: maskEmails(md) });
    return this;
  }

  note(text: string): this {
    const clean = maskEmails(text.trim());
    if (!clean) return this;
    this.elements.push({
      tag: 'div',
      text: { tag: 'plain_text', content: clean, text_size: 'notation', text_color: 'grey' },
    });
    return this;
  }

  meta(...parts: Array<string | null | undefined>): this {
    const valid = parts.map((p) => maskEmails((p ?? '').trim())).filter(Boolean);
    if (!valid.length) return this;
    this.elements.push({
      tag: 'markdown',
      text_size: 'notation',
      content: `<font color='grey'>${valid.join(' · ')}</font>`,
    });
    return this;
  }

  hr(): this {
    this.elements.push({ tag: 'hr' });
    return this;
  }

  /** Appends an already-built top-level component such as a table or metric row. */
  append(element: CardElement | null): this {
    if (element) this.elements.push(element);
    return this;
  }

  panel(title: string, expanded: boolean, md: string): this {
    if (!md.trim()) return this;
    this.elements.push({
      tag: 'collapsible_panel',
      expanded,
      header: {
        title: { tag: 'markdown', content: maskEmails(title) },
        vertical_align: 'center',
        icon: { tag: 'standard_icon', token: 'down-small-ccm_outlined', size: '16px 16px' },
        icon_position: 'right',
        icon_expanded_angle: -180,
      },
      border: { color: 'grey', corner_radius: '6px' },
      vertical_spacing: '8px',
      padding: '8px 12px 8px 12px',
      elements: [{ tag: 'markdown', content: maskEmails(md) }],
    });
    return this;
  }

  /** Adds callback actions as their own row; navigation buttons always join the link row. */
  buttons(...btns: Array<CardButton | null | undefined>): this {
    const clean = btns.filter((b): b is CardButton => Boolean(b));
    const actions = clean.filter((b) => !isOpenUrlButton(b));
    const links = clean.filter(isOpenUrlButton);
    const row = buttonRow(actions);
    if (row) this.elements.push(row);
    for (const link of links) this.appendToLinks(link);
    return this;
  }

  appendToLinks(button: CardButton | null | undefined): this {
    if (!button) return this;
    if (!isOpenUrlButton(button)) return this.buttons(button);
    const url = openUrlOf(button);
    for (const el of this.elements) {
      if (!isLinkRow(el)) continue;
      if (rowButtons(el).some((existing) => openUrlOf(existing) === url)) return this;
    }
    let existingIndex = -1;
    for (let i = this.elements.length - 1; i >= 0; i--) {
      if (isLinkRow(this.elements[i])) { existingIndex = i; break; }
      if (!isSmallPrint(this.elements[i])) break;
    }
    if (existingIndex >= 0) {
      const existing = this.elements[existingIndex];
      const column = { tag: 'column', width: 'auto', elements: [button] };
      (existing.columns as unknown[]).push(column);
      return this;
    }
    const row = buttonRow([button]);
    if (row) this.elements.push(row);
    return this;
  }

  form(name: string, fields: CardElement[], submit: CardButton): this {
    const submitRow = buttonRow([submit]);
    this.elements.push({
      tag: 'form',
      name,
      elements: [...fields, ...(submitRow ? [submitRow] : [])],
    });
    return this;
  }

  raw(): Record<string, unknown> {
    return {
      schema: '2.0',
      config: {
        update_multi: true,
        ...(this.summary ? { summary: { content: this.summary } } : {}),
      },
      ...(this.header ? { header: this.header } : {}),
      body: { elements: this.elements },
    };
  }

  build(fallback: string, openUrl?: string): BuiltCard {
    fallback = redactSensitive(fallback);
    const raw = this.raw();
    if (cardFits(raw)) return { raw, json: JSON.stringify(raw), fallback };

    let candidate = trimComponentCount(raw);
    if (cardFits(candidate)) return { raw: candidate, json: JSON.stringify(candidate), fallback };
    for (const cap of [4_000, 2_000, 1_000, 500, 250, 120]) {
      const shrunk = shrinkCard(candidate, cap);
      if (cardFits(shrunk)) return { raw: shrunk, json: JSON.stringify(shrunk), fallback };
    }

    candidate = removeTopLevelElements(candidate, (el) => el.tag === 'collapsible_panel');
    if (cardFits(candidate)) return { raw: candidate, json: JSON.stringify(candidate), fallback };
    for (const cap of [2_000, 1_000, 500, 250, 120]) {
      const shrunk = shrinkCard(candidate, cap);
      if (cardFits(shrunk)) return { raw: shrunk, json: JSON.stringify(shrunk), fallback };
    }

    candidate = removeTopLevelElements(candidate, (el) => el.tag === 'table');
    const compact = compactCard(candidate);
    if (cardFits(compact)) return { raw: compact, json: JSON.stringify(compact), fallback };

    const safeRaw = fallbackCard(raw, openUrl);
    return { raw: safeRaw, json: JSON.stringify(safeRaw), fallback };
  }
}

export function inputField(name: string, placeholder: string, required = false, multiline = false): CardElement {
  return {
    tag: 'input',
    name,
    width: 'fill',
    max_length: 1000,
    required,
    placeholder: plainText(placeholder),
    ...(multiline ? { input_type: 'multiline_text', rows: 2 } : {}),
  };
}

export function selectField(
  name: string,
  placeholder: string,
  options: Array<{ label: string; value: string }>,
  multiple = false,
): CardElement {
  return {
    tag: multiple ? 'multi_select_static' : 'select_static',
    name,
    width: 'fill',
    placeholder: plainText(placeholder),
    options: options.slice(0, MAX_FORM_OPTIONS).map((o) => ({
      text: plainText(clipRunes(o.label, 60)),
      value: o.value,
    })),
  };
}

// --- Domain card helpers ---

function formatToolCallDetail(toolCall: Record<string, unknown>, toolTitle: string): { text: string; prose: boolean } {
  const lines: string[] = [];
  const rawInput = toolCall.rawInput ?? toolCall.input;
  let objectInput: Record<string, unknown> | null = null;
  if (typeof rawInput === 'string' && rawInput.trim()) {
    lines.push(rawInput.trim());
  } else if (rawInput && typeof rawInput === 'object') {
    objectInput = rawInput as Record<string, unknown>;
    const obj = objectInput;
    const cmd = obj.command ?? obj.cmd ?? obj.script;
    const path = obj.file_path ?? obj.path ?? obj.target_file;
    if (typeof cmd === 'string' && cmd.trim()) lines.push(`$ ${cmd.trim()}`);
    else if (typeof path === 'string' && path.trim()) lines.push(path.trim());
    else lines.push(JSON.stringify(obj, null, 2));
  }
  if (!lines.length && typeof toolCall.command === 'string' && toolCall.command.trim()) {
    lines.push(`$ ${toolCall.command.trim()}`);
  }
  const combined = lines.join('\n').trim();
  const tool = toolTitle.toLowerCase();
  const outboundTool = /send|message|reply|email|mail|notify|post|publish|draft|chat|say|speak/.test(tool);
  const shellInput = Boolean(objectInput && ['command', 'cmd', 'script', 'file_path', 'path', 'target_file'].some((key) => objectInput?.[key]));
  const prose = Boolean(combined) && !shellInput && (outboundTool || Boolean(objectInput && ['text', 'message', 'content', 'body'].some((key) => typeof objectInput?.[key] === 'string')));
  return {
    text: combined ? clipRunes(redactSensitive(combined), 2000) : '',
    prose,
  };
}

function isAllowOption(opt: PermissionOption): boolean {
  return opt.kind === 'allow_once' || opt.kind === 'allow_always' || /allow|approve|允许|批准/i.test(`${opt.kind} ${opt.name}`);
}

function isRejectOption(opt: PermissionOption): boolean {
  return opt.kind === 'reject_once' || opt.kind === 'reject_always' || /reject|deny|cancel|拒绝|取消/i.test(`${opt.kind} ${opt.name}`);
}

function optionLabel(opt: PermissionOption): string {
  if (opt.name.trim()) return opt.name.trim();
  switch (opt.kind) {
    case 'allow_once': return '允许';
    case 'allow_always': return '本会话总是允许';
    case 'reject_once': return '拒绝';
    case 'reject_always': return '始终拒绝';
    default: return opt.optionId;
  }
}

export type ApprovalUpgradeMode = 'auto_edit' | 'full_access';

const APPROVAL_UPGRADE_COPY: Record<ApprovalUpgradeMode, { label: string; confirm: { title: string; text: string } }> = {
  auto_edit: {
    label: '允许并切为「帮我批准」',
    confirm: { title: '允许并切为「帮我批准」？', text: '本次放行后，该线程将切为自动批准文件编辑。' },
  },
  full_access: {
    label: '允许并切为「全部权限」',
    confirm: { title: '允许并切为「全部权限」？', text: '本次放行后，该线程后续操作将不再逐次询问。' },
  },
};

export function buildApprovalCard(opts: {
  approvalId: string;
  threadId: string;
  threadTitle: string;
  agent: string;
  time: string;
  toolTitle: string;
  options: PermissionOption[];
  toolCall: Record<string, unknown>;
  openUrl: string;
  privacyMode: boolean;
  upgradeModes?: ApprovalUpgradeMode[];
}): BuiltCard {
  const title = opts.threadTitle || 'Calli';
  const summary = opts.privacyMode ? `等你批准 · ${title}` : `等你批准 · ${opts.toolTitle || title}`;
  const card = new CardBuilder(title, 'orange', summary)
    .subtitle(`${opts.agent} · ${opts.time}`)
    .tag('审批', 'orange');

  if (opts.privacyMode) {
    card.note('已开启隐私模式：命令与工具详情不外发至飞书，请在 Calli 中查看并批准。');
    card.appendToLinks(pageButton('打开会话', opts.openUrl, 'default'));
  } else {
    const toolName = opts.toolTitle || '需要你的批准';
    card.markdown(`**${escapeMarkdown(clipRunes(redactSensitive(toolName), 200))}**`);
    const detail = formatToolCallDetail(opts.toolCall, toolName);
    if (detail.text) {
      card.markdown(detail.prose
        ? escapeMarkdown(detail.text)
        : `\`\`\`\n${detail.text.replace(/```/g, "'''")}\n\`\`\``);
    }

    const all = opts.options.slice(0, 20);
    const ranked = [
      all.find(isAllowOption),
      all.find(isRejectOption),
      all.find((opt) => opt.kind === 'allow_always'),
      ...all,
    ].filter((opt, index, list): opt is PermissionOption => Boolean(opt) && list.indexOf(opt) === index);
    const visible = ranked.slice(0, 3);
    const extra = ranked.slice(3);
    let primaryUsed = false;
    let dangerUsed = false;
    const buttons = visible.map((opt) => {
      const value = { a: 'ap', id: opts.approvalId, opt: opt.optionId, name: optionLabel(opt) };
      let style: ButtonStyle = 'default';
      const staysAllowed = opt.kind === 'allow_always' || /always|总是允许|始终允许/i.test(`${opt.kind} ${opt.name}`);
      if (isAllowOption(opt) && !staysAllowed && !primaryUsed) {
        style = 'primary';
        primaryUsed = true;
      } else if (isRejectOption(opt) && !dangerUsed) {
        style = 'danger';
        dangerUsed = true;
      }
      const confirm = opt.kind === 'allow_always'
        ? { title: '本会话总是允许？', text: '本会话中后续同类操作将不再逐次询问。' }
        : undefined;
      return callbackButton(optionLabel(opt), style, value, confirm);
    });
    const allowOnce = all.find((opt) => opt.kind === 'allow_once');
    const upgradeOrder: ApprovalUpgradeMode[] = ['auto_edit', 'full_access'];
    const upgradeModes = allowOnce && opts.upgradeModes?.length
      ? upgradeOrder.filter((mode) => opts.upgradeModes!.includes(mode))
      : [];
    const overflowItems = [
      ...extra.map((opt) => ({ label: optionLabel(opt), value: { opt: opt.optionId, name: optionLabel(opt) } })),
      ...upgradeModes.map((mode) => ({
        label: APPROVAL_UPGRADE_COPY[mode].label,
        value: { opt: allowOnce!.optionId, mode, name: APPROVAL_UPGRADE_COPY[mode].label },
      })),
    ];
    if (overflowItems.length) {
      // Feishu Card 2.0 defines `confirm` at the `overflow` component level (not per option).
      const overflowConfirm = upgradeModes.length === 0
        ? undefined
        : extra.length > 0
          ? { title: '确认执行所选审批操作？', text: '如选择升权选项，本次放行后该线程将切换到对应权限档位。' }
          : upgradeModes.length === 1
            ? APPROVAL_UPGRADE_COPY[upgradeModes[0]!].confirm
            : { title: '允许并切换权限？', text: '本次放行后，该线程将切换到所选权限档位。' };
      const menu = overflow({ a: 'ap', id: opts.approvalId }, overflowItems, overflowConfirm);
      if (menu) buttons.push(menu);
    }
    if (buttons.length) card.buttons(...buttons);
    const open = pageButton('打开会话', opts.openUrl, 'default');
    card.appendToLinks(open);
  }

  const fallback = [
    `[Calli] 等你批准 · ${title}`,
    `${opts.agent} · ${opts.time}`,
    ...(!opts.privacyMode && opts.toolTitle ? [redactSensitive(opts.toolTitle)] : []),
    ...(opts.openUrl ? [`打开：${opts.openUrl}`] : []),
  ].join('\n');
  return card.build(fallback, opts.openUrl);
}

function formatQuestionMarkdown(q: UserQuestion): string {
  const parts: string[] = [];
  if (q.header?.trim()) parts.push(`**${escapeMarkdown(clipRunes(q.header.trim(), 60))}**`);
  parts.push(cardMarkdown(clipRunes(redactSensitive(q.question), 600)));
  if (q.options.length > 0 && q.options.some((o) => o.description?.trim())) {
    let budget = 800;
    const lines: string[] = [];
    for (let i = 0; i < q.options.length; i++) {
      const o = q.options[i];
      const desc = o.description?.trim() ? ` — ${clipRunes(o.description.trim(), 150)}` : '';
      const line = `${i + 1}. **${escapeMarkdown(o.label)}**${escapeMarkdown(desc)}`;
      if (budget <= 0) break;
      budget -= line.length;
      lines.push(line);
    }
    if (lines.length) parts.push(lines.join('\n'));
  }
  return parts.join('\n');
}

function isRecommendedLabel(label: string): boolean {
  return /\(\s*recommended\s*\)|（\s*推荐\s*）|\[\s*推荐\s*\]/i.test(label);
}

export function buildInputCard(opts: {
  inputId: string;
  threadId: string;
  threadTitle: string;
  agent: string;
  time: string;
  request: UserInputRequest;
  openUrl: string;
  privacyMode: boolean;
}): BuiltCard {
  const isPlan = opts.request.kind === 'plan';
  const title = opts.threadTitle || opts.request.title || 'Calli';
  const label = isPlan ? '计划待确认' : '等你回答';
  const tag = isPlan ? '计划' : '提问';
  const card = new CardBuilder(title, 'orange', `${label} · ${title}`)
    .subtitle(`${opts.agent} · ${opts.time}`)
    .tag(tag, 'orange');

  const fallback = [
    `[Calli] ${label} · ${title}`,
    `${opts.agent} · ${opts.time}`,
    ...(opts.openUrl ? [`打开：${opts.openUrl}`] : []),
  ].join('\n');

  if (opts.privacyMode) {
    card.note('已开启隐私模式：问题与计划正文不外发至飞书，请在 Calli 中查看并处理。');
    card.appendToLinks(pageButton('打开会话', opts.openUrl, 'default'));
    return card.build(fallback, opts.openUrl);
  }

  if (opts.request.dispatch) {
    card.markdown(`**任务派发确认**\n${cardMarkdown(clipRunes(redactSensitive(opts.request.dispatch.task), 600))}`);
    card.note('派发参数（模型、权限、工作树）请在 Calli 网页版确认。');
    card.appendToLinks(pageButton('打开会话', opts.openUrl, 'default'));
    return card.build(fallback, opts.openUrl);
  }

  if (hasSensitiveQuestion(opts.request.questions)) {
    card.note('此问题涉及敏感凭据或密码输入，禁止在飞书填写，请回到 Calli 处理。');
    card.appendToLinks(pageButton('打开会话', opts.openUrl, 'default'));
    return card.build(fallback, opts.openUrl);
  }

  if (isPlan) {
    const rawPlan = opts.request.plan ?? opts.request.questions[0]?.question ?? '';
    const redacted = redactSensitive(rawPlan);
    const clipped = [...redacted].length > MAX_PLAN_RUNES
      ? clipRunes(redacted, MAX_PLAN_RUNES) + '\n\n…（计划较长，全文请到 Calli 查看）'
      : redacted;
    if (clipped.trim()) card.markdown(cardMarkdown(clipped));

    const q = opts.request.questions[0];
    if (q && q.options.length > 0) {
      const options = q.options.slice(0, 20);
      let primaryUsed = false;
      let dangerUsed = false;
      const btns: Array<CardButton | null> = options.slice(0, 3).map((o, idx) => {
        const isReject = !dangerUsed && /reject|deny|cancel|打回|拒绝|修改/i.test(`${o.value} ${o.label}`);
        const isApprove = !primaryUsed && !isReject && (idx === 0 || /approve|confirm|execute|批准|执行|确认/i.test(`${o.value} ${o.label}`));
        let style: ButtonStyle = 'default';
        if (isApprove) { style = 'primary'; primaryUsed = true; }
        else if (isReject) { style = 'danger'; dangerUsed = true; }
        const confirm = isApprove
          ? { title: '确认执行此计划？', text: '批准后 Agent 将按计划开始执行。' }
          : undefined;
        return callbackButton(o.label, style, { a: 'in', id: opts.inputId, qid: q.id, v: o.value, lbl: o.label }, confirm);
      });
      if (options.length > 3) {
        btns.push(overflow(
          { a: 'in', id: opts.inputId, qid: q.id },
          options.slice(3).map((o) => ({ label: o.label, value: { v: o.value, lbl: o.label } })),
        ));
      }
      card.buttons(...btns);
      if (q.freeText || q.note) {
        card.form(
          'plan_feedback',
          [inputField('text', '需要修改计划？填写修改意见并打回', true, true)],
          submitButton('打回修改', 'danger', 'plan_reject_btn', { a: 'in', id: opts.inputId, qid: q.id, free: '1' }),
        );
      }
    } else {
      card.buttons(
        callbackButton('取消', 'danger', { a: 'in', id: opts.inputId, dismiss: '1' }),
      );
    }
    card.appendToLinks(pageButton('打开会话', opts.openUrl, 'default'));
    return card.build(fallback, opts.openUrl);
  }

  const questions = opts.request.questions;
  if (questions.length === 1 && !questions[0].multiple && questions[0].options.length > 0 && questions[0].options.length <= 4) {
    const q = questions[0];
    card.markdown(formatQuestionMarkdown(q));
    const hasRec = q.options.some((o) => isRecommendedLabel(o.label));
    const btns: Array<CardButton | null> = q.options.map((o) => {
      const primary = hasRec && isRecommendedLabel(o.label);
      return callbackButton(o.label, primary ? 'primary' : 'default', {
        a: 'in',
        id: opts.inputId,
        qid: q.id,
        v: o.value,
        lbl: o.label,
      });
    });
    card.buttons(...btns);
    if (q.freeText || q.note) {
      card.form(
        'other_answer',
        [inputField('text', '或者直接写你的回答', true)],
        submitButton('回答', hasRec ? 'default' : 'primary', 'q_submit', { a: 'in', id: opts.inputId, qid: q.id, free: '1' }),
      );
    }
    card.note('也可以直接回复本卡片输入序号或答案');
    card.appendToLinks(pageButton('打开会话', opts.openUrl, 'default'));
    return card.build(fallback, opts.openUrl);
  }

  if (questions.length > MAX_FORM_QUESTIONS) {
    card.note(`共有 ${questions.length} 个问题，飞书卡片放不下，请回到 Calli 回答。`);
    card.appendToLinks(pageButton('打开会话', opts.openUrl, 'default'));
    return card.build(fallback, opts.openUrl);
  }

  // Single free-text question or multi-question form.
  const fields: CardElement[] = [];
  for (let i = 0; i < questions.length; i++) {
    const q = questions[i];
    fields.push({ tag: 'markdown', content: formatQuestionMarkdown(q) });
    if (q.options.length > 0) {
      fields.push(selectField(
        `q${i}`,
        q.multiple ? '选一个或几个' : '选一个',
        q.options.map((o) => ({ label: o.label, value: o.value })),
        Boolean(q.multiple),
      ));
    }
    if (q.freeText || q.note || q.options.length === 0) {
      fields.push(inputField(`t${i}`, q.options.length > 0 ? '或者直接写补充说明' : '填写你的回答', q.options.length === 0 && q.required !== false));
    }
  }
  card.form(
    'answers',
    fields,
    submitButton('提交回答', 'primary', 'qs_submit', { a: 'in', id: opts.inputId, form: '1' }),
  );
  if (opts.openUrl) card.appendToLinks(pageButton('打开会话', opts.openUrl, 'default'));
  return card.build(fallback, opts.openUrl);
}

export function buildResolvedCard(opts: {
  threadTitle: string;
  kindLabel: string;
  askedSummary: string;
  outcome: string;
  openUrl: string;
  subtitle?: string;
  /** One light line under the decision result, for example 已开始运行 / 已排队等待运行. */
  statusNote?: string;
  /** Neutral mark for terminal states that are neither an approval nor a cancellation. */
  mark?: '✓' | '—';
}): BuiltCard {
  const title = opts.threadTitle || 'Calli';
  const card = new CardBuilder(title, 'grey', `${opts.outcome} · ${title}`)
    .tag(opts.kindLabel, 'neutral');
  if (opts.subtitle) card.subtitle(opts.subtitle);
  const summary = redactSensitive(opts.askedSummary)
    .replace(/\r\n?/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  if (summary) {
    // Feishu lark_md does not reliably carry one <font> span across newlines.
    const lines = clipRunes(summary, 400).split('\n').map((line) => line
      ? `<font color='grey'>${escapeMarkdown(line)}</font>`
      : '');
    card.markdown(lines.join('\n'));
  }
  card.markdown(`**${opts.mark ?? '✓'} ${escapeMarkdown(redactSensitive(opts.outcome))}**`);
  const meta = [
    opts.statusNote ? escapeMarkdown(redactSensitive(opts.statusNote)) : '',
    opts.openUrl ? `[打开会话](${linkAddress(opts.openUrl)})` : '',
  ].filter(Boolean);
  if (meta.length) card.meta(meta.join(' · '));
  return card.build(`[Calli] ${title}：${opts.outcome}`, opts.openUrl);
}

function splitLeadAndRest(md: string, limit: number): { lead: string; rest: string } {
  const lines = md.split('\n');
  let count = 0;
  let fence = '';
  for (let i = 0; i < lines.length; i++) {
    const t = lines[i].trim();
    if (fence) {
      if (t.startsWith(fence)) fence = '';
    } else if (t.startsWith('```') || t.startsWith('~~~')) {
      fence = t.slice(0, 3);
    } else if (t === '' && count >= limit && i < lines.length - 1) {
      const rest = lines.slice(i + 1).join('\n').trim();
      if (rest) return { lead: lines.slice(0, i).join('\n').trim(), rest };
    }
    count += [...lines[i]].length;
  }
  return { lead: md, rest: '' };
}

function sanitizeSingleLineSnippet(text: string): string {
  if (text.includes('\n')) return text;
  let s = text.trim();
  for (;;) {
    const prev = s;
    s = s.replace(/^#{1,6}\s+/, '').replace(/^>\s*/, '').replace(/^\[!(?:NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]\s*/i, '').trim();
    if (s === prev) break;
  }
  return s;
}

export function formatDurationZh(ms: number): string {
  const secs = Math.max(0, Math.round(ms / 1000));
  if (secs < 60) return `${secs} 秒`;
  const mins = Math.floor(secs / 60);
  const rem = secs % 60;
  if (mins < 60) return rem > 0 ? `${mins} 分 ${rem} 秒` : `${mins} 分钟`;
  const hrs = Math.floor(mins / 60);
  const remMin = mins % 60;
  return remMin > 0 ? `${hrs} 小时 ${remMin} 分` : `${hrs} 小时`;
}

export function buildAgentDoneCard(opts: {
  threadTitle: string;
  agent: string;
  durationMs: number;
  time: string;
  nowMs?: number;
  answer: string;
  openUrl: string;
  /** Number of tool starts in this turn; zero keeps the meta line compact. */
  toolCount?: number;
  privacyMode: boolean;
  canReply: boolean;
  needsDecision?: boolean;
  decision?: CardDecisionControls;
}): BuiltCard {
  const title = opts.threadTitle || 'Calli';
  const duration = opts.durationMs > 0 ? formatDurationZh(opts.durationMs) : '';
  const sub = [opts.agent, duration ? `耗时 ${duration}` : ''].filter(Boolean).join(' · ');
  const clean = opts.privacyMode ? '' : sanitizeSingleLineSnippet(redactSensitive(opts.answer.trim()));
  const when = opts.nowMs !== undefined ? localTime(opts.nowMs) : escapeMarkdown(opts.time);
  const template: CardColor = opts.needsDecision ? 'orange' : 'green';
  const summary = opts.needsDecision ? `需要你 · ${title}` : `已完成 · ${title}`;

  let limit = AGENT_DONE_CLIP;
  let card = new CardBuilder(title, template, summary);
  let body = '';
  let clipped = false;
  for (;;) {
    card = new CardBuilder(title, template, summary)
      .subtitle(sub)
      .tag(opts.needsDecision ? '需要你' : '完成', opts.needsDecision ? 'orange' : 'green');
    clipped = [...clean].length > limit;
    body = clipRunes(clean, limit);
    if (opts.privacyMode) {
      card.note(opts.needsDecision
        ? '有待你决定的事项，请打开会话或点击下方确认。已开启隐私模式，正文不外发。'
        : '任务已完成。已开启隐私模式，正文请在 Calli 中查看。');
    } else if (body) {
      const { lead, rest } = splitLeadAndRest(body, AGENT_DONE_LEAD);
      card.markdown(cardMarkdown(lead));
      if (rest) card.panel('展开全文', false, cardMarkdown(rest));
    } else {
      card.note(opts.needsDecision ? '有待你决定的事项，请打开会话查看。' : '任务已完成（无文字回答）。');
    }
    card.meta(
      when,
      opts.toolCount && opts.toolCount > 0 ? `调用了 ${opts.toolCount} 次工具` : '',
      clipped ? '只展示开头，全文请到 Calli 查看' : '',
      opts.canReply ? '直接回复这张卡，即可继续给该线程发消息' : '',
    );
    appendDecisionControls(card, opts.decision);
    card.buttons(pageButton('打开会话', opts.openUrl, 'default'));
    if (cardFits(card.raw()) || limit <= AGENT_DONE_CLIP / 8 || opts.privacyMode) break;
    limit = Math.floor(limit / 2);
  }

  const fallback = [
    `[Calli] ${opts.needsDecision ? '需要你' : '已完成'} · ${title}`,
    sub,
    ...(!opts.privacyMode && opts.answer.trim() ? [clipRunes(oneLine(redactSensitive(opts.answer)), 200)] : []),
    ...(opts.openUrl ? [`打开：${opts.openUrl}`] : []),
  ].join('\n');
  return card.build(fallback, opts.openUrl);
}

export interface DigestEntry {
  threadId: string;
  threadTitle: string;
  agent: string;
  durationMs: number;
  answer: string;
  openUrl: string;
  toolCount?: number;
  atMs?: number;
  status?: 'done' | 'action' | 'error';
}

export type DigestLevel = 'done' | 'action' | 'error' | 'info';

function digestLevel(entry: DigestEntry): DigestLevel {
  if (entry.status) return entry.status;
  const answer = entry.answer.trim();
  const lower = answer.toLowerCase();
  if (/^api error:/i.test(answer)) return 'action';
  if (/^(❌|⚠️|失败|错误)/.test(answer) || lower.includes('traceback') || lower.includes('panic:') || lower.includes('fatal error')) return 'error';
  return 'done';
}

const DIGEST_STATUS: Record<DigestLevel, { label: string; color: string }> = {
  done: { label: '完成', color: 'green' },
  action: { label: '待处理', color: 'orange' },
  error: { label: '失败', color: 'red' },
  info: { label: '信息', color: 'blue' },
};

export function buildAgentDigestCard(opts: {
  entries: DigestEntry[];
  total: number;
  privacyMode: boolean;
  nowMs?: number;
}): BuiltCard {
  const nowMs = opts.nowMs ?? Date.now();
  const levels = opts.entries.map(digestLevel);
  const errors = levels.filter((level) => level === 'error').length;
  const actions = levels.filter((level) => level === 'action').length;
  const color: CardColor = errors ? 'red' : actions ? 'orange' : 'green';
  const head = `后台任务完成汇总 · ${opts.total}`;
  const conclusion = errors
    ? `本轮有 ${errors} 项失败${actions ? `、${actions} 项待处理` : ''}，请优先查看。`
    : actions
      ? `本轮有 ${actions} 项待处理，其余任务已完成。`
      : `窗口内 ${opts.total} 项任务已完成。`;
  const card = new CardBuilder(head, color, head)
    .subtitle(`共 ${opts.total} 项 · 保留最近 ${opts.entries.length} 项详情`)
    .tag('汇总', 'neutral');
  card.markdown(conclusion);

  card.append(metricColumnsRow(
    ['总计', '详情', '失败', '待处理'],
    [1, 1, 1, 1],
    true,
  ));
  card.append(metricColumnsRow(
    [String(opts.total), String(opts.entries.length), String(errors), String(actions)],
    [1, 1, 1, 1],
    false,
  ));

  const rows = opts.entries.map((entry, index) => ({
    status: tableOptionCell(DIGEST_STATUS[levels[index]].label, DIGEST_STATUS[levels[index]].color),
    title: tableLinkCell(entry.threadTitle || 'Calli', entry.openUrl),
    when: `${entry.agent || 'Calli'} · ${whenLabel(entry.atMs, nowMs)}`,
  }));
  const table = tableBlock([
    { name: 'status', displayName: '状态', dataType: 'options' },
    { name: 'title', displayName: '任务' },
    { name: 'when', displayName: '来源 · 时间' },
  ], rows, Math.max(1, Math.min(10, rows.length)));
  if (table) card.append(table);

  const fbLines = [head, conclusion];
  for (let i = 0; i < opts.entries.length; i++) {
    const entry = opts.entries[i];
    const status = DIGEST_STATUS[levels[i]];
    const title = clipRunes(oneLine(entry.threadTitle), 60);
    fbLines.push(`· ${status.label} ${title}`);
    if (!opts.privacyMode) {
      const answer = redactSensitive(entry.answer.trim());
      if (answer) {
        const panelTitle = `**${status.label}** · ${escapeMarkdown(clipRunes(oneLine(entry.threadTitle), 24))}`;
        card.panel(panelTitle, false, cardMarkdown(answer));
        fbLines.push(`  ${clipRunes(oneLine(answer), 240)}`);
      }
    }
    if (i < 4 && entry.openUrl) {
      card.appendToLinks(pageButton(clipRunes(oneLine(entry.threadTitle), 18), entry.openUrl, 'default'));
    }
  }
  if (opts.privacyMode) card.note('已开启隐私模式：任务正文不外发，详情请在 Calli 中查看。');
  if (opts.total > opts.entries.length) {
    const more = `另有 ${opts.total - opts.entries.length} 项结果，完整内容请到 Calli 查看`;
    card.note(more);
    fbLines.push(more);
  }
  return card.build(fbLines.join('\n'));
}

export function buildFailureCard(opts: {
  threadTitle: string;
  agent: string;
  time: string;
  nowMs?: number;
  errorMessage: string;
  openUrl: string;
  privacyMode: boolean;
}): BuiltCard {
  const title = opts.threadTitle || 'Calli';
  const when = opts.nowMs !== undefined ? localTime(opts.nowMs) : escapeMarkdown(opts.time);
  const card = new CardBuilder(title, 'red', `一轮失败 · ${title}`)
    .subtitle(opts.agent)
    .tag('失败', 'red');
  if (!opts.privacyMode && opts.errorMessage.trim()) {
    card.markdown(cardMarkdown(clipRunes(redactSensitive(opts.errorMessage.trim()), 500)));
  } else {
    card.note('本轮未能完成，请到 Calli 查看详情。');
  }
  card.meta(when);
  card.appendToLinks(pageButton('打开会话', opts.openUrl, 'default'));
  const fallback = [
    `[Calli] 一轮失败 · ${title}`,
    `${opts.agent} · ${opts.time}`,
    ...(opts.openUrl ? [`打开：${opts.openUrl}`] : []),
  ].join('\n');
  return card.build(fallback, opts.openUrl);
}

export function buildNoticeCard(opts: {
  title: string;
  tagLabel: string;
  subtitle: string;
  body: string;
  openUrl: string;
  openLabel?: string;
  nowMs?: number;
  time?: string;
  urgent?: boolean;
}): BuiltCard {
  const head = opts.title || 'Calli';
  const color: CardColor = opts.urgent ? 'orange' : 'blue';
  const tagColor: CardColor = opts.urgent ? 'orange' : 'neutral';
  const when = opts.nowMs !== undefined
    ? localTime(opts.nowMs)
    : opts.time ? escapeMarkdown(opts.time) : '';
  const card = new CardBuilder(head, color, `${opts.tagLabel} · ${head}`)
    .subtitle(opts.subtitle)
    .tag(opts.tagLabel, tagColor);
  if (opts.body.trim()) {
    card.markdown(cardMarkdown(clipRunes(redactSensitive(opts.body.trim()), 4000)));
  }
  if (when) card.meta(when);
  card.appendToLinks(pageButton(opts.openLabel ?? '打开会话', opts.openUrl, 'default'));
  const fallback = [
    `[Calli] ${opts.tagLabel} · ${head}`,
    opts.subtitle,
    ...(opts.body.trim() ? [clipRunes(opts.body.trim(), 1000)] : []),
    ...(opts.openUrl ? [`打开：${opts.openUrl}`] : []),
  ].filter(Boolean).join('\n');
  return card.build(fallback, opts.openUrl);
}

export function buildGoalLoopAlertCard(opts: {
  objective: string;
  status: 'blocked' | 'done';
  doneCount: number;
  totalCount: number;
  threadTitle?: string;
  reason?: string | null;
  openUrl: string;
  nowMs?: number;
}): BuiltCard {
  const blocked = opts.status === 'blocked';
  const shortObjective = clipRunes(oneLine(redactSensitive(opts.objective || '目标循环')), 36);
  const head = `${blocked ? '目标循环卡住' : '目标循环已完成'} · ${shortObjective}`;
  const color: CardColor = blocked ? 'orange' : 'green';
  const tagLabel = blocked ? '卡住' : '已完成';
  const progress = `${opts.doneCount}/${opts.totalCount}`;
  const subtitle = `${opts.threadTitle?.trim() || 'Calli'} · 进度 ${progress}`;
  const card = new CardBuilder(head, color, head)
    .subtitle(subtitle)
    .tag(tagLabel, color)
    .markdown(`进度：**${progress}**`);
  const cleanReason = opts.reason ? clipRunes(oneLine(redactSensitive(opts.reason)), 400) : '';
  if (blocked && cleanReason) {
    card.markdown(`卡点原因：${escapeMarkdown(cleanReason)}`);
  }
  if (opts.nowMs !== undefined) card.meta(localTime(opts.nowMs));
  card.appendToLinks(pageButton('打开会话', opts.openUrl, 'default'));
  const fallback = [
    `[Calli] ${head}`,
    `进度：${progress}`,
    ...(blocked && cleanReason ? [`卡点原因：${cleanReason}`] : []),
    ...(opts.openUrl ? [`打开：${opts.openUrl}`] : []),
  ].join('\n');
  return card.build(fallback, opts.openUrl);
}

export function buildTestCard(opts: { time: string; nowMs?: number; openUrl: string; botName?: string }): BuiltCard {
  const when = opts.nowMs !== undefined ? localTime(opts.nowMs) : escapeMarkdown(opts.time);
  const card = new CardBuilder('Calli 飞书通知已连通', 'blue', 'Calli 飞书通知已连通')
    .subtitle(opts.botName || 'Calli 机器人')
    .tag('测试', 'neutral')
    .markdown('后续提问、审批、计划确认和长任务完成都会以卡片推送到这里；可在飞书内直接处理，也可以回到 Calli 查看完整上下文。');
  card.meta(when);
  card.appendToLinks(pageButton('打开 Calli', opts.openUrl, 'default'));
  return card.build(`[Calli] 飞书通知测试成功 · ${opts.time}`, opts.openUrl);
}

interface BriefSection { title: string; lines: string[] }

function briefSectionTitle(line: string, kind: 'morning' | 'evening'): string {
  if (/^\d+\s*件等你/.test(line) || /等你$/.test(line)) return '等你处理';
  if (/^等别人/.test(line)) return '等别人';
  if (/^新发现/.test(line)) return '新发现';
  if (/^今天完成/.test(line)) return '今日完成';
  if (/^重要未动/.test(line)) return '重要未动';
  if (/^明天先做/.test(line)) return '明天先做';
  if (/^…另/.test(line)) return kind === 'morning' ? '现在做' : '其他';
  return kind === 'morning' ? '现在做' : '其他';
}

export function buildBriefCard(opts: {
  kind: 'morning' | 'evening';
  title: string;
  lines: string[];
  text?: string;
  time: string;
  nowMs?: number;
  openUrl: string;
}): BuiltCard {
  const lines = opts.lines.length ? opts.lines : (opts.text ?? '').split('\n').map((line) => line.trim()).filter(Boolean);
  const urgent = opts.kind === 'morning' && lines.some((line) =>
    /件等你|已逾期|今天截止|明天截止|48小时内截止|现在做/.test(`${opts.title}\n${line}`));
  const label = opts.kind === 'morning' ? '早报' : '晚报';
  const card = new CardBuilder(opts.title || label, urgent ? 'orange' : 'blue', opts.title || label)
    .subtitle('Calli')
    .tag(label, 'neutral');

  const sections: BriefSection[] = [];
  for (const line of lines.filter(Boolean)) {
    const title = briefSectionTitle(line, opts.kind);
    let section = sections.find((item) => item.title === title);
    if (!section) {
      section = { title, lines: [] };
      sections.push(section);
    }
    section.lines.push(line);
  }
  for (const section of sections) {
    card.markdown(`**${section.title}**\n${section.lines.map((line) => `- ${escapeMarkdown(redactSensitive(line))}`).join('\n')}`);
  }
  const when = opts.nowMs !== undefined ? localTime(opts.nowMs) : escapeMarkdown(opts.time);
  card.meta(when);
  card.appendToLinks(pageButton('打开工作台', opts.openUrl, 'default'));
  const fallback = [opts.title, ...lines, ...(opts.openUrl ? [`打开：${opts.openUrl}`] : [])].join('\n');
  return card.build(fallback, opts.openUrl);
}

export interface SummaryBlock { title: string; text: string; level: DigestLevel; section: string }

function summaryLevel(text: string): DigestLevel {
  if (/失败|错误|异常|阻断|panic:|traceback|fatal error/i.test(text)) return 'error';
  if (/待决定|待确认|请选择|需要你|批准|推荐|选项|风险|逾期/.test(text)) return 'action';
  return 'done';
}

const DECISION_SECTION_RE = /待决|待确认|待拍板|待选择|待验收|需要你(?:定|决定|确认|选择|拍板|批准|处理)|请(?:选择|确认|拍板|批准|决定)|可选方案|方案选择|决策|拍板|选项|如何选择|是否执行/;
const EVIDENCE_SECTION_RE = /证据|出处|依据|背景|分析|摘要|现状|说明|缺口|时间线|事实|归因/;
const RESULT_SECTION_RE = /结论|核验|核查|结果|进展|完成/;
const EXPLICIT_DECISION_RE = /待你(?:决定|确认|选择|拍板|批准)|请(?:你|您)?(?:选择|确认|拍板|批准|决定)|需要你(?:决定|确认|选择|拍板|批准)|是否(?:继续|执行|合并|采用|同意)|回复\s*(?:方案|选项)?\s*[1-9]\d?(?!\s*(?:\d|[天时分秒条次个周月年%项]))|(?<![筛精])选\s*(?:择|项)?\s*[1-9]\d?(?!\s*(?:\d|[天时分秒条次个周月年%项]))/;

function cleanSummaryTitle(line: string): string {
  return line
    .replace(/^#{1,6}\s+/, '')
    .replace(/^\s*\d+[.、)]\s+/, '')
    .replace(/\*\*|__|`/g, '')
    .trim();
}

function decisionSummaryLevel(block: { text: string; section: string }, base: DigestLevel): DigestLevel {
  if (base === 'error') return 'error';
  const section = block.section.trim();
  if (DECISION_SECTION_RE.test(section)) return 'action';
  if (EXPLICIT_DECISION_RE.test(block.text) && !EVIDENCE_SECTION_RE.test(section)) return 'action';
  if (EVIDENCE_SECTION_RE.test(section)) return 'info';
  if (RESULT_SECTION_RE.test(section)) return 'done';
  return 'info';
}

export function splitSummaryBlocks(body: string, decision = false): SummaryBlock[] {
  const lines = body.trim().split('\n');
  const blocks: Array<{ heading: string; section: string; lines: string[] }> = [];
  let section = '';
  let current: { heading: string; section: string; lines: string[] } = { heading: '', section, lines: [] };
  const flush = () => {
    if (current.lines.some((line) => line.trim()) || current.heading) blocks.push(current);
    current = { heading: '', section, lines: [] };
  };
  for (const line of lines) {
    const heading = /^#{1,6}\s+(.+)$/.exec(line) ?? /^\*\*(.+?)\*\*\s*$/.exec(line);
    const numbered = /^\s*\d+[.、)]\s+\S/.test(line);
    if (heading) {
      if (current.lines.some((item) => item.trim()) || current.heading) flush();
      section = heading[1].trim();
      current = { heading: section, section, lines: [] };
      continue;
    }
    if (numbered && current.lines.some((item) => /^\s*\d+[.、)]\s+\S/.test(item))) {
      flush();
    }
    current.lines.push(line);
  }
  flush();
  return blocks.slice(0, 8).map((block, index) => {
    const text = [...(block.heading ? [block.heading] : []), ...block.lines].join('\n').trim();
    const firstLine = block.heading || block.lines.find((line) => line.trim()) || `条目 ${index + 1}`;
    const title = cleanSummaryTitle(firstLine);
    const base = summaryLevel(text);
    return {
      title: clipRunes(oneLine(title), 24),
      text,
      section: block.section,
      level: decision ? decisionSummaryLevel({ text, section: block.section }, base) : base,
    };
  }).filter((block) => block.text);
}

function buildAssistantSummaryCard(opts: {
  variant: 'decision' | 'batch';
  title: string;
  body: string;
  openUrl: string;
  openLabel?: string;
  nowMs?: number;
  decisionControls?: CardDecisionControls;
}): BuiltCard {
  const decision = opts.variant === 'decision';
  const nowMs = opts.nowMs ?? Date.now();
  const blocks = splitSummaryBlocks(opts.body, decision);
  const errors = blocks.filter((block) => block.level === 'error').length;
  const actions = blocks.filter((block) => block.level === 'action').length;
  const color: CardColor = errors ? 'red' : decision || actions ? 'orange' : 'green';
  const tag = decision ? '决策简报' : '汇总';
  const head = opts.title || (decision ? '决策简报' : '助手汇总');
  const firstText = opts.body.split('\n').map((line) => cleanSummaryTitle(line)).find(Boolean) ?? head;
  const conclusion = clipRunes(oneLine(firstText), 180);
  const card = new CardBuilder(head, color, `${tag} · ${head}`)
    .subtitle('助手')
    .tag(tag, 'neutral')
    .markdown(escapeMarkdown(conclusion));
  card.append(metricColumnsRow(['条目', decision ? '待决' : '待处理', '失败'], [1, 1, 1], true));
  card.append(metricColumnsRow([String(blocks.length), String(actions), String(errors)], [1, 1, 1], false));

  if (blocks.length) {
    const table = tableBlock([
      { name: 'status', displayName: '状态', dataType: 'options' },
      { name: 'title', displayName: '事项' },
      { name: 'source', displayName: '来源' },
    ], blocks.map((block) => {
      const status = decision && block.level === 'action' ? '待决' : DIGEST_STATUS[block.level].label;
      const color = decision && block.level === 'action' ? 'orange' : DIGEST_STATUS[block.level].color;
      return {
        status: tableOptionCell(status, color),
        title: tableLinkCell(block.title, opts.openUrl),
        source: `助手 · ${whenLabel(nowMs, nowMs)}`,
      };
    }), Math.max(1, Math.min(10, blocks.length)));
    card.append(table);
    for (const block of blocks) {
      const status = decision && block.level === 'action' ? '待决' : DIGEST_STATUS[block.level].label;
      card.panel(`**${status}** · ${escapeMarkdown(block.title)}`, false, cardMarkdown(redactSensitive(block.text)));
    }
  } else if (opts.body.trim()) {
    card.markdown(cardMarkdown(clipRunes(redactSensitive(opts.body.trim()), 4000)));
  }
  card.meta(localTime(nowMs));
  appendDecisionControls(card, opts.decisionControls);
  const openLabel = opts.openLabel ?? (opts.openUrl.includes('#/thread/') ? '打开会话' : '打开助手');
  card.appendToLinks(pageButton(openLabel, opts.openUrl, 'default'));
  const fallback = [head, clipRunes(oneLine(opts.body), 2000), ...(opts.openUrl ? [`打开：${opts.openUrl}`] : [])]
    .filter(Boolean).join('\n');
  return card.build(fallback, opts.openUrl);
}

export function buildDecisionBriefCard(opts: {
  title: string;
  body: string;
  openUrl: string;
  openLabel?: string;
  nowMs?: number;
  decision?: CardDecisionControls;
}): BuiltCard {
  return buildAssistantSummaryCard({ ...opts, variant: 'decision', decisionControls: opts.decision });
}

export function buildSuperagentBatchCard(opts: {
  title: string;
  body: string;
  openUrl: string;
  openLabel?: string;
  nowMs?: number;
  decision?: CardDecisionControls;
}): BuiltCard {
  return buildAssistantSummaryCard({ ...opts, variant: 'batch', decisionControls: opts.decision });
}

function cleanCliElements(elements: unknown[]): { items: unknown[]; removed: boolean } {
  const items: unknown[] = [];
  let removed = false;
  for (const raw of elements) {
    const el = elementRecord(raw);
    if (!el) continue;
    const tag = String(el.tag ?? '');
    if (tag === 'form') {
      removed = true;
      const inner = cleanCliElements(elementsOf(el));
      removed = removed || inner.removed;
      items.push(...inner.items);
      continue;
    }
    if (['input', 'select_static', 'multi_select_static', 'date_picker', 'picker_time', 'picker_datetime'].includes(tag)) {
      removed = true;
      continue;
    }
    if (tag === 'overflow') {
      removed = true;
      continue;
    }
    if (tag === 'button') {
      if (isOpenUrlButton(el as CardButton)) items.push(el);
      else removed = true;
      continue;
    }
    const copy: Record<string, unknown> = { ...el };
    if (tag === 'column_set' && Array.isArray(el.columns)) {
      const columns: unknown[] = [];
      for (const rawColumn of el.columns) {
        const column = elementRecord(rawColumn);
        if (!column) continue;
        const inner = cleanCliElements(elementsOf(column));
        removed = removed || inner.removed;
        if (!inner.items.length) continue;
        columns.push({ ...column, elements: inner.items });
      }
      if (!columns.length) { removed = true; continue; }
      copy.columns = columns;
    } else if ((tag === 'collapsible_panel' || tag === 'interactive_container') && Array.isArray(el.elements)) {
      const inner = cleanCliElements(el.elements);
      removed = removed || inner.removed;
      if (!inner.items.length) { removed = true; continue; }
      copy.elements = inner.items;
    }
    if (Array.isArray(copy.behaviors)) {
      const openBehaviors = copy.behaviors.filter((behavior) => {
        const item = elementRecord(behavior);
        return item?.type === 'open_url';
      });
      if (openBehaviors.length !== copy.behaviors.length) removed = true;
      if (openBehaviors.length) copy.behaviors = openBehaviors;
      else delete copy.behaviors;
    }
    items.push(copy);
  }
  return { items, removed };
}

/**
 * Renders the same visual card for lark-cli: callback controls, forms and overflow menus are
 * removed, static question/result Markdown is kept, and navigation buttons remain.
 */
export function toCliCard(card: BuiltCard, openUrl?: string, openLabel = '打开会话'): BuiltCard {
  const raw = cloneCard(card.raw);
  const body = elementRecord(raw.body);
  const cleaned = cleanCliElements(body && Array.isArray(body.elements) ? body.elements as unknown[] : []);
  const elements = cleaned.items;
  if (openUrl && !JSON.stringify(elements).includes(openUrl)) {
    const open = pageButton(openLabel, openUrl, 'default');
    const row = buttonRow([open]);
    if (row) elements.push(row);
  }
  if (cleaned.removed) {
    elements.push({
      tag: 'markdown',
      text_size: 'notation',
      content: "<font color='grey'>当前为 CLI 推送模式，请在 Calli 中操作</font>",
    });
  }
  if (body) body.elements = elements;
  let result = raw;
  if (!cardFits(result)) {
    for (const cap of [2_000, 1_000, 500, 250, 120]) {
      const shrunk = shrinkCard(result, cap);
      if (cardFits(shrunk)) { result = shrunk; break; }
    }
  }
  if (!cardFits(result)) {
    const header = elementRecord(raw.header);
    const open = pageButton(openLabel, openUrl ?? '', 'default');
    result = {
      schema: '2.0',
      config: raw.config ?? { update_multi: true },
      ...(header ? { header } : {}),
      body: {
        elements: [
          { tag: 'markdown', content: '内容较长，请到 Calli 查看完整内容并操作。' },
          ...(open ? [buttonRow([open])] : []),
        ],
      },
    };
  }
  return { raw: result, json: JSON.stringify(result), fallback: card.fallback };
}
