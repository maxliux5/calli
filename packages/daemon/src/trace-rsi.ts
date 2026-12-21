import { randomUUID } from 'node:crypto';
import { HttpError } from './errors.js';
import { redactSensitive } from './lark/card.js';
import type { Store } from './store.js';

/**
 * Deterministic, read-only Trace RSI (Recursive Self-Improvement) digest engine.
 *
 * Scans events from SQLite within a rolling hour window, clusters six recurring
 * friction signals without any LLM call or mutation of business tables, renders
 * a Markdown proposal draft with `threadId:seq` citations, and retains the last
 * 14 snapshots under `hub_settings['traceRsi.reports']`.
 */

export const TRACE_RSI_SETTINGS_KEY = 'traceRsi.reports';
export const TRACE_RSI_MAX_REPORTS = 14;
export const TRACE_RSI_DEFAULT_HOURS = 24;
export const TRACE_RSI_MIN_HOURS = 1;
export const TRACE_RSI_MAX_HOURS = 168;
export const TRACE_RSI_APPROVAL_WAIT_MS = 15 * 60_000;
export const TRACE_RSI_INTERRUPT_WINDOW_MS = 10 * 60_000;
export const TRACE_RSI_MIN_INTERRUPT_BURST = 3;

const MAX_SAMPLES_PER_FINDING = 3;
const MAX_FINDINGS_PER_SIGNAL = 20;
const MAX_PATTERN_CHARS = 160;
const MAX_SNIPPET_CHARS = 140;

const INDEXED_EVENT_TYPES_SQL = `('turn.started', 'turn.done', 'turn.error', 'turn.interrupted',
  'approval.request', 'approval.resolved', 'input.request', 'input.resolved', 'supervision.action')`;

const SOFTFAIL_EVENT_TYPES = [
  'softfail',
  'soft_fail',
  'turn.softfail',
  'turn.soft_fail',
  'softfail.detected',
  'observability.softfail',
] as const;

export type TraceRsiSignalKind =
  | 'turn_error'
  | 'approval_friction'
  | 'compact_anomaly'
  | 'resilience_churn'
  | 'softfail'
  | 'user_interrupts';

export type TraceRsiSeverity = 'high' | 'medium' | 'low';

export interface TraceRsiSample {
  ref: string;
  threadId: string;
  seq: number;
  ts: string;
  agent: string;
  snippet: string;
}

export interface TraceRsiFinding {
  id: string;
  signal: TraceRsiSignalKind;
  severity: TraceRsiSeverity;
  title: string;
  pattern: string;
  count: number;
  denominator: number;
  denominatorLabel: string;
  affectedThreads: number;
  samples: TraceRsiSample[];
  suggestion: string;
  meta?: Record<string, string | number | boolean | null>;
}

export interface TraceRsiWindowStats {
  eventsScanned: number;
  threadsTouched: number;
  turnsStarted: number;
  turnErrors: number;
  approvalsRequested: number;
  autoCompacts: number;
  retries: number;
  failovers: number;
  softfails: number;
  interruptEvents: number;
}

export interface TraceRsiReport {
  id: string;
  version: 1;
  generatedAt: string;
  hours: number;
  window: {
    since: string;
    until: string;
  };
  stats: TraceRsiWindowStats;
  findings: TraceRsiFinding[];
  bySignal: Record<TraceRsiSignalKind, number>;
  softfailObserved: boolean;
  markdown: string;
}

export interface TraceRsiHistoryItem {
  id: string;
  generatedAt: string;
  hours: number;
  since: string;
  until: string;
  findingCount: number;
  highCount: number;
  bySignal: Record<TraceRsiSignalKind, number>;
}

export interface TraceRsiState {
  latest: TraceRsiReport | null;
  history: TraceRsiHistoryItem[];
  count: number;
}

export interface ScanTraceRsiOptions {
  hours?: unknown;
  now?: number;
}

interface ThreadMeta {
  id: string;
  agent: string;
  model: string | null;
  title: string;
  createdAt: number;
}

interface RawEventRow {
  thread_id: string;
  seq: number;
  turn_id: string | null;
  type: string;
  ts: string;
  data: string;
}

const SIGNAL_ORDER: readonly TraceRsiSignalKind[] = [
  'turn_error',
  'approval_friction',
  'compact_anomaly',
  'resilience_churn',
  'softfail',
  'user_interrupts',
];

const SIGNAL_LABELS: Record<TraceRsiSignalKind, string> = {
  turn_error: '轮次失败簇',
  approval_friction: '长时卡等审批 / 拒绝热点',
  compact_anomaly: '自动压缩异常',
  resilience_churn: '瞬态重试与模型切换',
  softfail: '软失败空转信号',
  user_interrupts: '高频打断 / 取消',
};

const SEVERITY_RANK: Record<TraceRsiSeverity, number> = {
  high: 3,
  medium: 2,
  low: 1,
};

const SEVERITY_LABEL: Record<TraceRsiSeverity, string> = {
  high: '高',
  medium: '中',
  low: '低',
};

export function validateTraceRsiHours(value: unknown): number {
  if (value === undefined) return TRACE_RSI_DEFAULT_HOURS;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < TRACE_RSI_MIN_HOURS || value > TRACE_RSI_MAX_HOURS) {
    throw new HttpError(400, `hours must be an integer between ${TRACE_RSI_MIN_HOURS} and ${TRACE_RSI_MAX_HOURS}`);
  }
  return value;
}

function emptyBySignal(): Record<TraceRsiSignalKind, number> {
  return {
    turn_error: 0,
    approval_friction: 0,
    compact_anomaly: 0,
    resilience_churn: 0,
    softfail: 0,
    user_interrupts: 0,
  };
}

function parseData(raw: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

function stripStackTrace(text: string): string {
  const lines = text.split(/\r?\n/);
  const kept: string[] = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (/^at\s+/.test(trimmed) || /^File\s+"[^"]+",\s+line\s+\d+/.test(trimmed) || /^Traceback\s+\(most recent call last\)/i.test(trimmed)) {
      if (kept.length > 0) break;
      continue;
    }
    if (/^Caused by:/i.test(trimmed) && kept.length > 0) break;
    kept.push(trimmed);
    if (kept.length >= 2) break;
  }
  return kept.join(' ');
}

function clipText(text: string, maxChars: number): string {
  const chars = [...text];
  if (chars.length <= maxChars) return text;
  return `${chars.slice(0, Math.max(1, maxChars - 1)).join('')}…`;
}

export function sanitizeTraceText(input: unknown, maxChars = MAX_SNIPPET_CHARS): string {
  const raw = typeof input === 'string'
    ? input
    : input === null || input === undefined
      ? ''
      : typeof input === 'number' || typeof input === 'boolean'
        ? String(input)
        : JSON.stringify(input);
  if (!raw) return '';
  let text = stripStackTrace(raw);
  text = redactSensitive(text);
  // Catch JWTs, AWS-style keys, custom auth headers and long hex secrets.
  text = text.replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, '[REDACTED_JWT]');
  text = text.replace(/\bAKIA[0-9A-Z]{16}\b/g, '[REDACTED_KEY]');
  text = text.replace(/\b(x-api-key|x-auth-token|authorization)\s*[:=]\s*["']?([^\s"',;}\]]{4,})/gi, '$1: [REDACTED]');
  text = text.replace(/\b[a-f0-9]{32,}\b/gi, '[HEX]');
  text = text.replace(/\s+/g, ' ').trim();
  return clipText(text, maxChars);
}

function normalizePattern(input: unknown, maxChars = MAX_PATTERN_CHARS): string {
  let text = sanitizeTraceText(input, 400);
  if (!text) return 'unknown';
  text = text
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '<uuid>')
    .replace(/\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?\b/g, '<ts>')
    .replace(/(?:\/[\w.-]+){3,}/g, '<path>')
    .replace(/\b(?:0x)?[0-9a-f]{12,}\b/gi, '<hex>')
    .replace(/\b\d{5,}\b/g, '<num>')
    .replace(/:\d{2,5}\b/g, ':<port>')
    .replace(/\s+/g, ' ')
    .trim();
  return clipText(text, maxChars);
}

function extractCommandTitle(data: Record<string, unknown>): string {
  const toolCall = data.toolCall && typeof data.toolCall === 'object' ? data.toolCall as Record<string, unknown> : null;
  const rawInput = toolCall?.rawInput && typeof toolCall.rawInput === 'object' ? toolCall.rawInput as Record<string, unknown> : null;
  const candidate = (typeof rawInput?.command === 'string' && rawInput.command.trim())
    || (typeof data.command === 'string' && data.command.trim())
    || (typeof toolCall?.title === 'string' && toolCall.title.trim())
    || (typeof data.title === 'string' && data.title.trim())
    || (typeof toolCall?.kind === 'string' && toolCall.kind.trim())
    || 'approval';
  return candidate;
}

function isRejectedApproval(data: Record<string, unknown>, optionKinds: Map<string, string>): boolean {
  const decision = data.decision && typeof data.decision === 'object' ? data.decision as Record<string, unknown> : null;
  if (!decision) return false;
  if (decision.cancelled === true) return true;
  const optionId = typeof decision.optionId === 'string' ? decision.optionId : '';
  if (!optionId) return false;
  const kind = optionKinds.get(optionId);
  if (kind && /^reject/i.test(kind)) return true;
  return /^(?:reject|deny|decline|cancel)/i.test(optionId);
}

function isCancelTurnDone(data: Record<string, unknown>): boolean {
  const stopReason = typeof data.stopReason === 'string' ? data.stopReason : '';
  return /^(?:cancelled|canceled)$/i.test(stopReason);
}

function isCancelTurnError(data: Record<string, unknown>): boolean {
  const code = typeof data.code === 'string' ? data.code : '';
  return /^(?:interrupted|cancelled|canceled)$/i.test(code);
}

function addSample(list: TraceRsiSample[], sample: TraceRsiSample): void {
  if (list.length >= MAX_SAMPLES_PER_FINDING) return;
  if (list.some((item) => item.ref === sample.ref)) return;
  list.push(sample);
}

function loadThreadMap(store: Store): Map<string, ThreadMeta> {
  const rows = store.db.prepare('SELECT id, agent, model, title, created_at FROM threads').all() as Array<{
    id: string;
    agent: string;
    model: string | null;
    title: string;
    created_at: string;
  }>;
  const map = new Map<string, ThreadMeta>();
  for (const row of rows) {
    map.set(row.id, {
      id: row.id,
      agent: row.agent || 'unknown',
      model: row.model || null,
      title: row.title || row.id,
      createdAt: Date.parse(row.created_at),
    });
  }
  return map;
}

function isCopiedHistory(thread: ThreadMeta | undefined, tsMs: number): boolean {
  return Boolean(thread && Number.isFinite(thread.createdAt) && tsMs < thread.createdAt);
}

function suggestionFor(signal: TraceRsiSignalKind, pattern: string, meta?: Record<string, string | number | boolean | null>): string {
  switch (signal) {
    case 'turn_error':
      if (/quota|429|rate.?limit/i.test(pattern)) return '检查上游额度/限流策略与退避参数，核对是否有并发突发请求。';
      if (/timeout|timed.?out|abort/i.test(pattern)) return '检查该链路超时阈值与上游响应耗时，必要时缩小上下文或拆分轮次。';
      if (/auth|401|403|unauthorized|forbidden/i.test(pattern)) return '核对凭证有效期与鉴权配置，确认错误是否集中在单一 agent 或网关。';
      return '回看样本 `threadId:seq` 上下文与报错前后事件，定位可复现触发条件并补充前置校验。';
    case 'approval_friction':
      if ((Number(meta?.rejectedCount ?? 0)) > 0) return '核查该命令模式是否超出预期权限或触发误报，优化提示或收紧调用策略。';
      if ((Number(meta?.pendingCount ?? 0)) > 0) return '检查未决审批是否缺少推送触达，或评估低风险只读命令能否纳入安全放行规则。';
      return '评估高频长时等待命令是否应合并批处理、前置说明风险或补充只读白名单。';
    case 'compact_anomaly':
      if (meta?.circuitOpen === true || /loop/i.test(pattern)) return '检查自动压缩熔断阈值与压缩后 token 观测来源，确认是否存在无效反复压缩。';
      if (/timeout/i.test(pattern)) return '排查 `/compact` 超时原因与会话体积，考虑降低触发阈值或缩短等待时限。';
      return '检查该 agent 的压缩指令返回值及上下文统计更新时机，避免压缩后仍停留在旧读数。';
    case 'resilience_churn':
      if ((Number(meta?.failoverCount ?? 0)) > 0) return '复核该 agent/model 的稳定性与 fallback 触发阈值，必要时临时调整默认路由。';
      return '统计该 agent/model 的瞬态重试分布，核查上游抖动、连接复用及重试退避间隔。';
    case 'softfail':
      return '回看软失败样本的工具调用序列与产出变化，补充确定性早停或更明确的约束。';
    case 'user_interrupts':
      return '回看该会话连环取消/重发前后的输入与回复，排查响应过慢、跑偏或错误引导。';
  }
}

interface ClusterBucket {
  key: string;
  pattern: string;
  count: number;
  threads: Set<string>;
  samples: TraceRsiSample[];
  extra: Record<string, number | boolean | string | null>;
}

function getOrCreateBucket(map: Map<string, ClusterBucket>, key: string, pattern: string): ClusterBucket {
  let bucket = map.get(key);
  if (!bucket) {
    bucket = { key, pattern, count: 0, threads: new Set(), samples: [], extra: {} };
    map.set(key, bucket);
  }
  return bucket;
}

function makeSample(threadId: string, seq: number, ts: string, agent: string, rawSnippet: unknown): TraceRsiSample {
  return {
    ref: `${threadId}:${seq}`,
    threadId,
    seq,
    ts,
    agent,
    snippet: sanitizeTraceText(rawSnippet, MAX_SNIPPET_CHARS),
  };
}

function capFindings(findings: TraceRsiFinding[]): TraceRsiFinding[] {
  const bySignal = new Map<TraceRsiSignalKind, TraceRsiFinding[]>();
  for (const finding of findings) {
    const list = bySignal.get(finding.signal) ?? [];
    list.push(finding);
    bySignal.set(finding.signal, list);
  }
  const sortFinding = (a: TraceRsiFinding, b: TraceRsiFinding): number => (
    SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity]
    || b.count - a.count
    || b.affectedThreads - a.affectedThreads
    || SIGNAL_ORDER.indexOf(a.signal) - SIGNAL_ORDER.indexOf(b.signal)
    || a.pattern.localeCompare(b.pattern)
  );
  const kept: TraceRsiFinding[] = [];
  for (const signal of SIGNAL_ORDER) {
    const list = (bySignal.get(signal) ?? []).sort(sortFinding).slice(0, MAX_FINDINGS_PER_SIGNAL);
    kept.push(...list);
  }
  return kept.sort(sortFinding);
}

export function renderTraceRsiMarkdown(report: Omit<TraceRsiReport, 'markdown'>): string {
  const lines: string[] = [
    `# Calli Trace RSI 复盘报告（近 ${report.hours} 小时）`,
    '',
    `- 生成时间：${report.generatedAt}`,
    `- 统计窗口：${report.window.since} ~ ${report.window.until}`,
    `- 扫描概况：事件 ${report.stats.eventsScanned} 条 · 会话 ${report.stats.threadsTouched} 个 · 发起轮次 ${report.stats.turnsStarted} · 轮次错误 ${report.stats.turnErrors} · 审批请求 ${report.stats.approvalsRequested} · 自动压缩 ${report.stats.autoCompacts} · 重试/切换 ${report.stats.retries}/${report.stats.failovers} · 软失败 ${report.softfailObserved ? report.stats.softfails : '无观测事件'}`,
    '',
  ];

  if (report.findings.length === 0) {
    lines.push('窗口内未发现异常信号。');
    return lines.join('\n');
  }

  lines.push('## 异常信号聚类与改进提案草稿');
  lines.push('');

  for (const signal of SIGNAL_ORDER) {
    const group = report.findings.filter((item) => item.signal === signal);
    if (group.length === 0) continue;
    lines.push(`### ${SIGNAL_LABELS[signal]}（${group.length} 项）`);
    lines.push('');
    for (const item of group) {
      const refs = item.samples.map((s) => `\`${s.ref}\``).join('、') || '无样本';
      lines.push(`- **[${SEVERITY_LABEL[item.severity]}] ${item.title}**`);
      lines.push(`  - 现象：${item.pattern}`);
      lines.push(`  - 次数/分母：${item.count} / ${item.denominator}（${item.denominatorLabel}，涉及 ${item.affectedThreads} 个会话）`);
      lines.push(`  - 原始出处：${refs}`);
      if (item.samples.length > 0 && item.samples[0]!.snippet) {
        lines.push(`  - 样本摘录：${item.samples[0]!.snippet}`);
      }
      lines.push(`  - 建议排查方向：${item.suggestion}`);
    }
    lines.push('');
  }

  return lines.join('\n').trimEnd();
}

export function scanTraceRsi(store: Store, options: ScanTraceRsiOptions = {}): TraceRsiReport {
  const hours = validateTraceRsiHours(options.hours);
  const nowMs = options.now ?? Date.now();
  const sinceMs = nowMs - hours * 3_600_000;
  const sinceIso = new Date(sinceMs).toISOString();
  const untilIso = new Date(nowMs).toISOString();

  const threads = loadThreadMap(store);

  const coreEvents = store.db.prepare(`
    SELECT thread_id, seq, turn_id, type, ts, data
    FROM events
    WHERE type IN ${INDEXED_EVENT_TYPES_SQL}
      AND type IN ('turn.started', 'turn.done', 'turn.error', 'turn.interrupted', 'approval.request', 'approval.resolved')
      AND ts >= ? AND ts <= ?
    ORDER BY ts ASC, seq ASC
  `).all(sinceIso, untilIso) as unknown as RawEventRow[];

  const extraEvents = store.db.prepare(`
    SELECT thread_id, seq, turn_id, type, ts, data
    FROM events
    WHERE ts >= ? AND ts <= ?
      AND (
        type IN ('turn.retry', 'turn.failover', 'context.compaction')
        OR type IN (${SOFTFAIL_EVENT_TYPES.map(() => '?').join(', ')})
        OR json_extract(data, '$.softFail') = 1
        OR json_extract(data, '$.softfail') = 1
        OR (type IN ('agent.notice', 'agent.warning') AND json_extract(data, '$.kind') IN ('softfail', 'soft_fail', 'soft_failure'))
      )
    ORDER BY ts ASC, seq ASC
  `).all(sinceIso, untilIso, ...SOFTFAIL_EVENT_TYPES) as unknown as RawEventRow[];

  // Look up all turn terminal events in the window to know whether unresolved approvals died with their turn.
  const endedTurns = new Set<string>();
  const approvalResolutions = new Map<string, { tsMs: number; data: Record<string, unknown> }>();
  const approvalRequests: Array<{
    threadId: string;
    turnId: string | null;
    seq: number;
    ts: string;
    tsMs: number;
    agent: string;
    approvalId: string;
    data: Record<string, unknown>;
    optionKinds: Map<string, string>;
  }> = [];

  const touchedThreads = new Set<string>();
  const stats: TraceRsiWindowStats = {
    eventsScanned: 0,
    threadsTouched: 0,
    turnsStarted: 0,
    turnErrors: 0,
    approvalsRequested: 0,
    autoCompacts: 0,
    retries: 0,
    failovers: 0,
    softfails: 0,
    interruptEvents: 0,
  };

  const errorClusters = new Map<string, ClusterBucket>();
  const compactClusters = new Map<string, ClusterBucket>();
  const resilienceClusters = new Map<string, ClusterBucket>();
  const softfailClusters = new Map<string, ClusterBucket>();
  const softfailSeen = new Set<string>();

  type InterruptPoint = { tsMs: number; ts: string; seq: number; kind: 'cancel' | 'resend'; snippet: string; turnKey: string };
  const interruptsByThread = new Map<string, InterruptPoint[]>();
  const seenCancelTurns = new Set<string>();
  const lastHumanTurnByThread = new Map<string, { norm: string; tsMs: number }>();

  const recordInterrupt = (threadId: string, point: InterruptPoint): void => {
    const list = interruptsByThread.get(threadId) ?? [];
    list.push(point);
    interruptsByThread.set(threadId, list);
  };

  const softfailTypeSet = new Set<string>(SOFTFAIL_EVENT_TYPES);
  let softfailObserved = false;

  for (const row of coreEvents) {
    const tsMs = Date.parse(row.ts);
    if (!Number.isFinite(tsMs) || tsMs < sinceMs || tsMs > nowMs) continue;
    const thread = threads.get(row.thread_id);
    if (isCopiedHistory(thread, tsMs)) continue;
    const agent = thread?.agent ?? 'unknown';
    const data = parseData(row.data);

    stats.eventsScanned += 1;
    touchedThreads.add(row.thread_id);

    if (row.type === 'turn.started') {
      stats.turnsStarted += 1;
      const isBackground = data.background === true || data.autoCompact === true || data.handover === true || data.control === true;
      if (!isBackground && typeof data.text === 'string' && data.text.trim()) {
        const norm = normalizePattern(data.text, 120);
        const prev = lastHumanTurnByThread.get(row.thread_id);
        if (prev && prev.norm === norm && tsMs - prev.tsMs <= TRACE_RSI_INTERRUPT_WINDOW_MS) {
          recordInterrupt(row.thread_id, {
            tsMs, ts: row.ts, seq: row.seq, kind: 'resend', snippet: sanitizeTraceText(data.text, MAX_SNIPPET_CHARS),
            turnKey: `resend:${row.thread_id}:${row.seq}`,
          });
        }
        lastHumanTurnByThread.set(row.thread_id, { norm, tsMs });
      }
      continue;
    }

    if (row.type === 'turn.done') {
      if (row.turn_id) endedTurns.add(`${row.thread_id}:${row.turn_id}`);
      if (isCancelTurnDone(data)) {
        const turnKey = row.turn_id ? `${row.thread_id}:${row.turn_id}` : `${row.thread_id}:${row.seq}`;
        if (!seenCancelTurns.has(turnKey)) {
          seenCancelTurns.add(turnKey);
          stats.interruptEvents += 1;
          recordInterrupt(row.thread_id, {
            tsMs, ts: row.ts, seq: row.seq, kind: 'cancel', snippet: 'turn cancelled', turnKey,
          });
        }
      }
      if (data.autoCompact === true) {
        stats.autoCompacts += 1;
        const outcome = typeof data.autoCompactOutcome === 'string'
          ? data.autoCompactOutcome
          : typeof data.outcome === 'string' ? data.outcome : '';
        const reasonCode = typeof data.reasonCode === 'string' && data.reasonCode ? data.reasonCode : null;
        const circuitOpen = data.circuitOpen === true;
        const ineffectiveStreak = typeof data.ineffectiveStreak === 'number' ? data.ineffectiveStreak : 0;
        const anomalous = outcome === 'timeout' || outcome === 'failed' || circuitOpen || Boolean(reasonCode) || ineffectiveStreak > 0;
        if (anomalous) {
          const kindLabel = circuitOpen
            ? (reasonCode ?? 'compaction_loop_detected')
            : reasonCode ?? (outcome === 'timeout' ? 'compact_timeout' : outcome === 'failed' ? 'compact_failed' : 'ineffective_compaction');
          const key = `${agent}::${kindLabel}`;
          const pattern = `${agent} / ${kindLabel}`;
          const bucket = getOrCreateBucket(compactClusters, key, pattern);
          bucket.count += 1;
          bucket.threads.add(row.thread_id);
          bucket.extra.circuitOpen = Boolean(bucket.extra.circuitOpen) || circuitOpen;
          bucket.extra.reasonCode = kindLabel;
          bucket.extra.agent = agent;
          addSample(bucket.samples, makeSample(row.thread_id, row.seq, row.ts, agent,
            `outcome=${outcome || 'unknown'} streak=${ineffectiveStreak} circuitOpen=${circuitOpen} reason=${kindLabel}`));
        }
      }
      continue;
    }

    if (row.type === 'turn.interrupted') {
      if (row.turn_id) endedTurns.add(`${row.thread_id}:${row.turn_id}`);
      const turnKey = row.turn_id ? `${row.thread_id}:${row.turn_id}` : `${row.thread_id}:${row.seq}`;
      if (!seenCancelTurns.has(turnKey)) {
        seenCancelTurns.add(turnKey);
        stats.interruptEvents += 1;
        recordInterrupt(row.thread_id, {
          tsMs, ts: row.ts, seq: row.seq, kind: 'cancel',
          snippet: sanitizeTraceText(data.message ?? data.code ?? 'turn interrupted', MAX_SNIPPET_CHARS),
          turnKey,
        });
      }
      continue;
    }

    if (row.type === 'turn.error') {
      if (row.turn_id) endedTurns.add(`${row.thread_id}:${row.turn_id}`);
      stats.turnErrors += 1;
      const code = typeof data.code === 'string' && data.code.trim() ? data.code.trim() : 'error';
      const message = typeof data.message === 'string' ? data.message : (typeof data.error === 'string' ? data.error : '');
      const normMsg = normalizePattern(message || code);
      const key = `${code.toLowerCase()}::${normMsg.toLowerCase()}`;
      const pattern = code && !normMsg.toLowerCase().startsWith(code.toLowerCase()) ? `[${code}] ${normMsg}` : normMsg;
      const bucket = getOrCreateBucket(errorClusters, key, clipText(pattern, MAX_PATTERN_CHARS));
      bucket.count += 1;
      bucket.threads.add(row.thread_id);
      bucket.extra.code = code;
      addSample(bucket.samples, makeSample(row.thread_id, row.seq, row.ts, agent, message || code));

      if (isCancelTurnError(data)) {
        const turnKey = row.turn_id ? `${row.thread_id}:${row.turn_id}` : `${row.thread_id}:${row.seq}`;
        if (!seenCancelTurns.has(turnKey)) {
          seenCancelTurns.add(turnKey);
          stats.interruptEvents += 1;
          recordInterrupt(row.thread_id, {
            tsMs, ts: row.ts, seq: row.seq, kind: 'cancel',
            snippet: sanitizeTraceText(message || code, MAX_SNIPPET_CHARS),
            turnKey,
          });
        }
      }
      continue;
    }

    if (row.type === 'approval.request') {
      const answeredAuto = data.autoResolved === true;
      const approvalId = typeof data.approvalId === 'string' ? data.approvalId : '';
      if (!approvalId || answeredAuto) continue;
      stats.approvalsRequested += 1;
      const optionKinds = new Map<string, string>();
      if (Array.isArray(data.options)) {
        for (const opt of data.options) {
          if (opt && typeof opt === 'object') {
            const rec = opt as Record<string, unknown>;
            if (typeof rec.optionId === 'string' && typeof rec.kind === 'string') {
              optionKinds.set(rec.optionId, rec.kind);
            }
          }
        }
      }
      approvalRequests.push({
        threadId: row.thread_id,
        turnId: row.turn_id,
        seq: row.seq,
        ts: row.ts,
        tsMs,
        agent,
        approvalId,
        data,
        optionKinds,
      });
      continue;
    }

    if (row.type === 'approval.resolved') {
      const approvalId = typeof data.approvalId === 'string' ? data.approvalId : '';
      if (!approvalId) continue;
      const key = `${row.thread_id}:${approvalId}`;
      const existing = approvalResolutions.get(key);
      if (!existing || tsMs < existing.tsMs) {
        approvalResolutions.set(key, { tsMs, data });
      }
    }
  }

  // Evaluate approval friction (long wait >=15m resolved or still pending, or rejected).
  const approvalClusters = new Map<string, ClusterBucket>();
  let totalApprovalFriction = 0;
  for (const req of approvalRequests) {
    const res = approvalResolutions.get(`${req.threadId}:${req.approvalId}`);
    const answeredBy = res?.data.answeredBy && typeof res.data.answeredBy === 'object'
      ? (res.data.answeredBy as Record<string, unknown>).kind
      : null;
    if (answeredBy === 'readonly_gate' || answeredBy === 'permission_mode') continue;

    const waitMs = res ? Math.max(0, res.tsMs - req.tsMs) : Math.max(0, nowMs - req.tsMs);
    const rejected = res ? isRejectedApproval(res.data, req.optionKinds) : false;
    const turnEnded = Boolean(req.turnId && endedTurns.has(`${req.threadId}:${req.turnId}`));
    const longWaitResolved = Boolean(res && waitMs >= TRACE_RSI_APPROVAL_WAIT_MS);
    const longWaitPending = !res && !turnEnded && waitMs >= TRACE_RSI_APPROVAL_WAIT_MS;
    if (!rejected && !longWaitResolved && !longWaitPending) continue;

    totalApprovalFriction += 1;
    const cmdRaw = extractCommandTitle(req.data);
    const pattern = normalizePattern(cmdRaw);
    const bucket = getOrCreateBucket(approvalClusters, pattern.toLowerCase(), pattern);
    bucket.count += 1;
    bucket.threads.add(req.threadId);
    const waitMin = Math.round(waitMs / 60_000);
    bucket.extra.rejectedCount = Number(bucket.extra.rejectedCount ?? 0) + (rejected ? 1 : 0);
    bucket.extra.pendingCount = Number(bucket.extra.pendingCount ?? 0) + (longWaitPending ? 1 : 0);
    bucket.extra.longWaitCount = Number(bucket.extra.longWaitCount ?? 0) + (longWaitResolved ? 1 : 0);
    bucket.extra.maxWaitMin = Math.max(Number(bucket.extra.maxWaitMin ?? 0), waitMin);
    const reasonTag = rejected ? '已拒绝' : longWaitPending ? `未决 ${waitMin}m` : `等待 ${waitMin}m`;
    addSample(bucket.samples, makeSample(req.threadId, req.seq, req.ts, req.agent, `${reasonTag} · ${cmdRaw}`));
  }

  for (const row of extraEvents) {
    const tsMs = Date.parse(row.ts);
    if (!Number.isFinite(tsMs) || tsMs < sinceMs || tsMs > nowMs) continue;
    const thread = threads.get(row.thread_id);
    if (isCopiedHistory(thread, tsMs)) continue;
    const agent = thread?.agent ?? 'unknown';
    const data = parseData(row.data);
    const model = (typeof data.model === 'string' && data.model.trim()) ? data.model.trim() : (thread?.model ?? 'default');

    // Core query already counted events that also matched softFail flag; avoid double-counting eventsScanned.
    const isCoreType = row.type === 'turn.started' || row.type === 'turn.done' || row.type === 'turn.error'
      || row.type === 'turn.interrupted' || row.type === 'approval.request' || row.type === 'approval.resolved';
    if (!isCoreType) {
      stats.eventsScanned += 1;
      touchedThreads.add(row.thread_id);
    }

    if (row.type === 'turn.retry') {
      stats.retries += 1;
      const key = `${agent}::${model}`;
      const pattern = `${agent}/${model}`;
      const bucket = getOrCreateBucket(resilienceClusters, key, pattern);
      bucket.count += 1;
      bucket.threads.add(row.thread_id);
      bucket.extra.retryCount = Number(bucket.extra.retryCount ?? 0) + 1;
      bucket.extra.agent = agent;
      bucket.extra.model = model;
      const attempt = typeof data.attempt === 'number' ? data.attempt : '?';
      const max = typeof data.max === 'number' ? data.max : '?';
      addSample(bucket.samples, makeSample(row.thread_id, row.seq, row.ts, agent, `turn.retry attempt=${attempt}/${max}`));
    } else if (row.type === 'turn.failover') {
      stats.failovers += 1;
      const target = data.target && typeof data.target === 'object' ? data.target as Record<string, unknown> : null;
      const targetLabel = target
        ? `${typeof target.agent === 'string' ? target.agent : 'unknown'}/${typeof target.model === 'string' ? target.model : 'default'}`
        : 'unknown';
      const key = `${agent}::${model}`;
      const pattern = `${agent}/${model}`;
      const bucket = getOrCreateBucket(resilienceClusters, key, pattern);
      bucket.count += 1;
      bucket.threads.add(row.thread_id);
      bucket.extra.failoverCount = Number(bucket.extra.failoverCount ?? 0) + 1;
      bucket.extra.agent = agent;
      bucket.extra.model = model;
      addSample(bucket.samples, makeSample(row.thread_id, row.seq, row.ts, agent, `turn.failover -> ${targetLabel}`));
    } else if (row.type === 'context.compaction') {
      const status = typeof data.status === 'string' ? data.status.toLowerCase() : '';
      const hasError = Boolean(data.error) || status === 'failed' || status === 'error' || status === 'timeout' || status === 'cancelled' || status === 'canceled';
      if (data.automatic === true && status === 'completed') stats.autoCompacts += 1;
      if (hasError) {
        if (data.automatic === true) stats.autoCompacts += 1;
        const label = `context.compaction:${status || 'error'}`;
        const bucket = getOrCreateBucket(compactClusters, `${agent}::${label}`, `${agent} / ${label}`);
        bucket.count += 1;
        bucket.threads.add(row.thread_id);
        bucket.extra.reasonCode = label;
        bucket.extra.agent = agent;
        addSample(bucket.samples, makeSample(row.thread_id, row.seq, row.ts, agent, data.error ?? label));
      }
    }

    const kindStr = typeof data.kind === 'string' ? data.kind.toLowerCase() : '';
    const isSoftfail = softfailTypeSet.has(row.type)
      || data.softFail === true
      || data.softfail === true
      || ((row.type === 'agent.notice' || row.type === 'agent.warning') && (kindStr === 'softfail' || kindStr === 'soft_fail' || kindStr === 'soft_failure'));
    if (isSoftfail) {
      const eventKey = `${row.thread_id}:${row.seq}`;
      if (!softfailSeen.has(eventKey)) {
        softfailSeen.add(eventKey);
        softfailObserved = true;
        stats.softfails += 1;
        const reason = data.reason ?? data.code ?? data.detector ?? data.kind ?? data.message ?? row.type;
        const pattern = normalizePattern(reason);
        const bucket = getOrCreateBucket(softfailClusters, pattern.toLowerCase(), pattern);
        bucket.count += 1;
        bucket.threads.add(row.thread_id);
        addSample(bucket.samples, makeSample(row.thread_id, row.seq, row.ts, agent, data.message ?? reason));
      }
    }
  }

  stats.threadsTouched = touchedThreads.size;

  const findings: TraceRsiFinding[] = [];

  // 1. turn_error
  for (const bucket of errorClusters.values()) {
    const severity: TraceRsiSeverity = bucket.count >= 3 || bucket.threads.size >= 2 ? 'high' : 'medium';
    findings.push({
      id: `turn_error:${findings.length + 1}`,
      signal: 'turn_error',
      severity,
      title: `轮次失败簇：${clipText(bucket.pattern, 64)}`,
      pattern: bucket.pattern,
      count: bucket.count,
      denominator: Math.max(stats.turnsStarted, bucket.count),
      denominatorLabel: stats.turnsStarted > 0 ? '窗口内发起轮次' : '窗口内错误记录',
      affectedThreads: bucket.threads.size,
      samples: bucket.samples,
      suggestion: suggestionFor('turn_error', bucket.pattern, bucket.extra),
      meta: { code: typeof bucket.extra.code === 'string' ? bucket.extra.code : null },
    });
  }

  // 2. approval_friction
  for (const bucket of approvalClusters.values()) {
    const rejectedCount = Number(bucket.extra.rejectedCount ?? 0);
    const pendingCount = Number(bucket.extra.pendingCount ?? 0);
    const maxWaitMin = Number(bucket.extra.maxWaitMin ?? 0);
    const severity: TraceRsiSeverity = pendingCount > 0 || rejectedCount >= 3 || maxWaitMin >= 30 ? 'high' : 'medium';
    const meta = {
      rejectedCount,
      pendingCount,
      longWaitCount: Number(bucket.extra.longWaitCount ?? 0),
      maxWaitMin,
    };
    const parts: string[] = [];
    if (meta.longWaitCount > 0) parts.push(`长等≥15m ${meta.longWaitCount}`);
    if (pendingCount > 0) parts.push(`未决≥15m ${pendingCount}`);
    if (rejectedCount > 0) parts.push(`拒绝 ${rejectedCount}`);
    findings.push({
      id: `approval_friction:${findings.length + 1}`,
      signal: 'approval_friction',
      severity,
      title: `审批热点：${clipText(bucket.pattern, 56)}（${parts.join(' / ')}）`,
      pattern: bucket.pattern,
      count: bucket.count,
      denominator: Math.max(stats.approvalsRequested, totalApprovalFriction, bucket.count),
      denominatorLabel: '窗口内审批请求',
      affectedThreads: bucket.threads.size,
      samples: bucket.samples,
      suggestion: suggestionFor('approval_friction', bucket.pattern, meta),
      meta,
    });
  }

  // 3. compact_anomaly
  for (const bucket of compactClusters.values()) {
    const circuitOpen = bucket.extra.circuitOpen === true;
    const severity: TraceRsiSeverity = circuitOpen || bucket.count >= 2 ? 'high' : 'medium';
    findings.push({
      id: `compact_anomaly:${findings.length + 1}`,
      signal: 'compact_anomaly',
      severity,
      title: `自动压缩异常：${clipText(bucket.pattern, 60)}${circuitOpen ? '（触发熔断）' : ''}`,
      pattern: bucket.pattern,
      count: bucket.count,
      denominator: Math.max(stats.autoCompacts, bucket.count),
      denominatorLabel: '窗口内自动压缩记录',
      affectedThreads: bucket.threads.size,
      samples: bucket.samples,
      suggestion: suggestionFor('compact_anomaly', bucket.pattern, bucket.extra),
      meta: {
        circuitOpen,
        reasonCode: typeof bucket.extra.reasonCode === 'string' ? bucket.extra.reasonCode : null,
      },
    });
  }

  // 4. resilience_churn
  const totalResilience = stats.retries + stats.failovers;
  for (const bucket of resilienceClusters.values()) {
    const retryCount = Number(bucket.extra.retryCount ?? 0);
    const failoverCount = Number(bucket.extra.failoverCount ?? 0);
    const severity: TraceRsiSeverity = failoverCount > 0 || bucket.count >= 5 ? 'high' : 'medium';
    const meta = {
      retryCount,
      failoverCount,
      agent: typeof bucket.extra.agent === 'string' ? bucket.extra.agent : 'unknown',
      model: typeof bucket.extra.model === 'string' ? bucket.extra.model : 'default',
    };
    findings.push({
      id: `resilience_churn:${findings.length + 1}`,
      signal: 'resilience_churn',
      severity,
      title: `重试/切换：${bucket.pattern}（重试 ${retryCount} / 切换 ${failoverCount}）`,
      pattern: bucket.pattern,
      count: bucket.count,
      denominator: Math.max(stats.turnsStarted, totalResilience, bucket.count),
      denominatorLabel: stats.turnsStarted > 0 ? '窗口内发起轮次' : '窗口内重试与切换',
      affectedThreads: bucket.threads.size,
      samples: bucket.samples,
      suggestion: suggestionFor('resilience_churn', bucket.pattern, meta),
      meta,
    });
  }

  // 5. softfail (only emitted when observed)
  if (softfailObserved) {
    for (const bucket of softfailClusters.values()) {
      const severity: TraceRsiSeverity = bucket.count >= 3 ? 'high' : 'medium';
      findings.push({
        id: `softfail:${findings.length + 1}`,
        signal: 'softfail',
        severity,
        title: `软失败空转：${clipText(bucket.pattern, 60)}`,
        pattern: bucket.pattern,
        count: bucket.count,
        denominator: Math.max(stats.turnsStarted, stats.softfails, bucket.count),
        denominatorLabel: stats.turnsStarted > 0 ? '窗口内发起轮次' : '窗口内软失败观测',
        affectedThreads: bucket.threads.size,
        samples: bucket.samples,
        suggestion: suggestionFor('softfail', bucket.pattern),
      });
    }
  }

  // 6. user_interrupts (sliding 10-minute burst >= 3 on the same thread)
  for (const [threadId, points] of interruptsByThread) {
    points.sort((a, b) => a.tsMs - b.tsMs || a.seq - b.seq);
    let left = 0;
    let peak = 0;
    let bestStart = 0;
    let bestEnd = 0;
    for (let right = 0; right < points.length; right += 1) {
      while (points[right]!.tsMs - points[left]!.tsMs > TRACE_RSI_INTERRUPT_WINDOW_MS) left += 1;
      const windowCount = right - left + 1;
      if (windowCount > peak) {
        peak = windowCount;
        bestStart = left;
        bestEnd = right;
      }
    }
    if (peak < TRACE_RSI_MIN_INTERRUPT_BURST) continue;

    const thread = threads.get(threadId);
    const agent = thread?.agent ?? 'unknown';
    const burst = points.slice(bestStart, bestEnd + 1);
    const cancels = points.filter((p) => p.kind === 'cancel').length;
    const resends = points.filter((p) => p.kind === 'resend').length;
    const samples: TraceRsiSample[] = [];
    for (const point of burst) {
      addSample(samples, makeSample(threadId, point.seq, point.ts, agent, point.snippet));
    }
    const titleSnippet = sanitizeTraceText(thread?.title ?? threadId, 48);
    const pattern = `会话 ${titleSnippet}（${agent}）10 分钟内取消/重发 ${peak} 次（取消 ${cancels} / 重发 ${resends}）`;
    const severity: TraceRsiSeverity = peak >= 5 || points.length >= 5 ? 'high' : 'medium';
    findings.push({
      id: `user_interrupts:${findings.length + 1}`,
      signal: 'user_interrupts',
      severity,
      title: `高频打断：${titleSnippet}（峰值 ${peak} 次/10m）`,
      pattern,
      count: points.length,
      denominator: Math.max(stats.turnsStarted, points.length),
      denominatorLabel: stats.turnsStarted > 0 ? '窗口内发起轮次' : '窗口内打断记录',
      affectedThreads: 1,
      samples,
      suggestion: suggestionFor('user_interrupts', pattern),
      meta: { peakIn10m: peak, cancels, resends },
    });
  }

  const ordered = capFindings(findings);
  const bySignal = emptyBySignal();
  for (const item of ordered) bySignal[item.signal] += 1;

  const base: Omit<TraceRsiReport, 'markdown'> = {
    id: randomUUID(),
    version: 1,
    generatedAt: new Date(nowMs).toISOString(),
    hours,
    window: { since: sinceIso, until: untilIso },
    stats,
    findings: ordered,
    bySignal,
    softfailObserved,
  };
  return { ...base, markdown: renderTraceRsiMarkdown(base) };
}

function readStoredReports(store: Store): TraceRsiReport[] {
  try {
    const raw = store.hubSetting<unknown>(TRACE_RSI_SETTINGS_KEY, []);
    if (!Array.isArray(raw)) return [];
    return raw.filter((item): item is TraceRsiReport => (
      Boolean(item) && typeof item === 'object' && typeof (item as TraceRsiReport).id === 'string'
      && typeof (item as TraceRsiReport).generatedAt === 'string'
    ));
  } catch {
    return [];
  }
}

export function toTraceRsiHistoryItem(report: TraceRsiReport): TraceRsiHistoryItem {
  const highCount = report.findings.filter((item) => item.severity === 'high').length;
  return {
    id: report.id,
    generatedAt: report.generatedAt,
    hours: report.hours,
    since: report.window.since,
    until: report.window.until,
    findingCount: report.findings.length,
    highCount,
    bySignal: report.bySignal,
  };
}

export function readTraceRsiState(store: Store): TraceRsiState {
  const reports = readStoredReports(store);
  return {
    latest: reports[0] ?? null,
    history: reports.map(toTraceRsiHistoryItem),
    count: reports.length,
  };
}

export function runAndSaveTraceRsi(store: Store, options: ScanTraceRsiOptions = {}): TraceRsiReport {
  const report = scanTraceRsi(store, options);
  const existing = readStoredReports(store);
  const next = [report, ...existing.filter((item) => item.id !== report.id)].slice(0, TRACE_RSI_MAX_REPORTS);
  store.saveHubSetting(TRACE_RSI_SETTINGS_KEY, next);
  return report;
}
