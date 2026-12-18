import { gzipSync } from 'node:zlib';
import WebSocket from 'ws';
import { FRAME_CONTROL, FRAME_DATA, headerInt, headerValue, marshalFrame, unmarshalFrame, type Frame } from './frame.js';

const FEISHU_OPEN = 'https://open.feishu.cn';
const LARK_OPEN = 'https://open.larksuite.com';
const FEISHU_ACCOUNTS = 'https://accounts.feishu.cn';
const LARK_ACCOUNTS = 'https://accounts.larksuite.com';

const CODE_RATE_LIMITED = 99991400;
const CODE_CHAT_RATE_LIMITED = 230020;
const TOKEN_GONE_CODES = new Set([99991663, 99991664, 99991668, 99991669]);
const MESSAGE_GONE_CODES = new Set([230011, 230110]);
const CARD_REFUSED_CODES = new Set([230001, 230025, 230099, 200340, 200621]);

const CONFIGURE_SCOPES = ['im:message:send_as_bot', 'contact:user.base:readonly'];
const REGISTER_SCOPES = ['im:message', 'im:message.p2p_msg:readonly', ...CONFIGURE_SCOPES];
const CONFIGURE_EVENTS = [
  'im.message.receive_v1',
  'card.action.trigger',
  'p2p_chat_create',
  'im.chat.access_event.bot_p2p_chat_entered_v1',
];

export function resolveDomain(domain: string): string {
  const trimmed = domain.trim().replace(/\/+$/, '');
  if (!trimmed || trimmed === 'feishu') return FEISHU_OPEN;
  if (trimmed === 'lark') return LARK_OPEN;
  return trimmed;
}

export function resolveAccountsHost(domain: string): string {
  const trimmed = domain.trim().replace(/\/+$/, '');
  if (!trimmed || trimmed === 'feishu') return FEISHU_ACCOUNTS;
  if (trimmed === 'lark') return LARK_ACCOUNTS;
  return trimmed;
}

export function consoleUrlForDomain(domain: string): string {
  const resolved = resolveDomain(domain);
  if (resolved === FEISHU_OPEN) return `${FEISHU_OPEN}/app`;
  if (resolved === LARK_OPEN) return `${LARK_OPEN}/app`;
  return '';
}

export class LarkApiError extends Error {
  constructor(
    readonly op: string,
    readonly code: number,
    readonly apiMessage: string,
    readonly httpStatus = 200,
  ) {
    super(`feishu ${op}: ${code ? `${code} ${apiMessage}` : `HTTP ${httpStatus}`}`.trim());
    this.name = 'LarkApiError';
  }
}

export function isRateLimited(err: unknown): boolean {
  if (!(err instanceof LarkApiError)) return false;
  return err.httpStatus === 429 || err.code === CODE_RATE_LIMITED || err.code === CODE_CHAT_RATE_LIMITED;
}

export function isMessageGone(err: unknown): boolean {
  return err instanceof LarkApiError && MESSAGE_GONE_CODES.has(err.code);
}

export function isCardRefused(err: unknown): boolean {
  return err instanceof LarkApiError && CARD_REFUSED_CODES.has(err.code);
}

export interface BotInfo {
  openId: string;
  appName: string;
}

export interface SentMessage {
  messageId: string;
  chatId: string;
}

/** Pulls the first valid message_id out of a lark-cli JSON response envelope. */
export function extractSentMessageId(output: string): string | null {
  let value: unknown;
  try { value = JSON.parse(output); } catch { return null; }
  const walk = (v: unknown, depth: number): string | null => {
    if (depth > 4 || !v || typeof v !== 'object' || Array.isArray(v)) return null;
    const row = v as Record<string, unknown>;
    if (typeof row.message_id === 'string' && /^om_[\w-]+$/.test(row.message_id)) return row.message_id;
    for (const child of Object.values(row)) {
      const found = walk(child, depth + 1);
      if (found) return found;
    }
    return null;
  };
  return walk(value, 0);
}

export interface AutoConfigureReport {
  skipped: boolean;
  configured: boolean;
  published: boolean;
  issue: string | null;
}

export interface LarkClientOptions {
  timeoutMs?: number;
  retryBackoffMs?: number[];
  fetchImpl?: typeof fetch;
  /** Optional override for developer console URL (used by tests with local mock servers). */
  consoleUrl?: string;
}

function retryWaitMs(headers: Headers, status: number, code: number): number {
  let wait = 0;
  const retryAfter = headers.get('retry-after')?.trim();
  if (retryAfter) {
    const secs = Number(retryAfter);
    if (Number.isFinite(secs) && secs >= 0) wait = Math.max(wait, secs * 1000);
    else {
      const parsed = Date.parse(retryAfter);
      if (Number.isFinite(parsed) && parsed > Date.now()) wait = Math.max(wait, parsed - Date.now());
    }
  }
  if (status === 429 || code === CODE_RATE_LIMITED) {
    const reset = Number(headers.get('x-ogw-ratelimit-reset')?.trim() ?? '');
    if (Number.isFinite(reset) && reset > 0) wait = Math.max(wait, reset * 1000);
  }
  if (code === CODE_CHAT_RATE_LIMITED) {
    wait = Math.max(wait, 1000);
  }
  return wait;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(signal.reason ?? new Error('aborted')); return; }
    const onAbort = () => { clearTimeout(timer); reject(signal?.reason ?? new Error('aborted')); };
    const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, ms);
    timer.unref?.();
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/** Native Feishu / Lark Open Platform REST client with automatic tenant-token refresh and rate-limit retries. */
export class LarkClient {
  readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly retryBackoffMs: number[];
  private readonly fetchImpl: typeof fetch;
  private readonly consoleUrlOverride?: string;
  private token = '';
  private tokenExpiresAt = 0;
  private tokenFlight: Promise<string> | null = null;
  private tokenGeneration = 0;

  constructor(
    readonly appId: string,
    readonly appSecret: string,
    readonly domain = 'feishu',
    options: LarkClientOptions = {},
  ) {
    this.baseUrl = resolveDomain(domain);
    this.timeoutMs = options.timeoutMs ?? 20_000;
    this.retryBackoffMs = options.retryBackoffMs ?? [200, 500];
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.consoleUrlOverride = options.consoleUrl;
  }

  private async tenantToken(fresh = false, signal?: AbortSignal): Promise<string> {
    let waited = false;
    let gen = 0;
    while (true) {
      if (signal?.aborted) throw signal.reason ?? new Error('aborted');
      if (waited) fresh = this.tokenGeneration === gen;
      if (this.tokenFlight) {
        waited = true;
        gen = this.tokenGeneration;
        try { await this.tokenFlight; } catch { /* retry with fresh fetch */ }
        continue;
      }
      if (!fresh && this.token && Date.now() < this.tokenExpiresAt) {
        return this.token;
      }
      const flight = this.fetchTenantToken(signal);
      this.tokenFlight = flight;
      try {
        return await flight;
      } finally {
        if (this.tokenFlight === flight) this.tokenFlight = null;
      }
    }
  }

  private async fetchTenantToken(signal?: AbortSignal): Promise<string> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error('timeout')), this.timeoutMs);
    timer.unref?.();
    const onOuter = () => controller.abort(signal?.reason);
    signal?.addEventListener('abort', onOuter, { once: true });
    try {
      const resp = await this.fetchImpl(`${this.baseUrl}/open-apis/auth/v3/tenant_access_token/internal`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
        body: JSON.stringify({ app_id: this.appId, app_secret: this.appSecret }),
        signal: controller.signal,
      });
      const json = await resp.json() as { code?: number; msg?: string; tenant_access_token?: string; expire?: number };
      if ((json.code ?? 0) !== 0 || !json.tenant_access_token) {
        throw new LarkApiError('token', json.code ?? 0, json.msg ?? 'token failed', resp.status);
      }
      const ttlSeconds = Math.max((json.expire ?? 7200) - 300, 60);
      this.token = json.tenant_access_token;
      this.tokenExpiresAt = Date.now() + ttlSeconds * 1000;
      this.tokenGeneration++;
      return this.token;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onOuter);
    }
  }

  private async request<T>(
    op: string,
    method: string,
    path: string,
    body?: Record<string, unknown>,
    opts: { idempotent?: boolean; signal?: AbortSignal } = {},
  ): Promise<T> {
    const idempotent = opts.idempotent ?? method !== 'POST';
    let refreshed = false;
    let forcedFresh = false;
    let waits = 0;
    let lastError: unknown;

    for (let attempt = 0; attempt < 3; attempt++) {
      let tok: string;
      try {
        tok = await this.tenantToken(forcedFresh, opts.signal);
        forcedFresh = false;
      } catch (err) {
        lastError = err;
        if (!idempotent || waits >= this.retryBackoffMs.length) throw err;
        await sleep(this.retryBackoffMs[waits++], opts.signal);
        continue;
      }

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(new Error('timeout')), this.timeoutMs);
      timer.unref?.();
      const onOuter = () => controller.abort(opts.signal?.reason);
      opts.signal?.addEventListener('abort', onOuter, { once: true });

      let retry = false;
      let waitMs = 0;
      try {
        const resp = await this.fetchImpl(`${this.baseUrl}${path}`, {
          method,
          headers: {
            Authorization: `Bearer ${tok}`,
            ...(body ? { 'Content-Type': 'application/json; charset=utf-8' } : {}),
          },
          ...(body ? { body: JSON.stringify(body) } : {}),
          signal: controller.signal,
        });
        const text = await resp.text();
        let parsed: { code?: number; msg?: string; data?: T } & Record<string, unknown> = {};
        let parseOk = true;
        try {
          parsed = text ? JSON.parse(text) : {};
        } catch {
          parseOk = false;
        }
        const code = typeof parsed.code === 'number' ? parsed.code : 0;
        waitMs = retryWaitMs(resp.headers, resp.status, code);

        if (!parseOk) {
          lastError = new LarkApiError(op, 0, 'invalid_json', resp.status);
          retry = resp.status === 429 || resp.status >= 500;
        } else if (resp.status === 429 || resp.status >= 500) {
          lastError = new LarkApiError(op, code, parsed.msg ?? '', resp.status);
          retry = true;
        } else if (code !== 0) {
          if (TOKEN_GONE_CODES.has(code) && !refreshed && attempt + 1 < 3) {
            refreshed = true;
            forcedFresh = true;
            continue;
          }
          lastError = new LarkApiError(op, code, parsed.msg ?? '', resp.status);
          retry = code === CODE_RATE_LIMITED || (code === CODE_CHAT_RATE_LIMITED && method === 'POST');
        } else if (resp.status < 200 || resp.status >= 300) {
          lastError = new LarkApiError(op, 0, parsed.msg ?? '', resp.status);
        } else {
          return (parsed.data !== undefined && parsed.data !== null ? parsed.data : parsed) as T;
        }
      } catch (err) {
        if (opts.signal?.aborted) throw err;
        lastError = err;
        retry = true;
      } finally {
        clearTimeout(timer);
        opts.signal?.removeEventListener('abort', onOuter);
      }

      if (!idempotent || !retry || waits >= this.retryBackoffMs.length || waitMs > 60_000) {
        throw lastError;
      }
      const base = this.retryBackoffMs[waits++];
      const delay = method === 'PATCH' ? base : Math.max(base, waitMs);
      await sleep(delay, opts.signal);
    }
    throw lastError;
  }

  async botInfo(signal?: AbortSignal): Promise<BotInfo> {
    const res = await this.request<{ bot?: { open_id?: string; app_name?: string } }>(
      'bot_info',
      'GET',
      '/open-apis/bot/v3/info',
      undefined,
      { signal },
    );
    return {
      openId: res.bot?.open_id ?? '',
      appName: res.bot?.app_name ?? '',
    };
  }

  async sendMessage(
    idType: 'open_id' | 'chat_id',
    receiveId: string,
    msgType: 'interactive' | 'text' | 'post',
    content: string,
    uuid?: string,
    signal?: AbortSignal,
  ): Promise<SentMessage> {
    const body: Record<string, unknown> = {
      receive_id: receiveId,
      msg_type: msgType,
      content,
      ...(uuid ? { uuid: uuid.slice(0, 50) } : {}),
    };
    const res = await this.request<{ message_id?: string; chat_id?: string }>(
      'send',
      'POST',
      `/open-apis/im/v1/messages?receive_id_type=${encodeURIComponent(idType)}`,
      body,
      { idempotent: Boolean(uuid), signal },
    );
    return { messageId: res.message_id ?? '', chatId: res.chat_id ?? '' };
  }

  async replyMessage(
    messageId: string,
    msgType: 'interactive' | 'text' | 'post',
    content: string,
    uuid?: string,
    inThread = false,
    signal?: AbortSignal,
  ): Promise<SentMessage> {
    const body: Record<string, unknown> = {
      msg_type: msgType,
      content,
      ...(uuid ? { uuid: uuid.slice(0, 50) } : {}),
      ...(inThread ? { reply_in_thread: true } : {}),
    };
    const res = await this.request<{ message_id?: string; chat_id?: string }>(
      'reply',
      'POST',
      `/open-apis/im/v1/messages/${encodeURIComponent(messageId)}/reply`,
      body,
      { idempotent: Boolean(uuid), signal },
    );
    return { messageId: res.message_id ?? '', chatId: res.chat_id ?? '' };
  }

  async updateCard(messageId: string, cardJson: string, signal?: AbortSignal): Promise<void> {
    await this.request(
      'update_card',
      'PATCH',
      `/open-apis/im/v1/messages/${encodeURIComponent(messageId)}`,
      { content: cardJson },
      { idempotent: true, signal },
    );
  }

  async react(messageId: string, emojiType: string, signal?: AbortSignal): Promise<void> {
    await this.request(
      'react',
      'POST',
      `/open-apis/im/v1/messages/${encodeURIComponent(messageId)}/reactions`,
      { reaction_type: { emoji_type: emojiType } },
      { idempotent: false, signal },
    );
  }

  /**
   * Best-effort Open Platform auto-configuration: grants send/contact scopes, enables WebSocket
   * event & card callback subscription, and publishes a version. Never blocks binding if the app
   * lacks `application:application:patch`.
   */
  async autoConfigure(signal?: AbortSignal): Promise<AutoConfigureReport> {
    if (!this.appId || !(this.consoleUrlOverride || consoleUrlForDomain(this.domain))) {
      return { skipped: true, configured: false, published: false, issue: null };
    }
    try {
      await this.request(
        'configure',
        'PATCH',
        `/open-apis/application/v7/applications/${encodeURIComponent(this.appId)}/config`,
        {
          scope: {
            add_scopes: CONFIGURE_SCOPES.map((scope_name) => ({ scope_name, token_type: 'tenant' })),
          },
          event: {
            subscription_type: 'websocket',
            add_events: CONFIGURE_EVENTS,
          },
        },
        { idempotent: true, signal },
      );
    } catch (err) {
      return { skipped: false, configured: false, published: false, issue: configureIssue(err) };
    }
    try {
      await this.request(
        'publish',
        'POST',
        `/open-apis/application/v7/applications/${encodeURIComponent(this.appId)}/publish`,
        { remark: 'Calli bot', changelog: 'Permissions, events and long-connection subscription for Calli notifications' },
        { idempotent: false, signal },
      );
      return { skipped: false, configured: true, published: true, issue: null };
    } catch (err) {
      if (err instanceof LarkApiError && err.code === 210302) {
        return { skipped: false, configured: true, published: true, issue: null };
      }
      return { skipped: false, configured: true, published: false, issue: configureIssue(err) };
    }
  }
}

function configureIssue(err: unknown): string {
  if (!(err instanceof LarkApiError)) return 'unreachable';
  switch (err.code) {
    case 210041: return 'bot_capability_missing';
    case 210001:
    case 210036: return 'not_self_built';
    case 230002:
    case 230003:
    case 99991672:
    case 99991676: return 'patch_scope_missing';
    default: return `api_${err.code || err.httpStatus}`;
  }
}

// --- Device-code one-click QR app registration (Feishu accounts site) ---

export interface RegisterChallenge {
  deviceCode: string;
  url: string;
  expiresIn: number;
  interval: number;
}

export interface RegisterPollResult {
  status: 'pending' | 'slow_down' | 'done' | 'expired' | 'denied' | 'failed';
  appId: string;
  appSecret: string;
  openId: string;
  brand: string;
  error: string;
}

function encodeAddons(payload: Record<string, unknown>): string {
  const gz = gzipSync(Buffer.from(JSON.stringify(payload), 'utf8'));
  return gz.toString('base64url');
}

function decorateRegistrationUrl(raw: string, appName: string): string {
  const u = new URL(raw);
  if (!u.searchParams.get('from')) u.searchParams.set('from', 'sdk');
  if (!u.searchParams.get('tp')) u.searchParams.set('tp', 'sdk');
  if (!u.searchParams.get('name') && appName) u.searchParams.set('name', appName);
  if (!u.searchParams.get('addons')) {
    u.searchParams.set('addons', encodeAddons({
      scopes: { tenant: REGISTER_SCOPES },
      callbacks: { items: ['card.action.trigger'] },
    }));
  }
  return u.toString();
}

export class LarkRegistrar {
  private readonly fetchImpl: typeof fetch;
  private readonly hostOverride?: string;
  private readonly timeoutMs: number;

  constructor(options: { fetchImpl?: typeof fetch; accountsHost?: string; timeoutMs?: number } = {}) {
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.hostOverride = options.accountsHost;
    this.timeoutMs = options.timeoutMs ?? 20_000;
  }

  private endpoint(domain: string): string {
    const base = (this.hostOverride ?? resolveAccountsHost(domain)).replace(/\/+$/, '');
    return `${base}/oauth/v1/app/registration`;
  }

  private async postForm<T>(domain: string, fields: Record<string, string>, signal?: AbortSignal): Promise<T> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error('timeout')), this.timeoutMs);
    timer.unref?.();
    const onOuter = () => controller.abort(signal?.reason);
    signal?.addEventListener('abort', onOuter, { once: true });
    try {
      const resp = await this.fetchImpl(this.endpoint(domain), {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams(fields).toString(),
        signal: controller.signal,
      });
      return await resp.json() as T;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onOuter);
    }
  }

  async begin(domain: string, appName = 'Calli', signal?: AbortSignal): Promise<RegisterChallenge> {
    const out = await this.postForm<{
      device_code?: string;
      user_code?: string;
      verification_uri?: string;
      verification_uri_complete?: string;
      expire_in?: number;
      expires_in?: number;
      interval?: number;
      error?: string;
      error_description?: string;
    }>(domain, {
      action: 'begin',
      archetype: 'PersonalAgent',
      auth_method: 'client_secret',
      request_user_info: 'open_id tenant_brand',
    }, signal);
    if (out.error) throw new Error(out.error_description || out.error);
    let raw = (out.verification_uri_complete ?? '').trim();
    if (!raw && out.verification_uri && out.user_code) {
      raw = `${out.verification_uri.replace(/\/+$/, '')}?user_code=${encodeURIComponent(out.user_code)}`;
    }
    const deviceCode = (out.device_code ?? '').trim();
    if (!deviceCode || !raw) throw new Error('registration_missing_challenge');
    return {
      deviceCode,
      url: decorateRegistrationUrl(raw, appName),
      expiresIn: (out.expire_in && out.expire_in > 0 ? out.expire_in : out.expires_in) || 600,
      interval: Math.max(out.interval ?? 5, 1),
    };
  }

  async poll(domain: string, deviceCode: string, signal?: AbortSignal): Promise<RegisterPollResult> {
    const out = await this.postForm<{
      client_id?: string;
      client_secret?: string;
      error?: string;
      error_description?: string;
      user_info?: { open_id?: string; tenant_brand?: string };
    }>(domain, { action: 'poll', device_code: deviceCode }, signal);

    const appId = (out.client_id ?? '').trim();
    const appSecret = (out.client_secret ?? '').trim();
    const openId = (out.user_info?.open_id ?? '').trim();
    const brand = (out.user_info?.tenant_brand ?? '').trim();
    const errText = out.error_description ?? out.error ?? '';

    switch (out.error ?? '') {
      case '':
        return {
          status: appId && appSecret && openId ? 'done' : 'pending',
          appId,
          appSecret,
          openId,
          brand,
          error: '',
        };
      case 'authorization_pending':
        return { status: 'pending', appId, appSecret, openId, brand, error: '' };
      case 'slow_down':
        return { status: 'slow_down', appId, appSecret, openId, brand, error: '' };
      case 'expired_token':
        return { status: 'expired', appId, appSecret, openId, brand, error: errText || 'expired' };
      case 'access_denied':
        return { status: 'denied', appId, appSecret, openId, brand, error: errText || 'denied' };
      default:
        return { status: 'failed', appId, appSecret, openId, brand, error: errText || 'registration_failed' };
    }
  }
}

// --- WebSocket Long Connection (events + 3s inline card callbacks) ---

export interface CardCallbackResponse {
  toast?: { type: 'info' | 'success' | 'warning' | 'error'; content: string };
  card?: { type: 'raw'; data: Record<string, unknown> };
}

export interface LongConnState {
  connected: boolean;
  error: string | null;
  lastEventAt: string | null;
}

export interface LongConnOptions {
  handshakeTimeoutMs?: number;
  minBackoffMs?: number;
  maxBackoffMs?: number;
  cardTimeoutMs?: number;
  fetchImpl?: typeof fetch;
  onStateChange?: (state: LongConnState) => void;
  onEvent: (payload: Record<string, unknown>) => Promise<void> | void;
  onCard: (payload: Record<string, unknown>) => Promise<CardCallbackResponse | null> | CardCallbackResponse | null;
}

interface WsClientConfig {
  PingInterval?: number;
  ReconnectInterval?: number;
}

const DEFAULT_PING_MS = 120_000;
const PONG_GRACE_MS = 5_000;
const PARTS_TTL_MS = 10_000;

/**
 * Maintains the Feishu Open Platform WebSocket long connection.
 * Handles handshake timeout, ping/pong keepalive, fragmented frame reassembly, sequential
 * event dispatch, inline 3-second card callback replies, and jittered reconnect backoff.
 */
export class LarkLongConn {
  private readonly handshakeTimeoutMs: number;
  private readonly minBackoffMs: number;
  private readonly maxBackoffMs: number;
  private readonly cardTimeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  private pingMs = DEFAULT_PING_MS;
  private ws: WebSocket | null = null;
  private stopped = false;
  private running = false;
  private readonly abort = new AbortController();
  private readonly parts = new Map<string, { bufs: Array<Uint8Array | undefined>; at: number }>();
  private eventChain: Promise<void> = Promise.resolve();
  private state: LongConnState = { connected: false, error: null, lastEventAt: null };

  constructor(
    private readonly client: LarkClient,
    private readonly options: LongConnOptions,
  ) {
    this.handshakeTimeoutMs = options.handshakeTimeoutMs ?? 15_000;
    this.minBackoffMs = options.minBackoffMs ?? 2_000;
    this.maxBackoffMs = options.maxBackoffMs ?? 60_000;
    this.cardTimeoutMs = options.cardTimeoutMs ?? 2_800;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
  }

  getState(): LongConnState {
    return { ...this.state };
  }

  private setState(patch: Partial<LongConnState>): void {
    this.state = { ...this.state, ...patch };
    this.options.onStateChange?.(this.getState());
  }

  start(): void {
    if (this.running || this.stopped) return;
    this.running = true;
    void this.loop();
  }

  stop(): void {
    this.stopped = true;
    this.abort.abort();
    const ws = this.ws;
    this.ws = null;
    if (ws) {
      try { ws.terminate(); } catch { /* ignore */ }
    }
    this.parts.clear();
    this.setState({ connected: false });
  }

  private async loop(): Promise<void> {
    let backoff = this.minBackoffMs;
    while (!this.stopped) {
      const started = Date.now();
      try {
        await this.connectOnce();
      } catch (err) {
        if (this.stopped) break;
        if (Date.now() - started > 60_000) backoff = this.minBackoffMs;
        const msg = err instanceof Error ? err.message : String(err);
        this.setState({ connected: false, error: msg });
      }
      if (this.stopped) break;
      const jitter = Math.floor(Math.random() * Math.min(1000, backoff));
      try {
        await sleep(backoff + jitter, this.abort.signal);
      } catch {
        break;
      }
      backoff = Math.min(backoff * 2, this.maxBackoffMs);
    }
    this.running = false;
  }

  private async fetchEndpoint(): Promise<{ url: string; config?: WsClientConfig }> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error('endpoint_timeout')), this.handshakeTimeoutMs);
    timer.unref?.();
    const onAbort = () => controller.abort();
    this.abort.signal.addEventListener('abort', onAbort, { once: true });
    try {
      const resp = await this.fetchImpl(`${this.client.baseUrl}/callback/ws/endpoint`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', locale: 'zh' },
        body: JSON.stringify({ AppID: this.client.appId, AppSecret: this.client.appSecret }),
        signal: controller.signal,
      });
      const out = await resp.json() as { code?: number; msg?: string; data?: { URL?: string; ClientConfig?: WsClientConfig } };
      if ((out.code ?? 0) !== 0 || !out.data?.URL) {
        throw new LarkApiError('ws_endpoint', out.code ?? 0, out.msg ?? 'missing ws url', resp.status);
      }
      return { url: out.data.URL, config: out.data.ClientConfig };
    } finally {
      clearTimeout(timer);
      this.abort.signal.removeEventListener('abort', onAbort);
    }
  }

  private applyConfig(cfg?: WsClientConfig): void {
    if (cfg?.PingInterval && cfg.PingInterval > 0) {
      this.pingMs = cfg.PingInterval * 1000;
    }
  }

  private async connectOnce(): Promise<void> {
    const { url, config } = await this.fetchEndpoint();
    this.applyConfig(config);
    const parsed = new URL(url);
    if (parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:') {
      throw new Error('ws_endpoint: invalid scheme');
    }
    const service = Number.parseInt(parsed.searchParams.get('service_id') ?? '0', 10) || 0;

    await new Promise<void>((resolve, reject) => {
      if (this.stopped) { resolve(); return; }
      const ws = new WebSocket(url, { handshakeTimeout: this.handshakeTimeoutMs });
      this.ws = ws;
      let opened = false;
      let settled = false;
      let pingTimer: NodeJS.Timeout | null = null;
      let silenceTimer: NodeJS.Timeout | null = null;

      const finish = (err?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(handshakeGuard);
        if (pingTimer) clearInterval(pingTimer);
        if (silenceTimer) clearTimeout(silenceTimer);
        if (this.ws === ws) this.ws = null;
        this.parts.clear();
        if (opened) this.setState({ connected: false });
        if (err) reject(err);
        else resolve();
      };

      // Explicit guard for servers that accept TCP without completing the 101 upgrade.
      const handshakeGuard = setTimeout(() => {
        if (!opened) {
          try { ws.terminate(); } catch { /* ignore */ }
          finish(new Error('ws_handshake_timeout'));
        }
      }, this.handshakeTimeoutMs);
      handshakeGuard.unref?.();

      const armSilence = () => {
        if (silenceTimer) clearTimeout(silenceTimer);
        silenceTimer = setTimeout(() => {
          try { ws.terminate(); } catch { /* ignore */ }
          finish(new Error('ws_silence_timeout'));
        }, this.pingMs * 2 + PONG_GRACE_MS);
        silenceTimer.unref?.();
      };

      const sendPing = () => {
        if (ws.readyState !== WebSocket.OPEN) return;
        const ping: Frame = {
          seqId: 0n,
          logId: 0n,
          service,
          method: FRAME_CONTROL,
          headers: [{ key: 'type', value: 'ping' }],
          payloadEncoding: '',
          payloadType: '',
          logIdNew: '',
        };
        try { ws.send(marshalFrame(ping)); } catch { /* close handler will reconnect */ }
      };

      ws.once('open', () => {
        opened = true;
        clearTimeout(handshakeGuard);
        this.setState({ connected: true, error: null });
        armSilence();
        pingTimer = setInterval(sendPing, this.pingMs);
        pingTimer.unref?.();
      });

      ws.on('message', (data: WebSocket.RawData) => {
        armSilence();
        const bytes = Buffer.isBuffer(data)
          ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
          : Array.isArray(data)
            ? new Uint8Array(Buffer.concat(data))
            : new Uint8Array(data as ArrayBuffer);
        this.onFrame(ws, bytes);
      });

      ws.once('error', (err) => {
        finish(err instanceof Error ? err : new Error(String(err)));
      });

      ws.once('close', (code) => {
        finish(this.stopped ? undefined : new Error(`ws_closed_${code}`));
      });
    });
  }

  private onFrame(ws: WebSocket, bytes: Uint8Array): void {
    let frame: Frame;
    try {
      frame = unmarshalFrame(bytes);
    } catch {
      return;
    }

    if (frame.method === FRAME_CONTROL) {
      if (headerValue(frame, 'type') === 'pong' && frame.payload?.length) {
        try {
          const cfg = JSON.parse(Buffer.from(frame.payload).toString('utf8')) as WsClientConfig;
          this.applyConfig(cfg);
        } catch { /* ignore */ }
      }
      return;
    }

    if (frame.method !== FRAME_DATA) return;

    const payloadBytes = this.reassemble(frame);
    if (!payloadBytes) return;

    let payload: Record<string, unknown>;
    try {
      payload = JSON.parse(Buffer.from(payloadBytes).toString('utf8')) as Record<string, unknown>;
    } catch {
      return;
    }

    this.setState({ lastEventAt: new Date().toISOString() });
    const kind = headerValue(frame, 'type');

    if (kind === 'card') {
      void this.handleCardFrame(ws, frame, payload);
      return;
    }

    // Event frames acknowledge immediately, then execute sequentially to preserve message order.
    this.sendAck(ws, frame, null);
    if (kind === 'event') {
      this.eventChain = this.eventChain
        .catch(() => undefined)
        .then(async () => { await this.options.onEvent(payload); })
        .catch(() => undefined);
    }
  }

  private async handleCardFrame(ws: WebSocket, frame: Frame, payload: Record<string, unknown>): Promise<void> {
    let timer: NodeJS.Timeout | null = null;
    try {
      const response = await Promise.race<CardCallbackResponse | null>([
        Promise.resolve(this.options.onCard(payload)),
        new Promise<CardCallbackResponse | null>((resolve) => {
          timer = setTimeout(() => resolve({ toast: { type: 'info', content: '正在处理…' } }), this.cardTimeoutMs);
          timer.unref?.();
        }),
      ]);
      this.sendAck(ws, frame, response);
    } catch {
      this.sendAck(ws, frame, { toast: { type: 'error', content: '处理失败，请重试' } });
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private sendAck(ws: WebSocket, original: Frame, data: CardCallbackResponse | null): void {
    if (ws.readyState !== WebSocket.OPEN) return;
    const ackObj: Record<string, unknown> = { code: 200 };
    if (data && (data.toast || data.card)) {
      ackObj.data = Buffer.from(JSON.stringify(data), 'utf8').toString('base64');
    }
    const reply: Frame = {
      ...original,
      payload: Buffer.from(JSON.stringify(ackObj), 'utf8'),
    };
    try { ws.send(marshalFrame(reply)); } catch { /* ignore */ }
  }

  private reassemble(frame: Frame): Uint8Array | null {
    const sum = headerInt(frame, 'sum');
    const seq = headerInt(frame, 'seq');
    const msgId = headerValue(frame, 'message_id');
    const payload = frame.payload ?? new Uint8Array();
    if (sum <= 1 || !msgId || seq < 0 || seq >= sum) return payload;

    const now = Date.now();
    for (const [k, entry] of this.parts) {
      if (now - entry.at > PARTS_TTL_MS) this.parts.delete(k);
    }
    let entry = this.parts.get(msgId);
    if (!entry || entry.bufs.length !== sum) {
      entry = { bufs: new Array<Uint8Array | undefined>(sum), at: now };
      this.parts.set(msgId, entry);
    }
    entry.bufs[seq] = payload;
    if (entry.bufs.some((b) => b === undefined)) return null;
    this.parts.delete(msgId);
    return Uint8Array.from(Buffer.concat(entry.bufs as Uint8Array[]));
  }
}
