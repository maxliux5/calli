import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { HttpError } from '../errors.js';
import type { RemoteRun } from '../remote-files.js';
import type { Store } from '../store.js';
import {
  BuiltCard,
  CardBuilder,
  callbackButton,
  escapeMarkdown,
  escapeMarkdownSafe,
  localTime,
  pageButton,
  type CardElement,
} from './card.js';

export type ConfirmedReplyExecutor = 'local' | 'remote';
export type ConfirmedReplyStatus = 'pending' | 'sending' | 'sent' | 'uncertain' | 'failed' | 'cancelled';
export type ConfirmedReplyFailureCode = 'offline' | 'not_logged_in' | 'refused' | 'invalid_target';
export type ConfirmedReplyErrorCode = ConfirmedReplyFailureCode | 'timeout' | 'non_json' | 'invalid_response' | 'connection_lost' | 'interrupted' | 'process_error';

export interface ConfirmedReplySettings {
  enabled: boolean;
  executor: ConfirmedReplyExecutor;
  hostId?: string;
  command: string;
  timeoutSeconds: number;
  maxDraftChars: number;
}

export interface ResearchReplySource {
  chatId: string;
  chatName?: string | null;
  replyToMessageId: string;
  sourceThreadId?: string | null;
}

export interface ConfirmedReplyDraftInput extends ResearchReplySource {
  appId: string;
  threadId: string;
  text: string;
}

export interface ConfirmedReplyRecord {
  draft_id: string;
  app_id: string;
  card_message_id: string;
  thread_id: string;
  source_chat_id: string;
  source_chat_name: string | null;
  reply_to_message_id: string;
  source_thread_id: string | null;
  draft_text: string;
  text_hash: string;
  status: ConfirmedReplyStatus;
  sent_message_id: string | null;
  error_code: string | null;
  created_at: string;
  updated_at: string;
}

export interface ConfirmedReplyAudit {
  draftId: string;
  threadId: string;
  sourceChatName: string | null;
  status: ConfirmedReplyStatus;
  errorCode: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ConfirmedReplyHost {
  id: string;
  label: string;
  status: 'connecting' | 'online' | 'offline';
}

export interface ConfirmedReplyHostRegistry {
  list(): ConfirmedReplyHost[];
  exec(id: string, command: string, opts: { input?: string; timeoutMs?: number; maxBytes?: number }): Promise<RemoteRun>;
}

interface ExecutorRun extends RemoteRun {
  timedOut?: boolean;
  spawnError?: string;
}

export type ConfirmedReplyExec = (command: string, opts: { input: string; timeoutMs: number }) => Promise<ExecutorRun>;

const SETTINGS_KEY = 'push.confirmedReply';
const DRAFT_TTL_MS = 24 * 60 * 60_000;
const ALLOWED_FAILURE_CODES = new Set<ConfirmedReplyFailureCode>(['offline', 'not_logged_in', 'refused', 'invalid_target']);
const ALLOWED_ERROR_CODES = new Set<ConfirmedReplyErrorCode>([
  ...ALLOWED_FAILURE_CODES,
  'timeout', 'non_json', 'invalid_response', 'connection_lost', 'interrupted', 'process_error',
]);
const SPAWN_NOT_STARTED_CODES = new Set(['ENOENT', 'EACCES', 'EPERM', 'ENOTDIR', 'EISDIR', 'ENOEXEC', 'E2BIG']);
const EXECUTOR_ENV_KEYS = [
  'PATH', 'HOME', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TMPDIR', 'TMP', 'TEMP', 'TZ',
  'USER', 'LOGNAME', 'SHELL', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA',
  'SystemRoot', 'SYSTEMROOT', 'COMSPEC', 'PATHEXT', 'WINDIR',
];
const VALID_ID = /^[\w:-]{1,200}$/;
const VALID_HOST = /^[\w.-]{1,64}$/;
const CONTROL_CHARS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;

const object = (value: unknown): Record<string, unknown> => value && typeof value === 'object' && !Array.isArray(value)
  ? value as Record<string, unknown>
  : {};

export function defaultConfirmedReplySettings(): ConfirmedReplySettings {
  return { enabled: false, executor: 'local', command: '', timeoutSeconds: 30, maxDraftChars: 400 };
}

/** Validate every field, ignoring nothing: a typo must not silently weaken this explicit-send gate. */
export function normalizeConfirmedReplySettings(input: unknown, base?: ConfirmedReplySettings): ConfirmedReplySettings {
  const raw = object(input);
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new HttpError(400, 'invalid confirmed reply settings');
  const allowed = new Set(['enabled', 'executor', 'hostId', 'command', 'timeoutSeconds', 'maxDraftChars']);
  for (const key of Object.keys(raw)) if (!allowed.has(key)) throw new HttpError(400, 'unknown confirmed reply field');
  const merged = { ...(base ?? defaultConfirmedReplySettings()), ...raw };
  if (typeof merged.enabled !== 'boolean') throw new HttpError(400, 'enabled must be boolean');
  if (merged.executor !== 'local' && merged.executor !== 'remote') throw new HttpError(400, 'invalid executor');

  let hostId: string | undefined;
  if (merged.hostId !== undefined && merged.hostId !== null && merged.hostId !== '') {
    if (typeof merged.hostId !== 'string' || !VALID_HOST.test(merged.hostId.trim())) throw new HttpError(400, 'invalid hostId');
    hostId = merged.hostId.trim();
  }
  if (merged.executor === 'remote' && merged.enabled && !hostId) throw new HttpError(400, 'hostId is required for remote replies');

  if (typeof merged.command !== 'string') throw new HttpError(400, 'command must be a string');
  const command = merged.command.trim();
  if ([...command].length > 500 || /[\u0000-\u001f\u007f]/.test(command)) {
    throw new HttpError(400, 'command contains invalid control characters or is too long');
  }
  if (merged.enabled && !command) throw new HttpError(400, 'command is required before enabling confirmed replies');

  const timeoutSeconds = merged.timeoutSeconds;
  const maxDraftChars = merged.maxDraftChars;
  if (!Number.isInteger(timeoutSeconds) || timeoutSeconds < 5 || timeoutSeconds > 120) throw new HttpError(400, 'timeoutSeconds must be 5..120');
  if (!Number.isInteger(maxDraftChars) || maxDraftChars < 80 || maxDraftChars > 2000) throw new HttpError(400, 'maxDraftChars must be 80..2000');
  return {
    enabled: merged.enabled,
    executor: merged.executor,
    ...(hostId ? { hostId } : {}),
    command,
    timeoutSeconds,
    maxDraftChars,
  };
}

/** Remove model/process wrapper text, then bound the exact string shown on and sent from the card. */
export function extractReplyDraft(answer: string, maxChars = 400): string {
  let text = String(answer ?? '')
    .replace(/<(?:think|thinking|analysis|reasoning|calli-[^>\s]+)\b[^>]*>[\s\S]*?<\/(?:think|thinking|analysis|reasoning|calli-[^>\s]+)>/gi, '')
    .replace(/<\/?(?:think|thinking|analysis|reasoning|calli-[^>\s]+)\b[^>]*>/gi, '')
    .replace(/^\s*\[(?:进度|注释\s*\d+|tool|trace)\][^\n]*$/gmi, '')
    .trim();
  const explicit = /(?:建议回复|拟发回复|可直接回群|回群正文|reply\s+to\s+(?:the\s+)?group)\s*[:：]\s*([\s\S]+)$/i.exec(text);
  if (explicit?.[1]?.trim()) text = explicit[1].trim();
  text = text
    .replace(/\u0000/g, '')
    .split('\n')
    .map(line => line.replace(/[\u0001-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').trimEnd())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  const chars = [...text];
  return chars.length > maxChars ? chars.slice(0, maxChars).join('').trimEnd() : text;
}

export function hashDraftText(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

function safeChatName(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const clean = value.replace(CONTROL_CHARS, '').trim();
  return clean ? [...clean].slice(0, 140).join('') : null;
}

function audit(row: ConfirmedReplyRecord): ConfirmedReplyAudit {
  return {
    draftId: row.draft_id,
    threadId: row.thread_id,
    sourceChatName: row.source_chat_name,
    status: row.status,
    errorCode: row.error_code && ALLOWED_ERROR_CODES.has(row.error_code as ConfirmedReplyErrorCode) ? row.error_code : null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function parseLocalCommand(command: string): { file: string; args: string[] } {
  // Local execution never goes through a shell. Reject shell operators as well, so a configured
  // command has one unambiguous argv expansion. Dynamic message data is never part of this string.
  if (/[;&|`$<>]/.test(command)) throw new Error('invalid_target');
  const argv: string[] = [];
  let current = '';
  let quote: "'" | '"' | null = null;
  let escaped = false;
  for (const ch of command) {
    if (escaped) { current += ch; escaped = false; continue; }
    if (ch === '\\' && quote !== "'") { escaped = true; continue; }
    if (quote) {
      if (ch === quote) quote = null;
      else current += ch;
    } else if (ch === "'" || ch === '"') quote = ch;
    else if (/\s/.test(ch)) { if (current) { argv.push(current); current = ''; } }
    else current += ch;
  }
  if (escaped) current += '\\';
  if (quote || !argv.length && !current) throw new Error('invalid_target');
  if (current) argv.push(current);
  return { file: argv[0]!, args: argv.slice(1) };
}

function executorEnvironment(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of EXECUTOR_ENV_KEYS) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  return env;
}

function runLocal(command: string, input: string, timeoutMs: number): Promise<ExecutorRun> {
  return new Promise(resolve => {
    let parsed: { file: string; args: string[] };
    try { parsed = parseLocalCommand(command); }
    catch { resolve({ stdout: Buffer.alloc(0), stderr: '', code: 127, spawnError: 'invalid_target' }); return; }
    let settled = false;
    const child = execFile(parsed.file, parsed.args, {
      timeout: timeoutMs,
      maxBuffer: 1024 * 1024,
      windowsHide: true,
      encoding: 'utf8',
      env: executorEnvironment(),
    }, (error, stdout, stderr) => {
      if (settled) return;
      settled = true;
      const failure = error as (Error & { code?: unknown; killed?: boolean; signal?: string }) | null;
      const spawnError = typeof failure?.code === 'string' ? failure.code : undefined;
      const timedOut = Boolean(failure && (failure.killed || failure.signal));
      const code = typeof failure?.code === 'number' ? failure.code : failure ? 1 : 0;
      resolve({ stdout: Buffer.from(String(stdout ?? ''), 'utf8'), stderr: String(stderr ?? ''), code, spawnError, timedOut });
    });
    child.stdin?.on('error', () => undefined);
    child.stdin?.end(input);
  });
}

function isPreflightOffline(error: unknown): boolean {
  const row = object(error);
  const details = object(row.details);
  const code = String(row.code ?? details.code ?? '');
  const message = error instanceof Error ? error.message : String(error);
  // These two relay failures are produced before a task is claimed by the remote node. A failure
  // after the process started (including a mid-answer disconnect) deliberately stays uncertain.
  return message === 'this machine is not connected'
    || message === 'machine not found'
    || message === 'offline'
    || code === 'offline'
    || code === 'host_not_found'
    || code === 'invalid_target';
}

export class ConfirmedReplyService {
  private hostRegistry: ConfirmedReplyHostRegistry | null;
  private readonly localExec?: ConfirmedReplyExec;
  private readonly remoteExec?: ConfirmedReplyExec;

  constructor(private readonly store: Store, options: {
    hosts?: ConfirmedReplyHostRegistry;
    localExec?: ConfirmedReplyExec;
    remoteExec?: ConfirmedReplyExec;
  } = {}) {
    this.hostRegistry = options.hosts ?? null;
    this.localExec = options.localExec;
    this.remoteExec = options.remoteExec;
    // A process can die after claiming a send. The only safe state after restart is uncertain;
    // returning it to pending/failed could execute the same idempotency key a second time.
    this.store.db.prepare("UPDATE lark_confirmed_replies SET status = 'uncertain', error_code = 'interrupted', updated_at = ? WHERE status = 'sending'")
      .run(new Date().toISOString());
    this.expire();
  }

  attachHosts(hosts: ConfirmedReplyHostRegistry): void { this.hostRegistry = hosts; }

  settings(): ConfirmedReplySettings {
    try { return normalizeConfirmedReplySettings(this.store.hubSetting(SETTINGS_KEY, {})); }
    catch { return defaultConfirmedReplySettings(); }
  }

  putSettings(input: unknown): ConfirmedReplySettings {
    const next = normalizeConfirmedReplySettings(input, this.settings());
    this.store.saveHubSetting(SETTINGS_KEY, next);
    return next;
  }

  hosts(): ConfirmedReplyHost[] {
    return (this.hostRegistry?.list() ?? []).map(host => ({ id: host.id, label: host.label, status: host.status }));
  }

  expire(): void {
    const cutoff = new Date(Date.now() - DRAFT_TTL_MS).toISOString();
    // Uncertain rows are permanent tombstones: their text cannot be executed because the claim
    // predicate excludes them, and keeping them makes an accidental retry visible after audit TTL.
    this.store.db.prepare("DELETE FROM lark_confirmed_replies WHERE created_at < ? AND status != 'uncertain'").run(cutoff);
  }

  create(input: ConfirmedReplyDraftInput): ConfirmedReplyRecord | null {
    if (!VALID_ID.test(input.appId) || !VALID_ID.test(input.chatId) || !VALID_ID.test(input.replyToMessageId)) return null;
    if (input.sourceThreadId && !VALID_ID.test(input.sourceThreadId)) return null;
    this.expire();
    const settings = this.settings();
    const text = extractReplyDraft(input.text, settings.maxDraftChars);
    if (!text) return null;
    const id = randomUUID();
    const now = new Date().toISOString();
    this.store.db.prepare(`INSERT INTO lark_confirmed_replies (
      draft_id, app_id, card_message_id, thread_id, source_chat_id, source_chat_name,
      reply_to_message_id, source_thread_id, draft_text, text_hash, status,
      sent_message_id, error_code, created_at, updated_at
    ) VALUES (?, ?, '', ?, ?, ?, ?, ?, ?, ?, 'pending', NULL, NULL, ?, ?)`).run(
      id, input.appId, input.threadId, input.chatId, safeChatName(input.chatName), input.replyToMessageId,
      input.sourceThreadId || null, text, hashDraftText(text), now, now,
    );
    return this.get(id, input.appId);
  }

  get(draftId: string, appId?: string): ConfirmedReplyRecord | null {
    const row = this.store.db.prepare('SELECT * FROM lark_confirmed_replies WHERE draft_id = ?'
      + (appId ? ' AND app_id = ?' : '')).get(...(appId ? [draftId, appId] : [draftId])) as ConfirmedReplyRecord | undefined;
    return row ?? null;
  }

  list(appId: string, limit = 20): ConfirmedReplyAudit[] {
    this.expire();
    const rows = this.store.db.prepare('SELECT * FROM lark_confirmed_replies WHERE app_id = ? ORDER BY created_at DESC LIMIT ?')
      .all(appId, Math.max(1, Math.min(20, limit))) as unknown as ConfirmedReplyRecord[];
    return rows.map(audit);
  }

  attachCardMessage(draftId: string, appId: string, messageId: string): void {
    if (!VALID_ID.test(messageId)) return;
    this.store.db.prepare("UPDATE lark_confirmed_replies SET card_message_id = ?, updated_at = ? WHERE draft_id = ? AND app_id = ? AND card_message_id = ''")
      .run(messageId, new Date().toISOString(), draftId, appId);
  }

  /** Only an untouched pending/failed draft may be revised. The card callback carries the old hash. */
  updateText(draftId: string, appId: string, text: unknown): ConfirmedReplyRecord | null {
    if (typeof text !== 'string' || CONTROL_CHARS.test(text)) throw new HttpError(400, 'invalid draft text');
    const maxChars = this.settings().maxDraftChars;
    if ([...text].length > maxChars) throw new HttpError(400, 'draft text is too long');
    const clean = text.trim();
    if (!clean) throw new HttpError(400, 'draft text is empty');
    const now = new Date().toISOString();
    const result = this.store.db.prepare(`UPDATE lark_confirmed_replies
      SET draft_text = ?, text_hash = ?, updated_at = ?
      WHERE draft_id = ? AND app_id = ? AND status IN ('pending', 'failed')`).run(
      clean, hashDraftText(clean), now, draftId, appId,
    );
    return Number(result.changes) === 1 ? this.get(draftId, appId) : null;
  }

  claim(draftId: string, appId: string, textHash?: string): ConfirmedReplyRecord | null {
    this.expire();
    return this.store.claimConfirmedReply(draftId, appId, textHash);
  }

  cancel(draftId: string, appId: string): ConfirmedReplyRecord | null {
    this.expire();
    const now = new Date().toISOString();
    this.store.db.prepare(`UPDATE lark_confirmed_replies SET status = 'cancelled', error_code = NULL, updated_at = ?
      WHERE draft_id = ? AND app_id = ? AND status IN ('pending', 'failed')`).run(now, draftId, appId);
    return this.get(draftId, appId);
  }

  markSent(draftId: string, appId: string, messageId: string | null): void {
    this.store.db.prepare(`UPDATE lark_confirmed_replies SET status = 'sent', sent_message_id = ?, error_code = NULL, updated_at = ?
      WHERE draft_id = ? AND app_id = ? AND status = 'sending'`)
      .run(messageId, new Date().toISOString(), draftId, appId);
  }

  markFailed(draftId: string, appId: string, code: ConfirmedReplyFailureCode): void {
    this.store.db.prepare(`UPDATE lark_confirmed_replies SET status = 'failed', error_code = ?, updated_at = ?
      WHERE draft_id = ? AND app_id = ? AND status = 'sending'`)
      .run(code, new Date().toISOString(), draftId, appId);
  }

  markUncertain(draftId: string, appId: string, code: ConfirmedReplyErrorCode): void {
    const safe = ALLOWED_ERROR_CODES.has(code) ? code : 'invalid_response';
    this.store.db.prepare(`UPDATE lark_confirmed_replies SET status = 'uncertain', error_code = ?, updated_at = ?
      WHERE draft_id = ? AND app_id = ? AND status = 'sending'`)
      .run(safe, new Date().toISOString(), draftId, appId);
  }

  /** Execute an already atomically claimed draft. Never calls a chat-platform Bot send API. */
  async execute(row: ConfirmedReplyRecord): Promise<{ status: 'sent' | 'failed' | 'uncertain'; code?: ConfirmedReplyErrorCode; messageId?: string | null }> {
    const settings = this.settings();
    const payload = {
      version: 1,
      idempotencyKey: `confirmed-reply:${row.draft_id}`,
      chatId: row.source_chat_id,
      replyToMessageId: row.reply_to_message_id,
      threadId: row.source_thread_id,
      text: row.draft_text,
    };
    const input = JSON.stringify(payload);
    const timeoutMs = settings.timeoutSeconds * 1000;
    try {
      let run: ExecutorRun;
      if (settings.executor === 'local') {
        run = this.localExec
          ? await this.localExec(settings.command, { input, timeoutMs })
          : await runLocal(settings.command, input, timeoutMs);
      } else {
        if (!settings.hostId) {
          this.markFailed(row.draft_id, row.app_id, 'invalid_target');
          return { status: 'failed', code: 'invalid_target' };
        }
        if (!this.hostRegistry && !this.remoteExec) {
          this.markFailed(row.draft_id, row.app_id, 'invalid_target');
          return { status: 'failed', code: 'invalid_target' };
        }
        if (this.hostRegistry) {
          const host = this.hostRegistry.list().find(item => item.id === settings.hostId);
          if (!host) {
            this.markFailed(row.draft_id, row.app_id, 'invalid_target');
            return { status: 'failed', code: 'invalid_target' };
          }
          if (host.status !== 'online') {
            this.markFailed(row.draft_id, row.app_id, 'offline');
            return { status: 'failed', code: 'offline' };
          }
        }
        try {
          run = this.remoteExec
            ? await this.remoteExec(settings.command, { input, timeoutMs })
            : await this.hostRegistry!.exec(settings.hostId, settings.command, { input, timeoutMs, maxBytes: 1024 * 1024 });
        } catch (error) {
          const explicit = object(error);
          const details = object(explicit.details);
          const code = String(explicit.code ?? details.code ?? '');
          if (explicit.sent === false && ALLOWED_FAILURE_CODES.has(code as ConfirmedReplyFailureCode)) {
            const failure = code as ConfirmedReplyFailureCode;
            this.markFailed(row.draft_id, row.app_id, failure);
            return { status: 'failed', code: failure };
          }
          if (isPreflightOffline(error)) {
            const failure: ConfirmedReplyFailureCode = /not found|invalid_target/.test(error instanceof Error ? error.message : '') ? 'invalid_target' : 'offline';
            this.markFailed(row.draft_id, row.app_id, failure);
            return { status: 'failed', code: failure };
          }
          this.markUncertain(row.draft_id, row.app_id, 'connection_lost');
          return { status: 'uncertain', code: 'connection_lost' };
        }
      }

      if (run.timedOut) {
        this.markUncertain(row.draft_id, row.app_id, 'timeout');
        return { status: 'uncertain', code: 'timeout' };
      }
      if (run.spawnError) {
        const definitelyNotStarted = run.spawnError === 'invalid_target'
          || (SPAWN_NOT_STARTED_CODES.has(run.spawnError) && run.stdout.length === 0 && run.stderr.length === 0);
        if (definitelyNotStarted) {
          const failure: ConfirmedReplyFailureCode = run.spawnError === 'invalid_target' ? 'invalid_target' : 'offline';
          this.markFailed(row.draft_id, row.app_id, failure);
          return { status: 'failed', code: failure };
        }
        // MAXBUFFER, IPC/socket errors and unknown process errors can happen after the sender
        // acted. Only a whitelisted exec failure with no output proves that nothing was sent.
        this.markUncertain(row.draft_id, row.app_id, 'process_error');
        return { status: 'uncertain', code: 'process_error' };
      }
      let output: unknown;
      try { output = JSON.parse(run.stdout.toString('utf8').trim()); }
      catch {
        this.markUncertain(row.draft_id, row.app_id, 'non_json');
        return { status: 'uncertain', code: 'non_json' };
      }
      const result = object(output);
      if (run.code === 0 && result.ok === true && result.sent !== false) {
        const messageId = typeof result.messageId === 'string' && VALID_ID.test(result.messageId) ? result.messageId : null;
        this.markSent(row.draft_id, row.app_id, messageId);
        return { status: 'sent', messageId };
      }
      if (result.ok === false && result.sent === false
        && ALLOWED_FAILURE_CODES.has(result.code as ConfirmedReplyFailureCode)) {
        const code = result.code as ConfirmedReplyFailureCode;
        this.markFailed(row.draft_id, row.app_id, code);
        return { status: 'failed', code };
      }
      this.markUncertain(row.draft_id, row.app_id, 'invalid_response');
      return { status: 'uncertain', code: 'invalid_response' };
    } catch {
      this.markUncertain(row.draft_id, row.app_id, 'invalid_response');
      return { status: 'uncertain', code: 'invalid_response' };
    }
  }
}

function targetLabel(row: ConfirmedReplyRecord): string {
  return row.source_chat_name || row.source_chat_id;
}

function buttons(row: ConfirmedReplyRecord): CardElement {
  const value = { a: 'cr_confirm', id: row.draft_id, rev: row.text_hash };
  return {
    tag: 'column_set',
    flex_mode: 'flow',
    horizontal_spacing: '8px',
    columns: [
      { tag: 'column', width: 'auto', elements: [callbackButton('确认以我身份回原群', 'danger', value)] },
      { tag: 'column', width: 'auto', elements: [callbackButton('不发送', 'default', { a: 'cr_cancel', id: row.draft_id, rev: row.text_hash })] },
    ],
  };
}

function draftMarkdown(row: ConfirmedReplyRecord): string {
  return `**拟发正文**\n${escapeMarkdown(row.draft_text)}`;
}

/** Append the explicit-send section without changing the research conclusion above it. */
export function withConfirmedReplyControls(card: BuiltCard, row: ConfirmedReplyRecord): BuiltCard {
  const raw = JSON.parse(JSON.stringify(card.raw)) as Record<string, unknown>;
  const body = raw.body && typeof raw.body === 'object' ? raw.body as Record<string, unknown> : null;
  if (!body || !Array.isArray(body.elements)) return card;
  body.elements.push(
    { tag: 'hr' },
    {
      tag: 'markdown',
      content: `**对外操作：以你本人身份回复原群**\n目标：${escapeMarkdownSafe(targetLabel(row))}\n\n${draftMarkdown(row)}`,
    },
    {
      tag: 'markdown',
      text_size: 'notation',
      content: "<font color='grey'>只有你本人点击下方按钮才会执行；不会自动发送，也不会改用机器人发到原群。</font>",
    },
    buttons(row),
  );
  return { raw, json: JSON.stringify(raw), fallback: card.fallback };
}

export function confirmedReplyStatusCard(
  row: ConfirmedReplyRecord,
  nowMsOrOpenUrl: number | string = Date.now(),
  openUrlOrNowMs: number | string = '',
): BuiltCard {
  // Keep the original (row, nowMs) call shape while allowing (row, openUrl[, nowMs]).
  const nowMs = typeof nowMsOrOpenUrl === 'number'
    ? nowMsOrOpenUrl
    : typeof openUrlOrNowMs === 'number' ? openUrlOrNowMs : Date.now();
  const openUrl = typeof nowMsOrOpenUrl === 'string' ? nowMsOrOpenUrl : String(openUrlOrNowMs || '');
  const terminal = row.status === 'sent' || row.status === 'cancelled' || row.status === 'uncertain';
  const color = row.status === 'failed' ? 'red' : terminal ? 'grey' : 'blue';
  const heading = row.status === 'sent'
    ? `已回复原群（${localTime(Date.parse(row.updated_at) || nowMs, nowMs)}）`
    : row.status === 'cancelled' ? '已取消回发'
      : row.status === 'uncertain' ? '发送结果不确定，已锁定防重发'
        : row.status === 'failed' ? '发送前未完成，可以修正后重试'
          : row.status === 'sending' ? '正在以你的身份回发' : '等待你确认回发';
  const detail = row.status === 'uncertain'
    ? '超时、连接中断或执行器返回无法确认是否发出。为避免重复发到同事群，此草稿已永久锁定；请先回原群核查，不要重试。'
    : row.status === 'failed'
      ? `安全错误码：${row.error_code || 'offline'}。确认原群未收到后可重试；系统不会改用机器人发送。`
      : row.status === 'sent' ? '执行器已明确确认发送成功。'
        : row.status === 'cancelled' ? '本条拟发正文不会执行。'
          : row.status === 'sending' ? '正在等待本机或远端执行器返回，请勿重复点击。'
            : '请核对目标和正文。';
  const card = new CardBuilder('调研结果 · 回发确认', color)
    .markdown(`**${escapeMarkdown(heading)}**\n${escapeMarkdown(detail)}`)
    .markdown(`目标：${escapeMarkdownSafe(targetLabel(row))}\n\n${draftMarkdown(row)}`)
    .meta(localTime(Date.parse(row.updated_at) || nowMs, nowMs));
  if (row.status === 'failed') {
    card.append({
      tag: 'column_set',
      flex_mode: 'flow',
      horizontal_spacing: '8px',
      columns: [
        { tag: 'column', width: 'auto', elements: [callbackButton('重试以我身份回原群', 'danger', { a: 'cr_confirm', id: row.draft_id, rev: row.text_hash })] },
        { tag: 'column', width: 'auto', elements: [callbackButton('不发送', 'default', { a: 'cr_cancel', id: row.draft_id, rev: row.text_hash })] },
      ],
    });
  }
  card.appendToLinks(pageButton('打开会话', openUrl, 'default'));
  const fallback = [`[Calli] ${heading}`, ...(openUrl ? [`打开：${openUrl}`] : [])].join('\n');
  const built = card.build(fallback, openUrl);
  return built;
}
