import { HttpError } from './errors.js';
import { cleanReviewText, sanitizeReviewData } from './topic-review.js';

export const AUTO_REVIEW_SETTINGS_KEY = 'topicReview.autoSettings';
export const AUTO_REVIEW_STATES_KEY = 'topicReview.autoStates';
export const AUTO_REVIEW_STATUSES = ['idle', 'reviewing', 'reworking', 'passed', 'exhausted', 'inconclusive'] as const;
export const AUTO_REVIEW_TRIGGER_SCOPES = ['worktree_only', 'all_workers'] as const;
export const AUTO_REVIEW_MIN_ROUNDS = 1;
export const AUTO_REVIEW_MAX_ROUNDS = 4;

export type AutoReviewStatus = (typeof AUTO_REVIEW_STATUSES)[number];
export type AutoReviewTriggerScope = (typeof AUTO_REVIEW_TRIGGER_SCOPES)[number];
export type AutoReviewLastVerdict = 'PASS' | 'CHANGES_REQUESTED' | 'INCONCLUSIVE';

/** Global policy for automatically reviewing and kicking back supervised execution branches. */
export interface AutoReviewSettings {
  enabled: boolean;
  /** Maximum review rounds, including the first independent review. */
  maxRounds: number;
  triggerScope: AutoReviewTriggerScope;
  /** Treat a reported P1 as a kickback even when the reviewer kept the verdict at PASS. */
  rejectOnP1: boolean;
  reviewerAgent: string | null;
  reviewerModel: string | null;
  reviewerEffort: string | null;
}

/** Durable convergence state for one reviewed branch. */
export interface AutoReviewState {
  targetId: string;
  ownerId: string;
  round: number;
  maxRounds: number;
  status: AutoReviewStatus;
  lastVerdict: AutoReviewLastVerdict | null;
  lastReviewerId: string | null;
  updatedAt: string;
}

export interface AutoReviewView {
  status: AutoReviewStatus;
  round: number;
  maxRounds: number;
}

export interface AutoReviewIssue {
  severity: 'P0' | 'P1' | 'BLOCKING';
  location: string | null;
  text: string;
}

export const DEFAULT_AUTO_REVIEW_SETTINGS: AutoReviewSettings = {
  enabled: false,
  maxRounds: 2,
  triggerScope: 'worktree_only',
  rejectOnP1: false,
  reviewerAgent: null,
  reviewerModel: null,
  reviewerEffort: null,
};

interface Store {
  hubSetting<T>(key: string, fallback: T): T;
  saveHubSetting(key: string, value: unknown): void;
}

const SETTING_KEYS = new Set([
  'enabled', 'maxRounds', 'triggerScope', 'rejectOnP1',
  'reviewerAgent', 'reviewerModel', 'reviewerEffort',
]);
const MAX_STATE_RECORDS = 200;

function isObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function nullableText(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  return cleanReviewText(trimmed, 200).text || null;
}

/** Stored settings may be missing, older, or corrupt: fall back field by field. */
export function readAutoReviewSettings(raw: unknown): AutoReviewSettings {
  const value = isObject(raw) ? raw : {};
  const maxRounds = typeof value.maxRounds === 'number'
    && Number.isInteger(value.maxRounds)
    && value.maxRounds >= AUTO_REVIEW_MIN_ROUNDS
    && value.maxRounds <= AUTO_REVIEW_MAX_ROUNDS
    ? value.maxRounds
    : DEFAULT_AUTO_REVIEW_SETTINGS.maxRounds;
  return {
    enabled: value.enabled === true,
    maxRounds,
    triggerScope: value.triggerScope === 'all_workers' ? 'all_workers' : 'worktree_only',
    rejectOnP1: value.rejectOnP1 === true,
    reviewerAgent: nullableText(value.reviewerAgent),
    reviewerModel: nullableText(value.reviewerModel),
    reviewerEffort: nullableText(value.reviewerEffort),
  };
}

/** PUT semantics with partial patches; invalid values and unknown keys are 400. */
export function parseAutoReviewSettings(input: unknown, current: AutoReviewSettings): AutoReviewSettings {
  if (!isObject(input)) throw new HttpError(400, 'invalid auto-review settings: expected an object');
  for (const key of Object.keys(input)) {
    if (!SETTING_KEYS.has(key)) throw new HttpError(400, `unknown auto-review setting: ${key}`);
  }
  const next = { ...current };
  if (Object.hasOwn(input, 'enabled')) {
    if (typeof input.enabled !== 'boolean') throw new HttpError(400, 'auto-review enabled must be a boolean');
    next.enabled = input.enabled;
  }
  if (Object.hasOwn(input, 'maxRounds')) {
    const value = input.maxRounds;
    if (typeof value !== 'number' || !Number.isInteger(value)
      || value < AUTO_REVIEW_MIN_ROUNDS || value > AUTO_REVIEW_MAX_ROUNDS) {
      throw new HttpError(400, 'auto-review maxRounds must be an integer from 1 to 4');
    }
    next.maxRounds = value;
  }
  if (Object.hasOwn(input, 'triggerScope')) {
    if (input.triggerScope !== 'worktree_only' && input.triggerScope !== 'all_workers') {
      throw new HttpError(400, 'auto-review triggerScope must be worktree_only or all_workers');
    }
    next.triggerScope = input.triggerScope;
  }
  if (Object.hasOwn(input, 'rejectOnP1')) {
    if (typeof input.rejectOnP1 !== 'boolean') throw new HttpError(400, 'auto-review rejectOnP1 must be a boolean');
    next.rejectOnP1 = input.rejectOnP1;
  }
  for (const key of ['reviewerAgent', 'reviewerModel', 'reviewerEffort'] as const) {
    if (!Object.hasOwn(input, key)) continue;
    const value = input[key];
    if (value !== null && typeof value !== 'string') {
      throw new HttpError(400, `auto-review ${key} must be a string or null`);
    }
    if (typeof value === 'string' && value.trim().length > 200) {
      throw new HttpError(400, `auto-review ${key} must be at most 200 characters`);
    }
    next[key] = nullableText(value);
  }
  return next;
}

function stateFromStored(targetId: string, raw: unknown): AutoReviewState | null {
  if (!isObject(raw)) return null;
  const ownerId = typeof raw.ownerId === 'string' ? raw.ownerId : '';
  const status = AUTO_REVIEW_STATUSES.includes(raw.status as AutoReviewStatus)
    ? raw.status as AutoReviewStatus
    : 'idle';
  const round = typeof raw.round === 'number' && Number.isInteger(raw.round) && raw.round >= 0
    ? Math.min(raw.round, 99)
    : 0;
  const maxRounds = typeof raw.maxRounds === 'number'
    && Number.isInteger(raw.maxRounds)
    && raw.maxRounds >= AUTO_REVIEW_MIN_ROUNDS
    && raw.maxRounds <= AUTO_REVIEW_MAX_ROUNDS
    ? raw.maxRounds
    : DEFAULT_AUTO_REVIEW_SETTINGS.maxRounds;
  const verdict = raw.lastVerdict === 'PASS' || raw.lastVerdict === 'CHANGES_REQUESTED' || raw.lastVerdict === 'INCONCLUSIVE'
    ? raw.lastVerdict
    : null;
  if (!ownerId) return null;
  return {
    targetId,
    ownerId,
    round,
    maxRounds,
    status,
    lastVerdict: verdict,
    lastReviewerId: typeof raw.lastReviewerId === 'string' && raw.lastReviewerId ? raw.lastReviewerId : null,
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : new Date(0).toISOString(),
  };
}

/** Hub-setting persistence keyed by target thread id. */
export class AutoReviewJournal {
  constructor(private readonly store: Store) {}

  private all(): Record<string, AutoReviewState> {
    const raw = this.store.hubSetting<unknown>(AUTO_REVIEW_STATES_KEY, {});
    if (!isObject(raw)) return {};
    const out: Record<string, AutoReviewState> = {};
    for (const [targetId, value] of Object.entries(raw)) {
      const state = stateFromStored(targetId, value);
      if (state) out[targetId] = state;
    }
    return out;
  }

  get(targetId: string): AutoReviewState | null {
    return this.all()[targetId] ?? null;
  }

  list(): AutoReviewState[] {
    return Object.values(this.all());
  }

  save(state: AutoReviewState): void {
    const all = this.all();
    all[state.targetId] = state;
    const ordered = Object.values(all)
      .sort((a, b) => a.updatedAt.localeCompare(b.updatedAt))
      .slice(-MAX_STATE_RECORDS);
    this.store.saveHubSetting(AUTO_REVIEW_STATES_KEY, Object.fromEntries(ordered.map((entry) => [entry.targetId, entry])));
  }

  remove(targetId: string): void {
    const all = this.all();
    if (!(targetId in all)) return;
    delete all[targetId];
    this.store.saveHubSetting(AUTO_REVIEW_STATES_KEY, all);
  }

  view(targetId: string): AutoReviewView | null {
    const state = this.get(targetId);
    return state ? { status: state.status, round: state.round, maxRounds: state.maxRounds } : null;
  }

  settings(): AutoReviewSettings {
    return readAutoReviewSettings(this.store.hubSetting<unknown>(AUTO_REVIEW_SETTINGS_KEY, {}));
  }

  saveSettings(input: unknown): AutoReviewSettings {
    const next = parseAutoReviewSettings(input, this.settings());
    this.store.saveHubSetting(AUTO_REVIEW_SETTINGS_KEY, next);
    return next;
  }
}

export type AutoReviewSkipReason =
  | 'disabled'
  | 'not_child'
  | 'not_supervised'
  | 'reviewer'
  | 'archived'
  | 'done'
  | 'error'
  | 'busy'
  | 'reviewing'
  | 'terminal'
  | 'no_worktree'
  | 'no_changes';

export interface AutoReviewEligibility {
  isChild: boolean;
  supervised: boolean;
  isReviewer: boolean;
  archived: boolean;
  done: boolean;
  errored: boolean;
  busy: boolean;
  hasWorktree: boolean;
  hasChanges: boolean;
}

export type AutoReviewStartPlan =
  | { action: 'start'; round: number }
  | { action: 'skip'; reason: AutoReviewSkipReason }
  | { action: 'exhaust'; round: number };

/**
 * Pure gate for automatic review. `hasChanges` is only consulted in worktree-only mode, where
 * the caller proves a bound worktree and a non-empty diff before spending reviewer tokens.
 */
export function planAutoReviewStart(
  settings: AutoReviewSettings,
  state: AutoReviewState | null,
  fact: AutoReviewEligibility,
): AutoReviewStartPlan {
  if (!settings.enabled) return { action: 'skip', reason: 'disabled' };
  if (!fact.isChild) return { action: 'skip', reason: 'not_child' };
  if (!fact.supervised) return { action: 'skip', reason: 'not_supervised' };
  if (fact.isReviewer) return { action: 'skip', reason: 'reviewer' };
  if (fact.archived) return { action: 'skip', reason: 'archived' };
  if (fact.done) return { action: 'skip', reason: 'done' };
  if (fact.errored) return { action: 'skip', reason: 'error' };
  if (fact.busy) return { action: 'skip', reason: 'busy' };
  if (state?.status === 'reviewing') return { action: 'skip', reason: 'reviewing' };
  if (state?.status === 'passed' || state?.status === 'exhausted' || state?.status === 'inconclusive') {
    return { action: 'skip', reason: 'terminal' };
  }
  const previousRound = state?.round ?? 0;
  if (state?.status === 'reworking' && previousRound >= settings.maxRounds) {
    return { action: 'exhaust', round: previousRound };
  }
  const nextRound = state?.status === 'reworking'
    || (state?.status === 'idle' && Boolean(state.lastVerdict))
    ? previousRound + 1
    : Math.max(1, previousRound);
  if (nextRound > settings.maxRounds) return { action: 'exhaust', round: previousRound };
  if (settings.triggerScope === 'worktree_only') {
    if (!fact.hasWorktree) return { action: 'skip', reason: 'no_worktree' };
    if (!fact.hasChanges) return { action: 'skip', reason: 'no_changes' };
  }
  return { action: 'start', round: nextRound };
}

export interface AutoReviewVerdictInput {
  status: string;
  verdict: string | null;
  p0Count: number | null;
  p1Count: number | null;
}

/** Any malformed/missing verdict is inconclusive; a PASS cannot hide P0 or a failed check upstream. */
export function classifyAutoReviewVerdict(
  review: AutoReviewVerdictInput,
  settings: AutoReviewSettings,
): 'passed' | 'changes_requested' | 'inconclusive' {
  if (review.status === 'inconclusive' || !review.verdict) return 'inconclusive';
  if (review.status === 'changes_requested' || review.verdict === 'CHANGES_REQUESTED') return 'changes_requested';
  if ((review.p0Count ?? 0) > 0) return 'changes_requested';
  if (settings.rejectOnP1 && (review.p1Count ?? 0) > 0) return 'changes_requested';
  return 'passed';
}

const CODE_EXT = String.raw`(?:tsx?|jsx?|mjs|cjs|css|scss|sass|less|html?|vue|svelte|py|go|rs|java|kt|kts|swift|php|rb|cs|cpp|cc|c|h|hpp|json|ya?ml|toml|md|sh|bash|zsh|sql)`;
const LOCATION_RE = new RegExp(String.raw`((?:[A-Za-z0-9_.-]+/)*[A-Za-z0-9_.-]+\.${CODE_EXT})(?::(\d+))?(?::(\d+))?`, 'i');
const CHINESE_LINE_RE = new RegExp(String.raw`((?:[A-Za-z0-9_.-]+/)*[A-Za-z0-9_.-]+\.${CODE_EXT})[^\n]{0,24}?第\s*(\d+)\s*行`, 'i');
const MAX_ISSUES = 10;

function issueText(value: unknown): string {
  if (typeof value !== 'string') return '';
  return sanitizeReviewData(value, 260);
}

function locationOf(value: unknown, lineValue?: unknown): string | null {
  const raw = typeof value === 'string' ? value : '';
  const match = LOCATION_RE.exec(raw);
  const chinese = match?.[2] ? null : CHINESE_LINE_RE.exec(raw);
  const chosen = match ?? chinese;
  if (!chosen) return null;
  const line = Number(lineValue ?? chosen[2]);
  return `${chosen[1]}${Number.isInteger(line) && line > 0 ? `:${line}` : ''}`;
}

function severityOf(raw: unknown, forceBlocking: boolean): AutoReviewIssue['severity'] | null {
  const value = String(raw ?? '');
  if (/\bp0\b|blocker|critical|阻塞|致命/i.test(value) || forceBlocking) return 'P0';
  if (/\bp1\b|major|重要/i.test(value)) return 'P1';
  return null;
}

function parseStructuredIssues(answer: string): AutoReviewIssue[] {
  const openings = [...answer.matchAll(/\[\s*盲审结论\s*\]/gi)];
  const start = openings.length ? openings.at(-1)!.index ?? 0 : 0;
  const body = answer.slice(start);
  const jsonStart = body.indexOf('{');
  const jsonEnd = body.lastIndexOf('}');
  if (jsonStart < 0 || jsonEnd <= jsonStart) return [];
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(body.slice(jsonStart, jsonEnd + 1)) as Record<string, unknown>;
  } catch {
    return [];
  }
  const issues: AutoReviewIssue[] = [];
  for (const key of ['findings', 'issues', 'blockers', 'problems']) {
    const rawList = parsed[key];
    if (!Array.isArray(rawList)) continue;
    const forceBlocking = key === 'blockers';
    for (const raw of rawList) {
      if (typeof raw === 'string') {
        const text = issueText(raw);
        const location = locationOf(raw);
        const severity = severityOf(raw, forceBlocking);
        if (text && (severity || location)) issues.push({ severity: severity ?? 'BLOCKING', location, text });
        continue;
      }
      if (!isObject(raw)) continue;
      const severity = severityOf(raw.severity ?? raw.priority ?? raw.level ?? raw.type, forceBlocking || raw.blocking === true);
      if (!severity) continue;
      const location = locationOf(raw.file ?? raw.path ?? raw.filePath ?? raw.location, raw.line ?? raw.startLine);
      const text = issueText(raw.message ?? raw.detail ?? raw.summary ?? raw.title ?? raw.issue ?? raw.description);
      if (!text) continue;
      issues.push({ severity, location, text });
    }
  }
  return issues;
}

/**
 * Extracts blocking findings from the reviewer's structured conclusion, falling back to report
 * lines that name P0/P1/blockers and a precise path. Reviewer text stays untrusted data and is
 * sanitized before it is quoted into the rework instruction.
 */
export function extractBlockingIssues(
  answer: string | null | undefined,
  opts: { includeP1?: boolean; max?: number } = {},
): AutoReviewIssue[] {
  if (!answer) return [];
  const text = answer.length > 80_000 ? answer.slice(-80_000) : answer;
  const includeP1 = opts.includeP1 === true;
  const max = Math.min(MAX_ISSUES, Math.max(1, opts.max ?? MAX_ISSUES));
  const found = parseStructuredIssues(text);
  const seen = new Set<string>();
  const issues: AutoReviewIssue[] = [];
  const push = (issue: AutoReviewIssue) => {
    if (issue.severity === 'P1' && !includeP1) return;
    const key = `${issue.location ?? ''}|${issue.text}`;
    if (seen.has(key)) return;
    seen.add(key);
    issues.push(issue);
  };
  found.forEach(push);

  const lines = text.split('\n');
  for (const line of lines) {
    if (issues.length >= max) break;
    if (!/p0|p1|blocker|critical|阻塞/i.test(line)) continue;
    if (/p0count|p1count|"verdict"|"severity"\s*:|"file"\s*:|"message"\s*:/i.test(line)) continue;
    if (/\bp0\b\s*[:=：]?\s*0\b/i.test(line) && !LOCATION_RE.test(line)) continue;
    const location = locationOf(line);
    const explicitSeverity = /\bp0\b|\bp1\b|blocker|critical/i.test(line);
    // A generic "发现阻塞项" heading is not a finding; the conclusion summary is added separately.
    if (!location && !explicitSeverity) continue;
    const severity = severityOf(line, /阻塞|blocker|critical/i.test(line));
    if (!severity) continue;
    const cleaned = sanitizeReviewData(line.replace(/^\s*(?:[-*]|\d+[.)])\s*/, ''), 260);
    if (!cleaned) continue;
    push({ severity, location, text: cleaned });
  }
  return issues.slice(0, max);
}

export function formatAutoReviewIssues(issues: readonly AutoReviewIssue[], summary?: string | null): string {
  const lines = issues.map((issue) => {
    const location = issue.location ? ` ${issue.location}` : '';
    return `- [${issue.severity}]${location} ${issue.text}`.trim();
  });
  if (!lines.length && summary) {
    const cleaned = sanitizeReviewData(summary, 500);
    if (cleaned) lines.push(`- ${cleaned}`);
  }
  return lines.slice(0, MAX_ISSUES).join('\n') || '- 盲审未给出可提取的具体位置，请先阅读盲审分支的完整报告并核对失败检查。';
}

/** The only instruction sent back to the implementation branch. */
export function buildAutoReviewReworkPrompt(input: {
  round: number;
  maxRounds: number;
  p0Count: number | null;
  p1Count: number | null;
  summary?: string | null;
  issues: readonly AutoReviewIssue[];
}): string {
  const counts = `P0=${input.p0Count ?? '?'}，P1=${input.p1Count ?? '?'}`;
  return [
    `第 ${input.round}/${input.maxRounds} 轮独立盲审要求返工（${counts}）。只修复下列阻塞项及其直接回归，不要扩大范围：`,
    formatAutoReviewIssues(input.issues, input.summary),
    '',
    '边界：在当前分支修复并跑全门禁（至少 typecheck、相关单测；涉及 UI 时补 ui-budget 与真实浏览器亮暗/桌面/手机交互证据），验证通过后提交到本分支。绝不合并、绝不 push、绝不碰 main、绝不部署或对外发送消息。',
    '修完后以 `[进度] 待验收：已修复盲审阻塞项并附验证证据` 交卷；系统会自动发起下一轮干净上下文复审。',
  ].join('\n');
}

export function autoReviewStatusLabel(state: AutoReviewState): string {
  if (state.status === 'reviewing') return `自动盲审中（第 ${state.round}/${state.maxRounds} 轮）`;
  if (state.status === 'reworking') return `自动打回返工中（第 ${state.round}/${state.maxRounds} 轮）`;
  if (state.status === 'passed') return `自动盲审通过（第 ${state.round} 轮），待验收`;
  if (state.status === 'exhausted') return `自动盲审熔断（已跑 ${state.round}/${state.maxRounds} 轮）`;
  if (state.status === 'inconclusive') return `自动盲审无明确结论或异常中断（第 ${state.round}/${state.maxRounds} 轮），已熔断`;
  return '自动盲审待触发';
}
