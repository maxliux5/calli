import { execFile, execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, resolve, sep } from 'node:path';
import type { StoredEvent } from './events.js';
import { HttpError } from './errors.js';
import {
  isNoiseText,
  triageCandidates,
  type GoalSuggestionRisk,
  type GoalTriageMode,
  type TriageCandidate,
} from './goal-loop-triage.js';
import type { Store } from './store.js';
import type { ThreadRecord } from './store.js';

export type { GoalSuggestionRisk, GoalTriageMode } from './goal-loop-triage.js';

function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, Math.max(0, max - 1))}…`;
}

export type GoalLoopStatus = 'planning' | 'active' | 'paused' | 'blocked' | 'done';
export type GoalLoopItemStatus = 'pending' | 'running' | 'done' | 'blocked' | 'skipped';
export type GoalSignalSourceKind = 'trace_rsi' | 'git_repo' | 'feishu_chat' | 'webhook' | 'manual';
export type GoalSuggestionPriority = 'high' | 'medium' | 'low';
export type GoalSuggestionStatus = 'new' | 'adopted' | 'dismissed';

export const GOAL_LOOP_STATUSES: readonly GoalLoopStatus[] = ['planning', 'active', 'paused', 'blocked', 'done'];
export const GOAL_LOOP_ITEM_STATUSES: readonly GoalLoopItemStatus[] = ['pending', 'running', 'done', 'blocked', 'skipped'];
export const GOAL_SIGNAL_SOURCE_KINDS: readonly GoalSignalSourceKind[] = ['trace_rsi', 'git_repo', 'feishu_chat', 'webhook', 'manual'];
export const GOAL_SUGGESTION_PRIORITIES: readonly GoalSuggestionPriority[] = ['high', 'medium', 'low'];
export const GOAL_SUGGESTION_STATUSES: readonly GoalSuggestionStatus[] = ['new', 'adopted', 'dismissed'];

export const DEFAULT_MAX_ROUNDS = 20;
export const DEFAULT_MAX_ITEM_ATTEMPTS = 2;
export const MAX_SOURCES = 20;
export const MAX_SUGGESTIONS = 100;
const MAX_OBJECTIVE_CHARS = 2_000;
const MAX_DONE_WHEN_CHARS = 2_000;
const MAX_ITEMS = 200;
const MAX_TITLE_CHARS = 240;
const MAX_DETAIL_CHARS = 4_000;
const MAX_VERIFY_CMD_CHARS = 1_000;
const MAX_EVIDENCE_CHARS = 2_000;
const MAX_ERROR_CHARS = 1_000;
const MAX_LABEL_CHARS = 120;
const MAX_PATH_CHARS = 512;
const MAX_QUERY_CHARS = 200;
const MAX_NOTE_CHARS = 500;
const MAX_FINGERPRINT_CHARS = 160;
const MAX_ROUNDS_LIMIT = 100;
const MAX_ATTEMPTS_LIMIT = 10;
const DEFAULT_TRACE_RSI_HOURS = 24;
const DEFAULT_GIT_SINCE_DAYS = 7;
const DEFAULT_GIT_MAX_ITEMS = 10;
const MAX_FEISHU_MESSAGES = 40;
const FEISHU_COLLECT_TIMEOUT_MS = 15_000;
const VERIFY_CMD_TIMEOUT_MS = 120_000;
const VERIFY_CMD_MAX_BUFFER = 512 * 1024;
const UNRESOLVED_APPROVAL_MS = 30 * 60_000;
const SAFE_THREAD_ID_RE = /^[a-zA-Z0-9_-]{1,128}$/;
const SAFE_ITEM_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;
const SAFE_CHAT_ID_RE = /^[a-zA-Z0-9_.:-]{1,128}$/;
const GIT_VALUE_COMMIT_RE = /^(feat|fix)(?:\([^)]+\))?!?:\s*(.+)/i;
const COMPACT_ERROR_RE = /compact|compress|压缩/i;
const INDEXED_EVENT_TYPES_SQL = `('turn.started', 'turn.done', 'turn.error', 'turn.interrupted', 'approval.request', 'approval.resolved', 'input.request', 'input.resolved', 'supervision.action')`;
const EXPLICIT_FAILURE_RE = /(?:^|\n)\s*(?:\[GOAL_LOOP_FAILED\]|GOAL_LOOP_STATUS:\s*FAILED|\[进度\]\s*(?:失败|阻塞|blocked|failed))/i;
const CALLI_RESULT_RE = /<calli-result>\s*([\s\S]*?)\s*<\/calli-result>/i;

export interface GoalSignalSourceConfig {
  hours?: number;
  path?: string;
  sinceDays?: number;
  maxItems?: number;
  chatId?: string;
  query?: string;
  note?: string;
}

export interface GoalSignalSource {
  id: string;
  kind: GoalSignalSourceKind;
  label: string;
  enabled: boolean;
  config: GoalSignalSourceConfig;
  lastCollectedAt?: string;
  lastCount?: number;
  lastError?: string;
  createdAt: string;
  updatedAt: string;
}

export interface GoalSuggestion {
  id: string;
  title: string;
  detail: string;
  sourceId: string;
  sourceKind: GoalSignalSourceKind;
  sourceLabel: string;
  evidence: string;
  priority: GoalSuggestionPriority;
  risk?: GoalSuggestionRisk;
  triageNote?: string;
  status: GoalSuggestionStatus;
  fingerprint: string;
  adoptedItemId?: string;
  createdAt: string;
  updatedAt: string;
}

export interface GoalLoopItem {
  id: string;
  title: string;
  detail: string;
  status: GoalLoopItemStatus;
  dependsOn: string[];
  verifyCmd?: string;
  attempts: number;
  workerThreadId?: string;
  evidence?: string;
  lastError?: string;
  updatedAt: string;
}

export interface GoalLoopRecord {
  threadId: string;
  objective: string;
  doneWhen: string;
  status: GoalLoopStatus;
  autoAdvance: boolean;
  maxRounds: number;
  maxItemAttempts: number;
  roundsUsed: number;
  activeItemId: string | null;
  blockedReason?: string;
  items: GoalLoopItem[];
  sources: GoalSignalSource[];
  suggestions: GoalSuggestion[];
  createdAt: string;
  updatedAt: string;
}

export interface CollectSignalsResult {
  collected: number;
  skippedDuplicates: number;
  filteredNoise: number;
  mergedDuplicates: number;
  triageMode: GoalTriageMode;
  errors: Array<{ sourceId: string; error: string }>;
  goalLoop: GoalLoopRecord;
}

export interface FeishuChatMessage {
  id: string;
  text: string;
  sender?: string | null;
  senderType?: string | null;
  msgType?: string | null;
  at?: string | null;
  deleted?: boolean;
}

export type FeishuCollector = (input: {
  chatId: string;
  since?: string;
  query?: string;
  source: GoalSignalSource;
}) => Promise<FeishuChatMessage[]>;

export interface VerifyCommandResult {
  exitCode: number;
  stdout?: string;
  stderr?: string;
  timedOut?: boolean;
}

export type VerifyRunner = (cmd: string, cwd: string) => Promise<VerifyCommandResult>;

export interface GoalLoopOptions {
  feishuCollector?: FeishuCollector;
  verifyRunner?: VerifyRunner;
  triageTimeoutMs?: number;
}

export type GoalLoopAction = 'start' | 'step' | 'pause' | 'resume' | 'clear';

export interface GoalLoopAlertPayload {
  threadId: string;
  objective: string;
  status: 'blocked' | 'done';
  doneCount: number;
  totalCount: number;
  reason?: string | null;
  updatedAt: string;
}

export interface GoalLoopHost {
  getThread(id: string): ThreadRecord;
  subscribe(listener: (ev: StoredEvent) => void): () => void;
  emitGoalLoopUpdated(threadId: string, goalLoop: GoalLoopRecord | null): void;
  askOnce?: (
    agent: string,
    text: string,
    opts?: { model?: string | null; title?: string; timeoutMs?: number; recordPrompt?: boolean },
  ) => Promise<string>;
  listAgents?: () => Promise<Array<{ id: string; available?: boolean; capabilities?: { modelSwitch?: boolean } }>>;
  listModels?: (agent: string) => Promise<Array<{ id: string; label?: string }>>;
  topicSupervision: {
    spawn(owner: string, input: Record<string, unknown>, signal?: AbortSignal): Promise<Record<string, unknown>>;
    dispatchSettings(): { global: { agent: string; model: string | null; effort: string | null } | null; threads: Record<string, { agent: string; model: string | null; effort: string | null }> };
  };
}

function asTrimmedString(value: unknown, maxLen: number, field: string, required = false): string {
  if (value === undefined || value === null) {
    if (required) throw new HttpError(400, `${field} is required`);
    return '';
  }
  if (typeof value !== 'string') throw new HttpError(400, `${field} must be a string`);
  const trimmed = value.trim();
  if (required && !trimmed) throw new HttpError(400, `${field} must not be empty`);
  if (trimmed.length > maxLen) throw new HttpError(400, `${field} exceeds ${maxLen} characters`);
  return trimmed;
}

function asIntInRange(value: unknown, fallback: number, min: number, max: number, field: string): number {
  if (value === undefined || value === null) return fallback;
  const num = typeof value === 'number' ? value : Number(value);
  if (!Number.isInteger(num) || num < min || num > max) {
    throw new HttpError(400, `${field} must be an integer between ${min} and ${max}`);
  }
  return num;
}

function asStringArray(value: unknown, field: string): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new HttpError(400, `${field} must be an array`);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const entry of value) {
    if (typeof entry !== 'string') throw new HttpError(400, `${field} entries must be strings`);
    const id = entry.trim();
    if (!id) continue;
    if (!seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  return out;
}

function assertSafeThreadId(threadId: string): void {
  if (!SAFE_THREAD_ID_RE.test(threadId)) {
    throw new HttpError(400, 'invalid threadId for goal loop mirror');
  }
}

export function goalLoopMirrorPath(dataDir: string, threadId: string): string {
  assertSafeThreadId(threadId);
  const goalsDir = resolve(dataDir, 'goals');
  const target = resolve(goalsDir, `${threadId}.md`);
  if (!target.startsWith(`${goalsDir}${sep}`)) {
    throw new HttpError(400, 'goal loop mirror path escapes goals directory');
  }
  return target;
}

export function renderGoalLoopMarkdown(loop: GoalLoopRecord): string {
  const doneCount = loop.items.filter((i) => i.status === 'done' || i.status === 'skipped').length;
  const lines: string[] = [
    `# Goal Loop (${loop.threadId})`,
    '',
    `- **Objective**: ${loop.objective}`,
    ...(loop.doneWhen ? [`- **Done when**: ${loop.doneWhen}`] : []),
    `- **Status**: ${loop.status}`,
    `- **Progress**: ${doneCount}/${loop.items.length}`,
    `- **Auto advance**: ${loop.autoAdvance ? 'yes' : 'no'}`,
    `- **Rounds**: ${loop.roundsUsed}/${loop.maxRounds}`,
    `- **Max attempts per item**: ${loop.maxItemAttempts}`,
    ...(loop.blockedReason ? [`- **Blocked reason**: ${loop.blockedReason}`] : []),
    `- **Updated at**: ${loop.updatedAt}`,
    '',
    '## Todos',
    '',
  ];
  if (!loop.items.length) {
    lines.push('_No todos yet._');
  } else {
    for (const item of loop.items) {
      const box = item.status === 'done' ? 'x' : item.status === 'skipped' ? '-' : item.status === 'running' ? '~' : item.status === 'blocked' ? '!' : ' ';
      const deps = item.dependsOn.length ? ` (depends on: ${item.dependsOn.join(', ')})` : '';
      lines.push(`- [${box}] **${item.id}** ${item.title} — \`${item.status}\` (attempts: ${item.attempts})${deps}`);
      if (item.detail) lines.push(`  - Detail: ${item.detail.replace(/\n+/g, ' ')}`);
      if (item.verifyCmd) lines.push(`  - Verify: \`${item.verifyCmd}\``);
      if (item.workerThreadId) lines.push(`  - Worker: \`${item.workerThreadId}\``);
      if (item.evidence) lines.push(`  - Evidence: ${item.evidence.replace(/\n+/g, ' ')}`);
      if (item.lastError) lines.push(`  - Last error: ${item.lastError.replace(/\n+/g, ' ')}`);
    }
  }
  if (loop.sources.length) {
    lines.push('', '## Signal Sources', '');
    for (const src of loop.sources) {
      const state = src.enabled ? 'enabled' : 'disabled';
      const stats = [
        src.lastCollectedAt ? `last: ${src.lastCollectedAt}` : '',
        src.lastCount !== undefined ? `added: ${src.lastCount}` : '',
        src.lastError ? `error: ${src.lastError.replace(/\n+/g, ' ')}` : '',
      ].filter(Boolean).join(', ');
      lines.push(`- **${src.id}** \`${src.kind}\` ${src.label} (${state}${stats ? ` · ${stats}` : ''})`);
    }
  }
  if (loop.suggestions.length) {
    lines.push('', '## Suggestions', '');
    for (const sug of loop.suggestions) {
      const adopted = sug.adoptedItemId ? ` -> \`${sug.adoptedItemId}\`` : '';
      const risk = sug.risk === 'needs_human' ? ' [needs_human]' : '';
      lines.push(`- [${sug.status}] **${sug.id}** [${sug.priority}]${risk} ${sug.title} — ${sug.sourceLabel}${adopted}`);
      if (sug.detail) lines.push(`  - Detail: ${sug.detail.replace(/\n+/g, ' ')}`);
      if (sug.evidence) lines.push(`  - Evidence: ${sug.evidence.replace(/\n+/g, ' ')}`);
      if (sug.triageNote) lines.push(`  - Triage: ${sug.triageNote.replace(/\n+/g, ' ')}`);
    }
  }
  lines.push('');
  return lines.join('\n');
}

export function suggestionFingerprint(parts: {
  sourceKind: string;
  sourceId?: string;
  title: string;
  evidence?: string;
}): string {
  const basis = [
    parts.sourceKind.trim().toLowerCase(),
    (parts.sourceId ?? '').trim(),
    parts.title.trim().toLowerCase().replace(/\s+/g, ' '),
    (parts.evidence ?? '').trim().replace(/\s+/g, ' '),
  ].join('|');
  return createHash('sha256').update(basis).digest('hex').slice(0, 24);
}

/** Keeps at most `max` suggestions, prioritizing `new` items over handled ones and newer updates first. */
export function pruneSuggestions(list: GoalSuggestion[], max = MAX_SUGGESTIONS): GoalSuggestion[] {
  if (list.length <= max) return list;
  const fresh = list.filter((s) => s.status === 'new').sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
  if (fresh.length >= max) return fresh.slice(0, max);
  const handled = list.filter((s) => s.status !== 'new').sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
  return [...fresh, ...handled.slice(0, max - fresh.length)];
}

function normalizeLoopRecord(raw: GoalLoopRecord): GoalLoopRecord {
  return {
    ...raw,
    items: Array.isArray(raw.items) ? raw.items : [],
    sources: Array.isArray(raw.sources) ? raw.sources : [],
    suggestions: Array.isArray(raw.suggestions) ? raw.suggestions : [],
  };
}

function nextSourceId(existing: GoalSignalSource[]): string {
  const taken = new Set(existing.map((s) => s.id));
  for (let n = existing.length + 1; n <= existing.length + 1000; n++) {
    const candidate = `s${n}`;
    if (!taken.has(candidate)) return candidate;
  }
  return `s-${randomUUID().slice(0, 8)}`;
}

function nextSuggestionId(existing: GoalSuggestion[]): string {
  const taken = new Set(existing.map((s) => s.id));
  for (let n = existing.length + 1; n <= existing.length + 1000; n++) {
    const candidate = `sg${n}`;
    if (!taken.has(candidate)) return candidate;
  }
  return `sg-${randomUUID().slice(0, 8)}`;
}

function normalizeSourceConfig(kind: GoalSignalSourceKind, raw: unknown): GoalSignalSourceConfig {
  if (raw !== undefined && raw !== null && (typeof raw !== 'object' || Array.isArray(raw))) {
    throw new HttpError(400, 'source.config must be an object');
  }
  const obj = (raw ?? {}) as Record<string, unknown>;
  if (kind === 'trace_rsi') {
    const hours = asIntInRange(obj.hours, DEFAULT_TRACE_RSI_HOURS, 1, 720, 'config.hours');
    return { hours };
  }
  if (kind === 'git_repo') {
    const rawPath = asTrimmedString(obj.path, MAX_PATH_CHARS, 'config.path', true);
    if (rawPath.includes('\0')) throw new HttpError(400, 'config.path must not contain null bytes');
    if (!isAbsolute(rawPath)) throw new HttpError(400, 'config.path must be an absolute path');
    const path = resolve(rawPath);
    const sinceDays = asIntInRange(obj.sinceDays, DEFAULT_GIT_SINCE_DAYS, 1, 365, 'config.sinceDays');
    const maxItems = asIntInRange(obj.maxItems, DEFAULT_GIT_MAX_ITEMS, 1, 50, 'config.maxItems');
    return { path, sinceDays, maxItems };
  }
  if (kind === 'feishu_chat') {
    const chatId = asTrimmedString(obj.chatId, 128, 'config.chatId', true);
    if (!SAFE_CHAT_ID_RE.test(chatId)) throw new HttpError(400, 'config.chatId contains invalid characters');
    const query = asTrimmedString(obj.query, MAX_QUERY_CHARS, 'config.query') || undefined;
    return { chatId, ...(query ? { query } : {}) };
  }
  const note = asTrimmedString(obj.note, MAX_NOTE_CHARS, 'config.note') || undefined;
  return note ? { note } : {};
}

function normalizeErrorClusterKey(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '<id>')
    .replace(/\b\d+\b/g, '<n>')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80);
}

interface CandidateSuggestion {
  title: string;
  detail: string;
  evidence: string;
  priority: GoalSuggestionPriority;
  fingerprint: string;
}

/** Read-only SQLite aggregator over index-covered event types (zero writes, zero external deps). */
function collectTraceRsiCandidates(store: Store, source: GoalSignalSource): CandidateSuggestion[] {
  const hours = source.config.hours ?? DEFAULT_TRACE_RSI_HOURS;
  const nowMs = Date.now();
  const cutoffIso = new Date(nowMs - hours * 3_600_000).toISOString();
  const candidates: CandidateSuggestion[] = [];

  // 1. Cluster turn.error events (including auto-compact anomalies mentioned in error text).
  const errorRows = store.db.prepare(`
    SELECT thread_id AS threadId, seq, ts, data
    FROM events
    WHERE type IN ${INDEXED_EVENT_TYPES_SQL}
      AND type = 'turn.error'
      AND ts >= ?
    ORDER BY ts DESC
    LIMIT 500
  `).all(cutoffIso) as Array<{ threadId: string; seq: number; ts: string; data: string }>;

  const errorClusters = new Map<string, { sampleMsg: string; count: number; refs: string[]; compact: boolean }>();
  for (const row of errorRows) {
    let msg = '';
    try {
      const parsed = JSON.parse(row.data) as { message?: unknown; error?: unknown; code?: unknown };
      msg = String(parsed.message ?? parsed.error ?? parsed.code ?? 'turn error').trim();
    } catch {
      msg = 'turn error';
    }
    const key = normalizeErrorClusterKey(msg) || 'turn error';
    const compact = COMPACT_ERROR_RE.test(msg);
    const ref = `${row.threadId}:${row.seq}`;
    const existing = errorClusters.get(key);
    if (existing) {
      existing.count += 1;
      if (existing.refs.length < 3) existing.refs.push(ref);
    } else {
      errorClusters.set(key, { sampleMsg: clip(msg, 140), count: 1, refs: [ref], compact });
    }
  }

  for (const [key, cluster] of errorClusters) {
    const priority: GoalSuggestionPriority = cluster.compact
      ? (cluster.count >= 2 ? 'high' : 'medium')
      : (cluster.count >= 3 ? 'high' : cluster.count >= 2 ? 'medium' : 'low');
    const title = cluster.compact
      ? `排查自动压缩异常（×${cluster.count}）：${clip(cluster.sampleMsg, 100)}`
      : `排查高频 turn.error（×${cluster.count}）：${clip(cluster.sampleMsg, 100)}`;
    candidates.push({
      title: clip(title, MAX_TITLE_CHARS),
      detail: `近 ${hours}h 内出现 ${cluster.count} 次同类异常事件，建议定位根因并补充回归校验。`,
      evidence: `${cluster.refs.join(', ')}${cluster.count > cluster.refs.length ? ` 等 ${cluster.count} 条` : ''}`,
      priority,
      fingerprint: `trace_rsi:${source.id}:${cluster.compact ? 'compact' : 'turn_error'}:${key}`,
    });
  }

  // 2. Long-unresolved approval requests (index-covered via idx_events_north_star_ts).
  const approvalRequests = store.db.prepare(`
    SELECT thread_id AS threadId, seq, ts,
      json_extract(data, '$.approvalId') AS approvalId,
      json_extract(data, '$.toolName') AS toolName,
      json_extract(data, '$.title') AS title
    FROM events
    WHERE type IN ${INDEXED_EVENT_TYPES_SQL}
      AND type = 'approval.request'
      AND ts >= ?
    ORDER BY ts DESC
    LIMIT 500
  `).all(cutoffIso) as Array<{ threadId: string; seq: number; ts: string; approvalId: string | null; toolName: string | null; title: string | null }>;

  const resolvedRows = store.db.prepare(`
    SELECT json_extract(data, '$.approvalId') AS approvalId
    FROM events
    WHERE type IN ${INDEXED_EVENT_TYPES_SQL}
      AND type = 'approval.resolved'
      AND ts >= ?
  `).all(cutoffIso) as Array<{ approvalId: string | null }>;
  const resolvedIds = new Set(resolvedRows.map((r) => r.approvalId).filter((id): id is string => Boolean(id)));

  const staleApprovals = approvalRequests.filter((r) => {
    if (r.approvalId && resolvedIds.has(r.approvalId)) return false;
    const ageMs = nowMs - Date.parse(r.ts);
    return Number.isFinite(ageMs) && ageMs >= UNRESOLVED_APPROVAL_MS;
  });
  if (staleApprovals.length > 0) {
    const refs = staleApprovals.slice(0, 3).map((r) => `${r.threadId}:${r.seq}`);
    const oldestMin = Math.round(Math.max(...staleApprovals.map((r) => nowMs - Date.parse(r.ts))) / 60_000);
    candidates.push({
      title: `处理长时未决审批（${staleApprovals.length} 条，最长 ${oldestMin}m）`,
      detail: `近 ${hours}h 内存在超过 30 分钟未处理的 approval.request，可能阻塞督办或工作流推进。`,
      evidence: `${refs.join(', ')}${staleApprovals.length > refs.length ? ` 等 ${staleApprovals.length} 条` : ''}`,
      priority: staleApprovals.length >= 2 || oldestMin >= 120 ? 'high' : 'medium',
      fingerprint: `trace_rsi:${source.id}:stale_approval:${refs[0] ?? 'none'}`,
    });
  }

  // 3. Repeated turn.interrupted signals.
  const interruptedRows = store.db.prepare(`
    SELECT thread_id AS threadId, seq
    FROM events
    WHERE type IN ${INDEXED_EVENT_TYPES_SQL}
      AND type = 'turn.interrupted'
      AND ts >= ?
    ORDER BY ts DESC
    LIMIT 200
  `).all(cutoffIso) as Array<{ threadId: string; seq: number }>;
  if (interruptedRows.length >= 2) {
    const refs = interruptedRows.slice(0, 3).map((r) => `${r.threadId}:${r.seq}`);
    candidates.push({
      title: `检查重复中断事件（×${interruptedRows.length}）`,
      detail: `近 ${hours}h 内发生 ${interruptedRows.length} 次 turn.interrupted，建议核查超时或进程重启原因。`,
      evidence: `${refs.join(', ')}${interruptedRows.length > refs.length ? ` 等 ${interruptedRows.length} 条` : ''}`,
      priority: interruptedRows.length >= 4 ? 'medium' : 'low',
      fingerprint: `trace_rsi:${source.id}:turn_interrupted:${refs[0] ?? 'none'}`,
    });
  }

  const rank: Record<GoalSuggestionPriority, number> = { high: 0, medium: 1, low: 2 };
  candidates.sort((a, b) => rank[a.priority] - rank[b.priority]);
  return candidates.slice(0, 10);
}

/** Read-only git log collector (never mutates target repo, no shell interpolation). */
function collectGitRepoCandidates(source: GoalSignalSource): CandidateSuggestion[] {
  const repoPath = source.config.path;
  if (!repoPath || !isAbsolute(repoPath) || repoPath.includes('\0')) {
    throw new Error('git_repo source requires a valid absolute path');
  }
  if (!existsSync(repoPath) || !statSync(repoPath).isDirectory()) {
    throw new Error(`repository directory not found: ${repoPath}`);
  }
  const gitEnv = { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' };
  const inside = execFileSync('git', ['-C', repoPath, 'rev-parse', '--is-inside-work-tree'], {
    encoding: 'utf8',
    timeout: 5_000,
    env: gitEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
  if (inside !== 'true') throw new Error(`path is not a git repository: ${repoPath}`);

  const sinceDays = source.config.sinceDays ?? DEFAULT_GIT_SINCE_DAYS;
  const maxItems = source.config.maxItems ?? DEFAULT_GIT_MAX_ITEMS;
  const logLimit = Math.min(maxItems * 4, 100);
  const rawLog = execFileSync(
    'git',
    ['-C', repoPath, 'log', '--since', `${sinceDays} days ago`, '--no-merges', '-n', String(logLimit), '--format=%H%x1f%s%x1f%b%x1e'],
    {
      encoding: 'utf8',
      timeout: 5_000,
      maxBuffer: 1024 * 1024,
      env: gitEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );

  const candidates: CandidateSuggestion[] = [];
  for (const record of rawLog.split('\x1e')) {
    const trimmed = record.trim();
    if (!trimmed) continue;
    const [hash = '', subject = '', body = ''] = trimmed.split('\x1f');
    const cleanSubject = subject.trim();
    if (!hash || !cleanSubject || /^Merge\s+/i.test(cleanSubject)) continue;
    const match = cleanSubject.match(GIT_VALUE_COMMIT_RE);
    if (!match) continue;
    const kind = (match[1] ?? '').toLowerCase();
    const shortHash = hash.trim().slice(0, 8);
    candidates.push({
      title: clip(cleanSubject, MAX_TITLE_CHARS),
      detail: clip(body.trim() || `来自 git 仓库 ${source.label} 近 ${sinceDays} 天的提交。`, MAX_DETAIL_CHARS),
      evidence: `commit ${shortHash}`,
      priority: kind === 'fix' ? 'high' : 'medium',
      fingerprint: `git_repo:${source.id}:${hash.trim()}`,
    });
    if (candidates.length >= maxItems) break;
  }
  return candidates;
}

/** Detects any dependency cycle among items via 3-color DFS. Returns the cycle IDs when found. */
export function detectDependencyCycle(items: GoalLoopItem[]): string[] | null {
  const byId = new Map(items.map((item) => [item.id, item]));
  const state = new Map<string, 0 | 1 | 2>();
  const stack: string[] = [];

  const visit = (id: string): string[] | null => {
    const s = state.get(id) ?? 0;
    if (s === 2) return null;
    if (s === 1) {
      const idx = stack.indexOf(id);
      return idx >= 0 ? [...stack.slice(idx), id] : [id, id];
    }
    state.set(id, 1);
    stack.push(id);
    const item = byId.get(id);
    if (item) {
      for (const dep of item.dependsOn) {
        if (!byId.has(dep)) continue;
        const cycle = visit(dep);
        if (cycle) return cycle;
      }
    }
    stack.pop();
    state.set(id, 2);
    return null;
  };

  for (const item of items) {
    const cycle = visit(item.id);
    if (cycle) return cycle;
  }
  return null;
}

/**
 * Picks the first pending item whose dependencies are all done or skipped.
 * Returns null if none is ready, or if a dependency cycle exists (call detectDependencyCycle to distinguish).
 */
export function pickNextItem(loop: GoalLoopRecord): GoalLoopItem | null {
  if (detectDependencyCycle(loop.items)) return null;
  const byId = new Map(loop.items.map((item) => [item.id, item]));
  for (const item of loop.items) {
    if (item.status !== 'pending') continue;
    const ready = item.dependsOn.every((depId) => {
      const dep = byId.get(depId);
      return dep !== undefined && (dep.status === 'done' || dep.status === 'skipped');
    });
    if (ready) return item;
  }
  return null;
}

function nextItemId(existing: GoalLoopItem[]): string {
  const taken = new Set(existing.map((i) => i.id));
  for (let n = existing.length + 1; n <= existing.length + 1000; n++) {
    const candidate = `t${n}`;
    if (!taken.has(candidate)) return candidate;
  }
  return `t-${randomUUID().slice(0, 8)}`;
}

function isSettled(status: GoalLoopItemStatus): boolean {
  return status === 'done' || status === 'skipped';
}

function allItemsSettled(loop: GoalLoopRecord): boolean {
  return loop.items.length > 0 && loop.items.every((item) => isSettled(item.status));
}

function extractEvidenceSummary(rawText: string): string {
  const trimmed = rawText.trim();
  if (!trimmed) return '';
  const match = trimmed.match(CALLI_RESULT_RE);
  if (match) {
    try {
      const parsed = JSON.parse(match[1]) as { summary?: unknown; verified?: unknown };
      if (typeof parsed.summary === 'string' && parsed.summary.trim()) {
        const verified = Array.isArray(parsed.verified) && parsed.verified.length
          ? ` | verified: ${parsed.verified.slice(0, 3).map(String).join(', ')}`
          : '';
        return clip(`${parsed.summary.trim()}${verified}`, MAX_EVIDENCE_CHARS);
      }
    } catch {
      // Fall through to plain text summary.
    }
  }
  const stripped = trimmed.replace(CALLI_RESULT_RE, '').trim();
  return clip(stripped || trimmed, MAX_EVIDENCE_CHARS);
}

function normalizeItem(raw: unknown, existing: GoalLoopItem[], now: string): GoalLoopItem {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new HttpError(400, 'each todo item must be an object');
  }
  const obj = raw as Record<string, unknown>;
  const rawId = obj.id !== undefined ? asTrimmedString(obj.id, 64, 'item.id', true) : nextItemId(existing);
  if (!SAFE_ITEM_ID_RE.test(rawId)) {
    throw new HttpError(400, `invalid item.id: ${rawId}`);
  }
  const title = asTrimmedString(obj.title, MAX_TITLE_CHARS, 'item.title', true);
  const detail = asTrimmedString(obj.detail, MAX_DETAIL_CHARS, 'item.detail');
  const statusRaw = obj.status === undefined ? 'pending' : String(obj.status);
  if (!GOAL_LOOP_ITEM_STATUSES.includes(statusRaw as GoalLoopItemStatus)) {
    throw new HttpError(400, `invalid item.status: ${statusRaw}`);
  }
  const dependsOn = asStringArray(obj.dependsOn, 'item.dependsOn').filter((dep) => dep !== rawId);
  if (Array.isArray(obj.dependsOn) && obj.dependsOn.some((dep) => typeof dep === 'string' && dep.trim() === rawId)) {
    throw new HttpError(400, `item ${rawId} cannot depend on itself`);
  }
  const verifyCmd = asTrimmedString(obj.verifyCmd, MAX_VERIFY_CMD_CHARS, 'item.verifyCmd') || undefined;
  const attempts = asIntInRange(obj.attempts, 0, 0, 1_000, 'item.attempts');
  const workerThreadId = asTrimmedString(obj.workerThreadId, 128, 'item.workerThreadId') || undefined;
  const evidence = asTrimmedString(obj.evidence, MAX_EVIDENCE_CHARS, 'item.evidence') || undefined;
  const lastError = asTrimmedString(obj.lastError, MAX_ERROR_CHARS, 'item.lastError') || undefined;
  const updatedAt = typeof obj.updatedAt === 'string' && Number.isFinite(Date.parse(obj.updatedAt))
    ? obj.updatedAt
    : now;
  return {
    id: rawId,
    title,
    detail,
    status: statusRaw as GoalLoopItemStatus,
    dependsOn,
    ...(verifyCmd ? { verifyCmd } : {}),
    attempts,
    ...(workerThreadId ? { workerThreadId } : {}),
    ...(evidence ? { evidence } : {}),
    ...(lastError ? { lastError } : {}),
    updatedAt,
  };
}

function buildWorkerPrompt(loop: GoalLoopRecord, item: GoalLoopItem): string {
  const total = loop.items.length;
  const doneItems = loop.items.filter((i) => i.status === 'done');
  const skippedItems = loop.items.filter((i) => i.status === 'skipped');
  const progressLines = doneItems.slice(-6).map((d) =>
    `- [done] ${d.id}: ${d.title}${d.evidence ? ` — ${clip(d.evidence.replace(/\s+/g, ' '), 120)}` : ''}`,
  );
  if (skippedItems.length) {
    progressLines.push(`- [skipped] ${skippedItems.length} 项已跳过`);
  }
  const lines = [
    '# Goal Loop 当前子任务',
    '',
    `长期目标：${loop.objective}`,
    ...(loop.doneWhen ? [`终局验收：${loop.doneWhen}`] : []),
    `当前进度：已完成 ${doneItems.length + skippedItems.length}/${total}（第 ${loop.roundsUsed + 1}/${loop.maxRounds} 轮）`,
    ...(progressLines.length ? ['', '已完成简要进度：', ...progressLines] : []),
    '',
    '## 本次只做这一条 Todo',
    `- ID: ${item.id}`,
    `- 标题: ${item.title}`,
    ...(item.detail ? [`- 详情: ${item.detail}`] : []),
    ...(item.verifyCmd ? [`- 验证命令: \`${item.verifyCmd}\``] : []),
    ...(item.lastError ? [`- 上次失败原因（本次必须规避/修复）: ${item.lastError}`] : []),
    '',
    '## 完成回执要求',
    '只完成本条 Todo 并运行验证命令（如有）。最后输出简短结论与可核验证据；若明确失败无法继续，请在独立一行标注 `[GOAL_LOOP_FAILED]` 并写明原因。',
  ];
  return lines.join('\n');
}

function digestOf(block: string): string {
  return createHash('sha256').update(block).digest('hex').slice(0, 16);
}

function feishuContentText(value: unknown): string {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      try { return feishuContentText(JSON.parse(trimmed)); } catch { return value; }
    }
    return value;
  }
  if (Array.isArray(value)) return value.map(feishuContentText).filter(Boolean).join(' ');
  if (!value || typeof value !== 'object') return '';
  const row = value as Record<string, unknown>;
  if (typeof row.text === 'string') return row.text;
  if (typeof row.title === 'string' && Array.isArray(row.content)) {
    return `${row.title} ${feishuContentText(row.content)}`.trim();
  }
  if (row.content !== undefined) return feishuContentText(row.content);
  if (row.zh_cn || row.en_us || row.ja_jp) return feishuContentText(row.zh_cn ?? row.en_us ?? row.ja_jp);
  if (typeof row.image_key === 'string') return `[Image:${row.image_key}]`;
  return '';
}

function parseFeishuMessageRows(rawJson: string): FeishuChatMessage[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch (err) {
    throw new Error(`invalid lark-cli JSON output: ${err instanceof Error ? err.message : String(err)}`);
  }
  const root = (parsed && typeof parsed === 'object' ? parsed : {}) as Record<string, unknown>;
  if (root.ok === false || (typeof root.code === 'number' && root.code !== 0)) {
    const errObj = root.error && typeof root.error === 'object' ? (root.error as Record<string, unknown>) : null;
    const msg = String(errObj?.message ?? root.msg ?? root.error ?? `lark-cli error ${String(root.code ?? '')}`).trim();
    throw new Error(`lark-cli returned error: ${clip(msg, 240)}`);
  }
  const data = (root.data && typeof root.data === 'object' ? root.data : root) as Record<string, unknown>;
  const rows: unknown[] = Array.isArray(data)
    ? data
    : Array.isArray(data.messages)
      ? data.messages
      : Array.isArray(data.items)
        ? data.items
        : Array.isArray(data.message_list)
          ? data.message_list
          : [];
  const out: FeishuChatMessage[] = [];
  for (const entry of rows) {
    if (!entry || typeof entry !== 'object') continue;
    const outer = entry as Record<string, unknown>;
    const nested = outer.message && typeof outer.message === 'object' && !Array.isArray(outer.message)
      ? (outer.message as Record<string, unknown>)
      : null;
    const row = nested ? { ...outer, ...nested } : outer;
    const id = String(row.message_id ?? row.id ?? '').trim();
    if (!id) continue;
    const senderObj = (row.sender && typeof row.sender === 'object' ? row.sender : {}) as Record<string, unknown>;
    const senderType = typeof senderObj.sender_type === 'string'
      ? senderObj.sender_type
      : typeof row.sender_type === 'string'
        ? row.sender_type
        : null;
    const sender = typeof row.sender_name === 'string'
      ? row.sender_name
      : typeof senderObj.name === 'string'
        ? senderObj.name
        : typeof senderObj.id === 'string'
          ? senderObj.id
          : null;
    const msgType = typeof row.msg_type === 'string'
      ? row.msg_type
      : typeof row.type === 'string'
        ? row.type
        : null;
    const bodyObj = (row.body && typeof row.body === 'object' ? row.body : {}) as Record<string, unknown>;
    const text = feishuContentText(row.content ?? bodyObj.content ?? row.text ?? '').trim();
    const rawTime = row.create_time ?? row.created_at ?? row.timestamp;
    let at: string | null = null;
    if (rawTime !== undefined && rawTime !== null && rawTime !== '') {
      const n = Number(rawTime);
      const d = new Date(Number.isFinite(n) ? n * (n < 1e11 ? 1000 : 1) : String(rawTime));
      if (Number.isFinite(d.getTime())) at = d.toISOString();
    }
    out.push({ id, text, sender, senderType, msgType, at, deleted: row.deleted === true });
  }
  return out;
}

function defaultFeishuCollector(input: { chatId: string; since?: string }): Promise<FeishuChatMessage[]> {
  const args = [
    'im', '+chat-messages-list',
    '--as', 'user',
    '--chat-id', input.chatId,
    '--page-size', '50',
    '--order', 'desc',
    '--no-reactions',
    '--format', 'json',
    ...(input.since ? ['--start', input.since] : []),
  ];
  return new Promise((resolvePromise, rejectPromise) => {
    execFile(
      'lark-cli',
      args,
      { timeout: FEISHU_COLLECT_TIMEOUT_MS, maxBuffer: 2 * 1024 * 1024 },
      (err, stdout, stderr) => {
        if (err) {
          const detail = String(stderr ?? '').trim() || err.message;
          rejectPromise(new Error(`lark-cli failed: ${clip(detail, 240)}`));
          return;
        }
        try {
          resolvePromise(parseFeishuMessageRows(String(stdout ?? '')));
        } catch (parseErr) {
          rejectPromise(parseErr);
        }
      },
    );
  });
}

function matchesFeishuQuery(text: string, query?: string): boolean {
  if (!query || !query.trim()) return true;
  const hay = text.toLocaleLowerCase();
  const terms = query.split(/[\s,，/|]+/).map((s) => s.trim().toLocaleLowerCase()).filter(Boolean);
  if (!terms.length) return true;
  return terms.some((term) => hay.includes(term));
}

function isBotOrPlaceholderFeishuMessage(msg: FeishuChatMessage): boolean {
  if (msg.deleted) return true;
  const msgType = (msg.msgType ?? '').toLowerCase();
  if (msgType === 'sticker' || msgType === 'system' || msgType === 'interactive') return true;
  const senderType = (msg.senderType ?? '').toLowerCase();
  if (senderType === 'app' || senderType === 'bot') return true;
  return isNoiseText(msg.text);
}

async function collectFeishuChatCandidates(
  source: GoalSignalSource,
  collector: FeishuCollector,
): Promise<CandidateSuggestion[]> {
  const chatId = source.config.chatId;
  if (!chatId) throw new Error('feishu_chat source is missing chatId');
  const query = source.config.query?.trim() || undefined;
  const since = source.lastCollectedAt || undefined;
  const messages = await collector({ chatId, since, query, source });
  const candidates: CandidateSuggestion[] = [];
  for (const msg of messages) {
    if (!msg.id) continue;
    if (isBotOrPlaceholderFeishuMessage(msg)) continue;
    if (!matchesFeishuQuery(msg.text, query)) continue;
    const text = msg.text.trim();
    const firstLine = text.split('\n').map((l) => l.trim()).find(Boolean) ?? text;
    const detailPrefix = msg.sender ? `${msg.sender}: ` : '';
    const evidenceParts = [`feishu:${chatId}:${msg.id}`, msg.at ?? ''].filter(Boolean);
    candidates.push({
      title: clip(firstLine, 120),
      detail: clip(`${detailPrefix}${text}`, MAX_DETAIL_CHARS),
      evidence: clip(evidenceParts.join(' @ '), MAX_EVIDENCE_CHARS),
      priority: 'medium',
      fingerprint: `feishu_chat:${source.id}:${msg.id}`,
    });
    if (candidates.length >= MAX_FEISHU_MESSAGES) break;
  }
  return candidates;
}

function defaultVerifyRunner(cmd: string, cwd: string): Promise<VerifyCommandResult> {
  return new Promise((resolvePromise) => {
    execFile(
      '/bin/sh',
      ['-c', cmd],
      { cwd, timeout: VERIFY_CMD_TIMEOUT_MS, maxBuffer: VERIFY_CMD_MAX_BUFFER },
      (err, stdout, stderr) => {
        if (!err) {
          resolvePromise({ exitCode: 0, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') });
          return;
        }
        const execErr = err as { code?: number | string; killed?: boolean; signal?: string; message?: string };
        const timedOut = Boolean(execErr.killed && execErr.signal === 'SIGTERM');
        const exitCode = typeof execErr.code === 'number' ? execErr.code : 1;
        resolvePromise({
          exitCode,
          stdout: String(stdout ?? ''),
          stderr: String(stderr ?? '') || execErr.message || '',
          timedOut,
        });
      },
    );
  });
}

function summarizeVerifyFailure(result: VerifyCommandResult): string {
  const raw = (result.stderr?.trim() || result.stdout?.trim() || '').replace(/\s+/g, ' ').trim();
  if (!raw) return '';
  return raw.length <= 300 ? raw : `…${raw.slice(-299)}`;
}

/**
 * Externalized Goal Loop engine: stores structured goal + todo state in SQLite (`goal_loops`)
 * plus a read-only Markdown mirror under `<dataDir>/goals/<threadId>.md` (never writing into
 * user Git repositories), driving clean short-context worker branches via TopicSupervision.spawn.
 */
export class GoalLoopEngine {
  private unsubscribe: (() => void) | null = null;
  private readonly workers = new Map<string, { ownerThreadId: string; itemId: string }>();
  private readonly verifying = new Set<string>();
  private readonly stepping = new Set<string>();
  private readonly advanceTimers = new Map<string, NodeJS.Timeout>();
  private readonly injectedDigests = new Map<string, string>();
  private onAlert: ((alert: GoalLoopAlertPayload) => void) | null = null;
  private disposed = false;

  constructor(
    private readonly store: Store,
    private readonly host: GoalLoopHost,
    private readonly options: GoalLoopOptions = {},
  ) {}

  setAlertHandler(handler: ((alert: GoalLoopAlertPayload) => void) | null): void {
    this.onAlert = handler;
  }

  setVerifyRunner(runner: VerifyRunner | null): void {
    this.options.verifyRunner = runner ?? undefined;
  }

  setFeishuCollector(collector: FeishuCollector | null): void {
    this.options.feishuCollector = collector ?? undefined;
  }

  start(): void {
    this.disposed = false;
    this.rebuildWorkerIndex();
    if (!this.unsubscribe) {
      this.unsubscribe = this.host.subscribe((ev) => this.handleEvent(ev));
    }
    this.reconcilePersistedWorkers();
  }

  dispose(): void {
    this.disposed = true;
    this.unsubscribe?.();
    this.unsubscribe = null;
    for (const timer of this.advanceTimers.values()) clearTimeout(timer);
    this.advanceTimers.clear();
  }

  private rebuildWorkerIndex(): void {
    this.workers.clear();
    for (const row of this.store.listGoalLoops()) {
      try {
        const loop = JSON.parse(row.data) as GoalLoopRecord;
        for (const item of loop.items) {
          if (item.status === 'running' && item.workerThreadId) {
            this.workers.set(item.workerThreadId, { ownerThreadId: loop.threadId, itemId: item.id });
          }
        }
      } catch {
        // Ignore malformed legacy rows so daemon startup never fails.
      }
    }
  }

  private indexLoopWorkers(loop: GoalLoopRecord): void {
    for (const [workerId, ref] of this.workers) {
      if (ref.ownerThreadId === loop.threadId) this.workers.delete(workerId);
    }
    for (const item of loop.items) {
      if (item.status === 'running' && item.workerThreadId) {
        this.workers.set(item.workerThreadId, { ownerThreadId: loop.threadId, itemId: item.id });
      }
    }
  }

  private writeMirror(loop: GoalLoopRecord): void {
    if (!SAFE_THREAD_ID_RE.test(loop.threadId)) return;
    const target = goalLoopMirrorPath(this.store.dataDir, loop.threadId);
    mkdirSync(join(this.store.dataDir, 'goals'), { recursive: true });
    writeFileSync(target, renderGoalLoopMarkdown(loop), 'utf8');
  }

  removeMirror(threadId: string): void {
    if (!SAFE_THREAD_ID_RE.test(threadId)) return;
    const target = goalLoopMirrorPath(this.store.dataDir, threadId);
    rmSync(target, { force: true });
  }

  private persist(loop: GoalLoopRecord, emit = true): GoalLoopRecord {
    const prev = this.get(loop.threadId);
    const json = JSON.stringify(loop);
    this.store.saveGoalLoop(loop.threadId, json, loop.createdAt, loop.updatedAt);
    this.indexLoopWorkers(loop);
    this.writeMirror(loop);
    if (emit) this.host.emitGoalLoopUpdated(loop.threadId, loop);
    if (
      this.onAlert
      && (loop.status === 'blocked' || loop.status === 'done')
      && prev?.status !== loop.status
    ) {
      const doneCount = loop.items.filter((i) => isSettled(i.status)).length;
      try {
        this.onAlert({
          threadId: loop.threadId,
          objective: loop.objective,
          status: loop.status,
          doneCount,
          totalCount: loop.items.length,
          reason: loop.status === 'blocked' ? (loop.blockedReason ?? null) : null,
          updatedAt: loop.updatedAt,
        });
      } catch {
        // Notification failures must never break Goal Loop state persistence.
      }
    }
    return loop;
  }

  get(threadId: string): GoalLoopRecord | null {
    const raw = this.store.getGoalLoop(threadId);
    if (!raw) return null;
    try {
      return normalizeLoopRecord(JSON.parse(raw) as GoalLoopRecord);
    } catch {
      return null;
    }
  }

  private requireLoop(threadId: string): GoalLoopRecord {
    this.host.getThread(threadId);
    const loop = this.get(threadId);
    if (!loop) throw new HttpError(404, 'no goal loop set for this thread');
    return loop;
  }

  put(threadId: string, input: Record<string, unknown>): GoalLoopRecord {
    this.host.getThread(threadId);
    assertSafeThreadId(threadId);
    const existing = this.get(threadId);
    const now = new Date().toISOString();
    const objective = input.objective !== undefined
      ? asTrimmedString(input.objective, MAX_OBJECTIVE_CHARS, 'objective', true)
      : existing?.objective ?? '';
    if (!objective) throw new HttpError(400, 'objective is required');
    const doneWhen = input.doneWhen !== undefined
      ? asTrimmedString(input.doneWhen, MAX_DONE_WHEN_CHARS, 'doneWhen')
      : existing?.doneWhen ?? '';
    const autoAdvance = input.autoAdvance !== undefined
      ? Boolean(input.autoAdvance)
      : existing?.autoAdvance ?? true;
    const maxRounds = asIntInRange(input.maxRounds, existing?.maxRounds ?? DEFAULT_MAX_ROUNDS, 1, MAX_ROUNDS_LIMIT, 'maxRounds');
    const maxItemAttempts = asIntInRange(input.maxItemAttempts, existing?.maxItemAttempts ?? DEFAULT_MAX_ITEM_ATTEMPTS, 1, MAX_ATTEMPTS_LIMIT, 'maxItemAttempts');
    const roundsUsed = asIntInRange(input.roundsUsed, existing?.roundsUsed ?? 0, 0, MAX_ROUNDS_LIMIT, 'roundsUsed');

    let items: GoalLoopItem[];
    if (input.items !== undefined) {
      if (!Array.isArray(input.items)) throw new HttpError(400, 'items must be an array');
      if (input.items.length > MAX_ITEMS) throw new HttpError(400, `items cannot exceed ${MAX_ITEMS}`);
      items = [];
      const seen = new Set<string>();
      for (const rawItem of input.items) {
        const item = normalizeItem(rawItem, items, now);
        if (seen.has(item.id)) throw new HttpError(400, `duplicate item id: ${item.id}`);
        seen.add(item.id);
        items.push(item);
      }
    } else {
      items = existing?.items ?? [];
    }

    let status: GoalLoopStatus;
    if (input.status !== undefined) {
      const rawStatus = String(input.status);
      if (!GOAL_LOOP_STATUSES.includes(rawStatus as GoalLoopStatus)) {
        throw new HttpError(400, `invalid status: ${rawStatus}`);
      }
      status = rawStatus as GoalLoopStatus;
    } else {
      status = existing?.status ?? 'planning';
    }

    const runningItem = items.find((i) => i.status === 'running') ?? null;
    const loop: GoalLoopRecord = {
      threadId,
      objective,
      doneWhen,
      status,
      autoAdvance,
      maxRounds,
      maxItemAttempts,
      roundsUsed,
      activeItemId: runningItem ? runningItem.id : null,
      ...(typeof input.blockedReason === 'string' && input.blockedReason.trim()
        ? { blockedReason: clip(input.blockedReason.trim(), MAX_ERROR_CHARS) }
        : (status === 'blocked' && existing?.blockedReason ? { blockedReason: existing.blockedReason } : {})),
      items,
      sources: existing?.sources ?? [],
      suggestions: existing?.suggestions ?? [],
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };
    const cycle = detectDependencyCycle(loop.items);
    if (cycle) {
      loop.status = 'blocked';
      loop.blockedReason = `依赖存在环：${cycle.join(' -> ')}`;
    } else if (allItemsSettled(loop) && input.status === undefined) {
      loop.status = 'done';
    }
    this.injectedDigests.delete(threadId);
    return this.persist(loop);
  }

  addItem(threadId: string, input: Record<string, unknown>): GoalLoopRecord {
    const loop = this.requireLoop(threadId);
    if (loop.items.length >= MAX_ITEMS) throw new HttpError(400, `items cannot exceed ${MAX_ITEMS}`);
    const now = new Date().toISOString();
    const item = normalizeItem(input, loop.items, now);
    if (loop.items.some((i) => i.id === item.id)) {
      throw new HttpError(400, `duplicate item id: ${item.id}`);
    }
    loop.items.push(item);
    if (loop.status === 'done') loop.status = 'planning';
    loop.updatedAt = now;
    const cycle = detectDependencyCycle(loop.items);
    if (cycle) {
      loop.status = 'blocked';
      loop.blockedReason = `依赖存在环：${cycle.join(' -> ')}`;
    }
    this.injectedDigests.delete(threadId);
    return this.persist(loop);
  }

  updateItem(threadId: string, itemId: string, patch: Record<string, unknown>): GoalLoopRecord {
    const loop = this.requireLoop(threadId);
    const idx = loop.items.findIndex((i) => i.id === itemId);
    if (idx === -1) throw new HttpError(404, `todo item not found: ${itemId}`);
    const prev = loop.items[idx]!;
    const now = new Date().toISOString();
    const next: GoalLoopItem = { ...prev, updatedAt: now };
    if (patch.title !== undefined) next.title = asTrimmedString(patch.title, MAX_TITLE_CHARS, 'title', true);
    if (patch.detail !== undefined) next.detail = asTrimmedString(patch.detail, MAX_DETAIL_CHARS, 'detail');
    if (patch.status !== undefined) {
      const s = String(patch.status);
      if (!GOAL_LOOP_ITEM_STATUSES.includes(s as GoalLoopItemStatus)) {
        throw new HttpError(400, `invalid status: ${s}`);
      }
      next.status = s as GoalLoopItemStatus;
    }
    if (patch.dependsOn !== undefined) {
      const deps = asStringArray(patch.dependsOn, 'dependsOn');
      if (deps.includes(itemId)) throw new HttpError(400, `item ${itemId} cannot depend on itself`);
      next.dependsOn = deps;
    }
    if (patch.verifyCmd !== undefined) {
      const cmd = asTrimmedString(patch.verifyCmd, MAX_VERIFY_CMD_CHARS, 'verifyCmd');
      if (cmd) next.verifyCmd = cmd;
      else delete next.verifyCmd;
    }
    if (patch.evidence !== undefined) {
      const ev = asTrimmedString(patch.evidence, MAX_EVIDENCE_CHARS, 'evidence');
      if (ev) next.evidence = ev;
      else delete next.evidence;
    }
    if (patch.lastError !== undefined) {
      const err = asTrimmedString(patch.lastError, MAX_ERROR_CHARS, 'lastError');
      if (err) next.lastError = err;
      else delete next.lastError;
    }
    if (patch.attempts !== undefined) {
      next.attempts = asIntInRange(patch.attempts, prev.attempts, 0, 1_000, 'attempts');
    }
    loop.items[idx] = next;
    if (loop.activeItemId === itemId && next.status !== 'running') {
      loop.activeItemId = null;
    }
    if (next.status === 'pending' && patch.status === 'pending') {
      if (prev.status !== 'pending') delete next.workerThreadId;
      if (patch.attempts === undefined && prev.status === 'blocked') next.attempts = 0;
    }
    const cycle = detectDependencyCycle(loop.items);
    if (cycle) {
      loop.status = 'blocked';
      loop.blockedReason = `依赖存在环：${cycle.join(' -> ')}`;
    } else if (allItemsSettled(loop)) {
      loop.status = 'done';
      delete loop.blockedReason;
    } else if (loop.status === 'done' && !isSettled(next.status)) {
      loop.status = 'planning';
    } else if (next.status === 'blocked' && patch.status === 'blocked' && next.lastError) {
      loop.status = 'blocked';
      loop.blockedReason = `${next.title}: ${clip(next.lastError, 200)}`;
    } else {
      this.reconcileActiveDeadlock(loop);
    }
    loop.updatedAt = now;
    this.injectedDigests.delete(threadId);
    return this.persist(loop);
  }

  deleteItem(threadId: string, itemId: string): GoalLoopRecord {
    const loop = this.requireLoop(threadId);
    const before = loop.items.length;
    loop.items = loop.items
      .filter((i) => i.id !== itemId)
      .map((i) => i.dependsOn.includes(itemId) ? { ...i, dependsOn: i.dependsOn.filter((d) => d !== itemId) } : i);
    if (loop.items.length === before) throw new HttpError(404, `todo item not found: ${itemId}`);
    if (loop.activeItemId === itemId) loop.activeItemId = null;
    if (allItemsSettled(loop)) loop.status = 'done';
    loop.updatedAt = new Date().toISOString();
    this.injectedDigests.delete(threadId);
    return this.persist(loop);
  }

  addSource(threadId: string, input: Record<string, unknown>): { source: GoalSignalSource; goalLoop: GoalLoopRecord } {
    const loop = this.requireLoop(threadId);
    if (loop.sources.length >= MAX_SOURCES) {
      throw new HttpError(400, `sources cannot exceed ${MAX_SOURCES}`);
    }
    const kindRaw = asTrimmedString(input.kind, 40, 'kind', true);
    if (!GOAL_SIGNAL_SOURCE_KINDS.includes(kindRaw as GoalSignalSourceKind)) {
      throw new HttpError(400, `invalid source kind: ${kindRaw}`);
    }
    const kind = kindRaw as GoalSignalSourceKind;
    const label = asTrimmedString(input.label, MAX_LABEL_CHARS, 'label', true);
    const enabled = input.enabled === undefined ? true : Boolean(input.enabled);
    const config = normalizeSourceConfig(kind, input.config);
    const now = new Date().toISOString();
    const id = input.id !== undefined ? asTrimmedString(input.id, 64, 'id', true) : nextSourceId(loop.sources);
    if (!SAFE_ITEM_ID_RE.test(id)) throw new HttpError(400, `invalid source id: ${id}`);
    if (loop.sources.some((s) => s.id === id)) throw new HttpError(400, `duplicate source id: ${id}`);
    const source: GoalSignalSource = { id, kind, label, enabled, config, createdAt: now, updatedAt: now };
    loop.sources.push(source);
    loop.updatedAt = now;
    const saved = this.persist(loop);
    return { source, goalLoop: saved };
  }

  updateSource(threadId: string, sourceId: string, patch: Record<string, unknown>): { source: GoalSignalSource; goalLoop: GoalLoopRecord } {
    const loop = this.requireLoop(threadId);
    const idx = loop.sources.findIndex((s) => s.id === sourceId);
    if (idx === -1) throw new HttpError(404, `signal source not found: ${sourceId}`);
    const prev = loop.sources[idx]!;
    const now = new Date().toISOString();
    const nextKind = patch.kind !== undefined
      ? (() => {
        const k = asTrimmedString(patch.kind, 40, 'kind', true);
        if (!GOAL_SIGNAL_SOURCE_KINDS.includes(k as GoalSignalSourceKind)) {
          throw new HttpError(400, `invalid source kind: ${k}`);
        }
        return k as GoalSignalSourceKind;
      })()
      : prev.kind;
    const label = patch.label !== undefined ? asTrimmedString(patch.label, MAX_LABEL_CHARS, 'label', true) : prev.label;
    const enabled = patch.enabled !== undefined ? Boolean(patch.enabled) : prev.enabled;
    const config = patch.config !== undefined || nextKind !== prev.kind
      ? normalizeSourceConfig(nextKind, patch.config ?? prev.config)
      : prev.config;
    const source: GoalSignalSource = { ...prev, kind: nextKind, label, enabled, config, updatedAt: now };
    loop.sources[idx] = source;
    loop.updatedAt = now;
    const saved = this.persist(loop);
    return { source, goalLoop: saved };
  }

  removeSource(threadId: string, sourceId: string): GoalLoopRecord {
    const loop = this.requireLoop(threadId);
    const before = loop.sources.length;
    loop.sources = loop.sources.filter((s) => s.id !== sourceId);
    if (loop.sources.length === before) throw new HttpError(404, `signal source not found: ${sourceId}`);
    loop.updatedAt = new Date().toISOString();
    return this.persist(loop);
  }

  addSuggestion(
    threadId: string,
    input: Record<string, unknown>,
  ): { duplicate: boolean; suggestion: GoalSuggestion; goalLoop: GoalLoopRecord } {
    const loop = this.requireLoop(threadId);
    const title = asTrimmedString(input.title, MAX_TITLE_CHARS, 'title', true);
    const detail = asTrimmedString(input.detail, MAX_DETAIL_CHARS, 'detail');
    const evidence = asTrimmedString(input.evidence, MAX_EVIDENCE_CHARS, 'evidence');
    const sourceId = asTrimmedString(input.sourceId, 64, 'sourceId') || 'manual';
    const matchedSource = loop.sources.find((s) => s.id === sourceId);
    const rawKind = input.sourceKind !== undefined
      ? asTrimmedString(input.sourceKind, 40, 'sourceKind', true)
      : (matchedSource?.kind ?? 'manual');
    if (!GOAL_SIGNAL_SOURCE_KINDS.includes(rawKind as GoalSignalSourceKind)) {
      throw new HttpError(400, `invalid sourceKind: ${rawKind}`);
    }
    const sourceKind = rawKind as GoalSignalSourceKind;
    const sourceLabel = asTrimmedString(input.sourceLabel, MAX_LABEL_CHARS, 'sourceLabel')
      || matchedSource?.label
      || '手动添加';
    const rawPriority = input.priority === undefined ? 'medium' : String(input.priority);
    if (!GOAL_SUGGESTION_PRIORITIES.includes(rawPriority as GoalSuggestionPriority)) {
      throw new HttpError(400, `invalid priority: ${rawPriority}`);
    }
    const priority = rawPriority as GoalSuggestionPriority;
    const fingerprint = input.fingerprint !== undefined
      ? asTrimmedString(input.fingerprint, MAX_FINGERPRINT_CHARS, 'fingerprint', true)
      : suggestionFingerprint({ sourceKind, sourceId, title, evidence });

    const existing = loop.suggestions.find((s) => s.fingerprint === fingerprint);
    if (existing) {
      return { duplicate: true, suggestion: existing, goalLoop: loop };
    }

    const now = new Date().toISOString();
    const suggestion: GoalSuggestion = {
      id: nextSuggestionId(loop.suggestions),
      title,
      detail,
      sourceId,
      sourceKind,
      sourceLabel,
      evidence,
      priority,
      status: 'new',
      fingerprint,
      createdAt: now,
      updatedAt: now,
    };
    loop.suggestions = pruneSuggestions([suggestion, ...loop.suggestions], MAX_SUGGESTIONS);
    loop.updatedAt = now;
    this.injectedDigests.delete(threadId);
    const saved = this.persist(loop);
    return { duplicate: false, suggestion, goalLoop: saved };
  }

  /** Collects signals read-only across enabled sources (or one sourceId), triages noise/duplicates, and writes suggestions. */
  async collectSignals(
    threadId: string,
    opts: { sourceId?: string; feishuCollector?: FeishuCollector } = {},
  ): Promise<CollectSignalsResult> {
    const loop = this.requireLoop(threadId);
    const targetSources = opts.sourceId
      ? loop.sources.filter((s) => s.id === opts.sourceId)
      : loop.sources.filter((s) => s.enabled);
    if (opts.sourceId && targetSources.length === 0) {
      throw new HttpError(404, `signal source not found: ${opts.sourceId}`);
    }

    const existingFingerprints = new Set(loop.suggestions.map((s) => s.fingerprint));
    const rawCandidates: TriageCandidate[] = [];
    const okSources: GoalSignalSource[] = [];
    const errors: Array<{ sourceId: string; error: string }> = [];
    const feishuCollector = opts.feishuCollector ?? this.options.feishuCollector ?? defaultFeishuCollector;
    const now = new Date().toISOString();

    for (const source of targetSources) {
      try {
        let candidates: CandidateSuggestion[] = [];
        if (source.kind === 'trace_rsi') {
          candidates = collectTraceRsiCandidates(this.store, source);
        } else if (source.kind === 'git_repo') {
          candidates = collectGitRepoCandidates(source);
        } else if (source.kind === 'feishu_chat') {
          candidates = await collectFeishuChatCandidates(source, feishuCollector);
        } else {
          candidates = [];
        }

        for (const cand of candidates) {
          rawCandidates.push({
            ...cand,
            sourceId: source.id,
            sourceKind: source.kind,
            sourceLabel: source.label,
          });
        }
        source.lastCollectedAt = now;
        delete source.lastError;
        source.updatedAt = now;
        okSources.push(source);
      } catch (err) {
        const message = clip(err instanceof Error ? err.message : String(err), MAX_ERROR_CHARS);
        source.lastCollectedAt = now;
        source.lastCount = 0;
        source.lastError = message;
        source.updatedAt = now;
        errors.push({ sourceId: source.id, error: message });
      }
    }

    const triageResult = await triageCandidates(
      rawCandidates,
      {
        objective: loop.objective,
        doneWhen: loop.doneWhen,
        items: loop.items.map((i) => ({ id: i.id, title: i.title, status: i.status })),
        suggestions: loop.suggestions.slice(0, 30).map((s) => ({ title: s.title, status: s.status })),
      },
      existingFingerprints,
      {
        askOnce: this.host.askOnce?.bind(this.host),
        listAgents: this.host.listAgents?.bind(this.host),
        listModels: this.host.listModels?.bind(this.host),
        getAutotitleSettings: () => this.store.hubSetting<{ agent: string | null; model: string | null }>('autotitle', { agent: null, model: null }),
      },
      { timeoutMs: this.options.triageTimeoutMs },
    );

    const added: GoalSuggestion[] = [];
    const addedPerSource = new Map<string, number>();
    for (const cand of triageResult.accepted) {
      const suggestion: GoalSuggestion = {
        id: nextSuggestionId([...loop.suggestions, ...added]),
        title: cand.title,
        detail: cand.detail,
        sourceId: cand.sourceId,
        sourceKind: cand.sourceKind,
        sourceLabel: cand.sourceLabel,
        evidence: cand.evidence,
        priority: cand.priority,
        ...(cand.risk ? { risk: cand.risk } : {}),
        ...(cand.triageNote ? { triageNote: cand.triageNote } : {}),
        status: 'new',
        fingerprint: cand.fingerprint,
        createdAt: now,
        updatedAt: now,
      };
      added.push(suggestion);
      addedPerSource.set(cand.sourceId, (addedPerSource.get(cand.sourceId) ?? 0) + 1);
    }

    for (const source of okSources) {
      source.lastCount = addedPerSource.get(source.id) ?? 0;
    }

    if (added.length) {
      loop.suggestions = pruneSuggestions([...added, ...loop.suggestions], MAX_SUGGESTIONS);
      this.injectedDigests.delete(threadId);
    }
    loop.updatedAt = now;
    const saved = this.persist(loop);
    return {
      collected: added.length,
      skippedDuplicates: triageResult.skippedDuplicates,
      filteredNoise: triageResult.filteredNoise,
      mergedDuplicates: triageResult.mergedDuplicates,
      triageMode: triageResult.triageMode,
      errors,
      goalLoop: saved,
    };
  }

  adoptSuggestion(
    threadId: string,
    suggestionId: string,
  ): { item: GoalLoopItem; suggestion: GoalSuggestion; goalLoop: GoalLoopRecord } {
    const loop = this.requireLoop(threadId);
    const suggestion = loop.suggestions.find((s) => s.id === suggestionId);
    if (!suggestion) throw new HttpError(404, `suggestion not found: ${suggestionId}`);
    if (suggestion.status !== 'new') {
      throw new HttpError(409, `suggestion is already ${suggestion.status}`);
    }
    if (loop.items.length >= MAX_ITEMS) throw new HttpError(400, `items cannot exceed ${MAX_ITEMS}`);

    const now = new Date().toISOString();
    const detailParts = [
      suggestion.detail.trim(),
      `来源：${suggestion.sourceLabel}`,
      suggestion.evidence.trim() ? `证据：${suggestion.evidence.trim()}` : '',
    ].filter(Boolean);
    const item: GoalLoopItem = {
      id: nextItemId(loop.items),
      title: suggestion.title,
      detail: clip(detailParts.join('\n'), MAX_DETAIL_CHARS),
      status: 'pending',
      dependsOn: [],
      attempts: 0,
      updatedAt: now,
    };
    loop.items.push(item);
    suggestion.status = 'adopted';
    suggestion.adoptedItemId = item.id;
    suggestion.updatedAt = now;
    if (loop.status === 'done') loop.status = 'planning';
    loop.updatedAt = now;
    this.injectedDigests.delete(threadId);
    const saved = this.persist(loop);
    return { item, suggestion, goalLoop: saved };
  }

  dismissSuggestion(
    threadId: string,
    suggestionId: string,
  ): { suggestion: GoalSuggestion; goalLoop: GoalLoopRecord } {
    const loop = this.requireLoop(threadId);
    const suggestion = loop.suggestions.find((s) => s.id === suggestionId);
    if (!suggestion) throw new HttpError(404, `suggestion not found: ${suggestionId}`);
    if (suggestion.status === 'adopted') {
      throw new HttpError(409, 'cannot dismiss an adopted suggestion');
    }
    if (suggestion.status === 'dismissed') {
      return { suggestion, goalLoop: loop };
    }
    const now = new Date().toISOString();
    suggestion.status = 'dismissed';
    suggestion.updatedAt = now;
    loop.updatedAt = now;
    this.injectedDigests.delete(threadId);
    const saved = this.persist(loop);
    return { suggestion, goalLoop: saved };
  }

  clear(threadId: string): void {
    this.host.getThread(threadId);
    this.cancelScheduledAdvance(threadId);
    for (const [workerId, ref] of this.workers) {
      if (ref.ownerThreadId === threadId) this.workers.delete(workerId);
    }
    this.injectedDigests.delete(threadId);
    this.store.deleteGoalLoop(threadId);
    this.removeMirror(threadId);
    this.host.emitGoalLoopUpdated(threadId, null);
  }

  async action(threadId: string, action: GoalLoopAction): Promise<{ goalLoop: GoalLoopRecord | null; spawned?: Record<string, unknown> | null }> {
    this.host.getThread(threadId);
    if (action === 'clear') {
      this.clear(threadId);
      return { goalLoop: null };
    }
    const loop = this.requireLoop(threadId);
    const now = new Date().toISOString();
    if (action === 'pause') {
      this.cancelScheduledAdvance(threadId);
      loop.status = 'paused';
      loop.updatedAt = now;
      return { goalLoop: this.persist(loop) };
    }
    if (action === 'resume') {
      if (loop.status === 'done') return { goalLoop: loop };
      loop.status = 'active';
      delete loop.blockedReason;
      loop.updatedAt = now;
      const saved = this.persist(loop);
      if (saved.autoAdvance && !saved.items.some((i) => i.status === 'running')) {
        this.scheduleAdvance(threadId);
      }
      return { goalLoop: saved };
    }
    if (action === 'start') {
      if (loop.status === 'done') return { goalLoop: loop };
      loop.status = 'active';
      delete loop.blockedReason;
      loop.updatedAt = now;
      this.persist(loop);
      if (loop.items.some((i) => i.status === 'running')) {
        return { goalLoop: loop, spawned: null };
      }
      return this.step(threadId);
    }
    if (action === 'step') {
      return this.step(threadId);
    }
    throw new HttpError(400, `unknown goal loop action: ${String(action)}`);
  }

  /** Executes one step: validates state, picks the next ready todo, and spawns a clean worker branch. */
  async step(threadId: string): Promise<{ goalLoop: GoalLoopRecord; spawned: Record<string, unknown> | null }> {
    this.host.getThread(threadId);
    if (this.stepping.has(threadId)) {
      throw new HttpError(409, 'goal loop step is already in progress');
    }
    this.stepping.add(threadId);
    try {
      const loop = this.requireLoop(threadId);
      if (loop.status === 'done') throw new HttpError(409, 'goal loop is already done');
      if (loop.status === 'paused') throw new HttpError(409, 'goal loop is paused; resume it first');
      if (loop.status === 'blocked') throw new HttpError(409, loop.blockedReason || 'goal loop is blocked; fix or resume it first');
      if (loop.items.some((i) => i.status === 'running') || loop.activeItemId) {
        throw new HttpError(409, 'a goal loop item is already running');
      }
      if (loop.roundsUsed >= loop.maxRounds) {
        loop.status = 'blocked';
        loop.blockedReason = `已达到最大轮数上限（${loop.maxRounds}）`;
        loop.updatedAt = new Date().toISOString();
        this.persist(loop);
        throw new HttpError(409, loop.blockedReason);
      }

      const cycle = detectDependencyCycle(loop.items);
      if (cycle) {
        loop.status = 'blocked';
        loop.blockedReason = `依赖存在环：${cycle.join(' -> ')}`;
        loop.updatedAt = new Date().toISOString();
        this.persist(loop);
        throw new HttpError(409, loop.blockedReason);
      }

      const next = pickNextItem(loop);
      if (!next) {
        if (allItemsSettled(loop)) {
          loop.status = 'done';
          delete loop.blockedReason;
          loop.updatedAt = new Date().toISOString();
          return { goalLoop: this.persist(loop), spawned: null };
        }
        const pending = loop.items.filter((i) => i.status === 'pending');
        const reason = pending.length
          ? `无可执行 Todo：${pending[0]!.id} 的依赖尚未完成或已阻塞`
          : '存在阻塞 Todo，请人工处理后继续';
        loop.status = 'blocked';
        loop.blockedReason = reason;
        loop.updatedAt = new Date().toISOString();
        this.persist(loop);
        throw new HttpError(409, reason);
      }

      const ownerThread = this.host.getThread(threadId);
      const settings = this.host.topicSupervision.dispatchSettings();
      const policy = settings.threads[threadId] ?? settings.global;
      const prompt = buildWorkerPrompt(loop, next);
      const now = new Date().toISOString();
      const spawned = await this.host.topicSupervision.spawn(threadId, {
        tag: clip(next.title, 24),
        text: prompt,
        doneWhen: next.verifyCmd ? `完成：${next.title}；验证命令：${next.verifyCmd}` : `完成：${next.title}`,
        agent: policy?.agent ?? ownerThread.agent,
        ...(policy?.model ? { model: policy.model } : {}),
        ...(policy?.effort ? { effort: policy.effort } : {}),
        swarm: true,
      });

      const workerThreadId = typeof spawned.id === 'string' ? spawned.id : undefined;
      const fresh = this.get(threadId);
      if (!fresh) {
        // Goal loop was cleared while spawn() was awaiting; never resurrect a deleted loop.
        return { goalLoop: loop, spawned };
      }
      const item = fresh.items.find((i) => i.id === next.id);
      const stillPending = Boolean(item && item.status === 'pending');
      if (item && stillPending) {
        item.status = 'running';
        item.attempts += 1;
        if (workerThreadId) item.workerThreadId = workerThreadId;
        item.updatedAt = now;
        fresh.activeItemId = next.id;
        fresh.roundsUsed += 1;
      }
      if (fresh.status !== 'paused') {
        if (stillPending) {
          fresh.status = 'active';
          delete fresh.blockedReason;
        } else {
          this.reconcileActiveDeadlock(fresh);
        }
      }
      fresh.updatedAt = now;
      this.injectedDigests.delete(threadId);
      const saved = this.persist(fresh);
      if (workerThreadId && stillPending) this.reconcileWorkerIfSettled(threadId, next.id, workerThreadId);
      return { goalLoop: this.get(threadId) ?? saved, spawned };
    } finally {
      this.stepping.delete(threadId);
    }
  }

  /** Transitions an active loop with zero running or runnable items into blocked instead of silently deadlocking. */
  private reconcileActiveDeadlock(loop: GoalLoopRecord): void {
    if (loop.status !== 'active') return;
    if (loop.items.some((i) => i.status === 'running')) return;
    if (allItemsSettled(loop)) {
      loop.status = 'done';
      delete loop.blockedReason;
      return;
    }
    if (!pickNextItem(loop)) {
      const cycle = detectDependencyCycle(loop.items);
      if (cycle) {
        loop.status = 'blocked';
        loop.blockedReason = `依赖存在环：${cycle.join(' -> ')}`;
      } else {
        const pending = loop.items.filter((i) => i.status === 'pending');
        loop.status = 'blocked';
        loop.blockedReason = pending.length
          ? `无可执行 Todo：${pending[0]!.id} 的依赖尚未完成或已阻塞`
          : '存在阻塞 Todo，请人工处理后继续';
      }
    }
  }

  /** Reconciles persisted running items on daemon restart so settled or missing workers never leave zombie locks. */
  private reconcilePersistedWorkers(): void {
    for (const [workerId, ref] of [...this.workers.entries()]) {
      const workerThread = this.store.getThread(workerId);
      if (!workerThread) {
        this.workers.delete(workerId);
        const loop = this.get(ref.ownerThreadId);
        if (!loop) continue;
        const item = loop.items.find((i) => i.id === ref.itemId && i.status === 'running' && i.workerThreadId === workerId);
        if (!item) continue;
        item.status = 'pending';
        delete item.workerThreadId;
        item.updatedAt = new Date().toISOString();
        if (loop.activeItemId === item.id) loop.activeItemId = null;
        this.reconcileActiveDeadlock(loop);
        loop.updatedAt = item.updatedAt;
        this.persist(loop);
        continue;
      }
      this.reconcileWorkerIfSettled(ref.ownerThreadId, ref.itemId, workerId);
    }
  }

  /** Catches the rare race where a fast worker finishes before step() resumes from spawn(). */
  private reconcileWorkerIfSettled(ownerThreadId: string, itemId: string, workerThreadId: string): void {
    const events = this.store.listEvents(workerThreadId, 0, -1);
    let lastStartSeq = -1;
    let terminal: StoredEvent | null = null;
    for (const ev of events) {
      if (ev.type === 'turn.started') {
        lastStartSeq = ev.seq;
        terminal = null;
      } else if (ev.seq > lastStartSeq && (ev.type === 'turn.done' || ev.type === 'turn.error' || ev.type === 'turn.interrupted')) {
        terminal = ev;
      }
    }
    if (terminal) this.handleEvent(terminal);
  }

  private cancelScheduledAdvance(threadId: string): void {
    const timer = this.advanceTimers.get(threadId);
    if (timer) {
      clearTimeout(timer);
      this.advanceTimers.delete(threadId);
    }
  }

  private scheduleAdvance(threadId: string): void {
    if (this.disposed) return;
    this.cancelScheduledAdvance(threadId);
    const timer = setTimeout(() => {
      this.advanceTimers.delete(threadId);
      if (this.disposed) return;
      const loop = this.get(threadId);
      if (!loop || loop.status !== 'active' || !loop.autoAdvance) return;
      if (loop.items.some((i) => i.status === 'running')) return;
      void this.step(threadId).catch(() => {
        // step() already persists blocked status and emits goal_loop.updated when appropriate.
      });
    }, 0);
    timer.unref?.();
    this.advanceTimers.set(threadId, timer);
  }

  private latestAssistantText(workerThreadId: string, turnId: string | null): string {
    const events = this.store.listEvents(workerThreadId, 0, -1);
    const chunks: string[] = [];
    for (const ev of events) {
      if (turnId && ev.turnId !== turnId) continue;
      if (ev.type === 'message.delta' && typeof ev.data.text === 'string') {
        chunks.push(ev.data.text);
      } else if (ev.type === 'message.replace' && typeof ev.data.text === 'string') {
        const joined = chunks.join('');
        const previous = typeof ev.data.previous === 'string' ? ev.data.previous : '';
        if (previous && joined.endsWith(previous)) {
          chunks.length = 0;
          chunks.push(joined.slice(0, -previous.length) + ev.data.text);
        }
      }
    }
    return chunks.join('');
  }

  private settleWorkerSuccess(ownerThreadId: string, itemId: string, evidence: string, expectedWorkerThreadId?: string): void {
    const loop = this.get(ownerThreadId);
    if (!loop) return;
    const item = loop.items.find((i) => i.id === itemId);
    if (!item || item.status === 'done' || item.status === 'skipped') return;
    if (expectedWorkerThreadId && item.workerThreadId !== expectedWorkerThreadId) return;
    const now = new Date().toISOString();
    item.status = 'done';
    if (evidence) item.evidence = clip(evidence, MAX_EVIDENCE_CHARS);
    delete item.lastError;
    item.updatedAt = now;
    if (loop.activeItemId === itemId) loop.activeItemId = null;
    if (allItemsSettled(loop)) {
      loop.status = 'done';
      delete loop.blockedReason;
    } else {
      this.reconcileActiveDeadlock(loop);
    }
    loop.updatedAt = now;
    this.injectedDigests.delete(ownerThreadId);
    const saved = this.persist(loop);
    if (saved.status === 'active' && saved.autoAdvance && pickNextItem(saved)) {
      this.scheduleAdvance(ownerThreadId);
    }
  }

  private settleWorkerFailure(ownerThreadId: string, itemId: string, errorMessage: string, expectedWorkerThreadId?: string): void {
    const loop = this.get(ownerThreadId);
    if (!loop) return;
    const item = loop.items.find((i) => i.id === itemId);
    if (!item || item.status !== 'running') return;
    if (expectedWorkerThreadId && item.workerThreadId !== expectedWorkerThreadId) return;
    const now = new Date().toISOString();
    const cleanedError = clip(errorMessage.trim() || 'worker turn failed', MAX_ERROR_CHARS);
    item.lastError = cleanedError;
    item.updatedAt = now;
    if (loop.activeItemId === itemId) loop.activeItemId = null;
    if (item.attempts < loop.maxItemAttempts) {
      item.status = 'pending';
      loop.updatedAt = now;
      this.injectedDigests.delete(ownerThreadId);
      const saved = this.persist(loop);
      if (saved.status === 'active' && saved.autoAdvance) {
        this.scheduleAdvance(ownerThreadId);
      }
      return;
    }
    item.status = 'blocked';
    loop.status = 'blocked';
    loop.blockedReason = `${item.title}：连续失败 ${item.attempts} 次（${clip(cleanedError, 200)}）`;
    loop.updatedAt = now;
    this.injectedDigests.delete(ownerThreadId);
    this.persist(loop);
  }

  private handleEvent(ev: StoredEvent): void {
    if (this.disposed) return;

    // Hook topicSupervision.accept() cleanly via its existing supervision.action event.
    if (ev.type === 'supervision.action' && ev.data.action === 'accept' && typeof ev.data.targetId === 'string') {
      const targetId = ev.data.targetId;
      const loop = this.get(ev.threadId);
      if (!loop) return;
      const item = loop.items.find((i) => i.workerThreadId === targetId && (i.status === 'running' || i.status === 'pending' || i.status === 'blocked'));
      if (item) {
        const note = typeof ev.data.note === 'string' && ev.data.note.trim() ? ev.data.note.trim() : item.evidence ?? 'accepted by supervisor';
        this.settleWorkerSuccess(loop.threadId, item.id, note);
      }
      return;
    }

    const ref = this.workers.get(ev.threadId);
    if (!ref) return;

    if (ev.type === 'turn.done') {
      this.workers.delete(ev.threadId);
      if (ev.data.stopReason === 'cancelled') {
        const loop = this.get(ref.ownerThreadId);
        if (!loop) return;
        const item = loop.items.find((i) => i.id === ref.itemId);
        if (!item || item.status !== 'running') return;
        item.status = 'pending';
        item.lastError = 'worker turn cancelled';
        item.updatedAt = new Date().toISOString();
        if (loop.activeItemId === item.id) loop.activeItemId = null;
        if (loop.status === 'active') loop.status = 'paused';
        loop.updatedAt = item.updatedAt;
        this.persist(loop);
        return;
      }
      const rawText = this.latestAssistantText(ev.threadId, ev.turnId);
      if (!rawText.trim()) {
        this.settleWorkerFailure(ref.ownerThreadId, ref.itemId, 'worker returned empty output', ev.threadId);
        return;
      }
      if (EXPLICIT_FAILURE_RE.test(rawText)) {
        this.settleWorkerFailure(ref.ownerThreadId, ref.itemId, extractEvidenceSummary(rawText) || 'worker reported failure', ev.threadId);
        return;
      }
      const evidence = extractEvidenceSummary(rawText);
      const loop = this.get(ref.ownerThreadId);
      const item = loop?.items.find((i) => i.id === ref.itemId);
      if (item?.verifyCmd && item.verifyCmd.trim()) {
        const verifyKey = `${ref.ownerThreadId}:${ref.itemId}:${ev.threadId}`;
        if (this.verifying.has(verifyKey)) return;
        this.verifying.add(verifyKey);
        const workerCwd = this.store.getThread(ev.threadId)?.cwd
          ?? this.store.getThread(ref.ownerThreadId)?.cwd
          ?? process.cwd();
        const runner = this.options.verifyRunner ?? defaultVerifyRunner;
        void runner(item.verifyCmd, workerCwd)
          .then((result) => {
            if (this.disposed) return;
            if (!result.timedOut && result.exitCode === 0) {
              const verifiedEvidence = evidence ? `${evidence} | [verify ok]` : '[verify ok]';
              this.settleWorkerSuccess(ref.ownerThreadId, ref.itemId, verifiedEvidence, ev.threadId);
              return;
            }
            const detail = summarizeVerifyFailure(result);
            const msg = result.timedOut
              ? `verify timed out${detail ? `: ${detail}` : ''}`
              : `verify failed (exit ${result.exitCode})${detail ? `: ${detail}` : ''}`;
            this.settleWorkerFailure(ref.ownerThreadId, ref.itemId, msg, ev.threadId);
          })
          .catch((err) => {
            if (this.disposed) return;
            const msg = clip(err instanceof Error ? err.message : String(err), MAX_ERROR_CHARS);
            this.settleWorkerFailure(ref.ownerThreadId, ref.itemId, `verify failed: ${msg}`, ev.threadId);
          })
          .finally(() => {
            this.verifying.delete(verifyKey);
          });
        return;
      }
      this.settleWorkerSuccess(ref.ownerThreadId, ref.itemId, evidence, ev.threadId);
      return;
    }

    if (ev.type === 'turn.interrupted') {
      this.workers.delete(ev.threadId);
      const loop = this.get(ref.ownerThreadId);
      if (!loop) return;
      const item = loop.items.find((i) => i.id === ref.itemId);
      if (!item || item.status !== 'running') return;
      item.status = 'pending';
      item.lastError = 'worker turn interrupted';
      item.updatedAt = new Date().toISOString();
      if (loop.activeItemId === item.id) loop.activeItemId = null;
      if (loop.status === 'active') loop.status = 'paused';
      loop.updatedAt = item.updatedAt;
      this.persist(loop);
      return;
    }

    if (ev.type === 'turn.error') {
      this.workers.delete(ev.threadId);
      const msg = typeof ev.data.message === 'string' && ev.data.message.trim()
        ? ev.data.message
        : typeof ev.data.error === 'string' && ev.data.error.trim()
          ? ev.data.error
          : typeof ev.data.code === 'string' && ev.data.code.trim()
            ? ev.data.code
            : 'worker turn error';
      this.settleWorkerFailure(ref.ownerThreadId, ref.itemId, msg, ev.threadId);
    }
  }

  /**
   * Light context reminder injected into the main thread before sending a message while an
   * unfinished goal loop exists, so compaction or restart never drops externalized state.
   */
  promptBlock(threadId: string, force = false): string | null {
    const loop = this.get(threadId);
    if (!loop || loop.status === 'done') return null;
    const doneCount = loop.items.filter((i) => isSettled(i.status)).length;
    const active = loop.activeItemId ? loop.items.find((i) => i.id === loop.activeItemId) : null;
    const next = active ?? pickNextItem(loop);
    const newSuggestions = loop.suggestions.filter((s) => s.status === 'new');
    const topTitles = newSuggestions.slice(0, 3).map((s) => clip(s.title, 48));
    const lines = [
      '<calli-goal-loop>',
      `长期目标：${clip(loop.objective, 200)}`,
      `状态：${loop.status}｜进度：${doneCount}/${loop.items.length}｜轮次：${loop.roundsUsed}/${loop.maxRounds}`,
      ...(loop.blockedReason ? [`阻塞原因：${clip(loop.blockedReason, 200)}`] : []),
      ...(next ? [`${active ? '当前执行' : '下一条'}：${next.id} ${clip(next.title, 120)}`] : []),
      ...(newSuggestions.length ? [`待采纳建议：${newSuggestions.length} 条（Top：${topTitles.join('；')}）`] : []),
      '外置状态可用 `calli goal-loop show|step|done|block|pause|resume|source|collect|suggest|adopt|dismiss` 查看与推进。',
      '</calli-goal-loop>',
    ];
    const block = lines.join('\n');
    const digest = digestOf(block);
    const seen = this.store.injection(threadId, 'goal-loop');
    if (!force && seen && seen.digest === digest && this.injectedDigests.get(threadId) === digest) {
      return null;
    }
    this.injectedDigests.set(threadId, digest);
    const session = this.store.getThread(threadId)?.agentSessionId ?? null;
    this.store.saveInjection(threadId, 'goal-loop', { digest, session, turns: 0 });
    return block;
  }

  forgetPrompt(threadId: string): void {
    this.injectedDigests.delete(threadId);
  }
}
