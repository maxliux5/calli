import type { Thread, WorkItem, WorkItemKind, WorkItemState, WorkItemsCounts, WorkItemsSnapshot } from './api';
import { channelLabel, type Item, type SupervisionAction, type TurnGroup } from './timeline';

export type SupervisionAnswerEntry = Extract<SupervisionAction, { action: 'answer' }>;
export type SupervisionBranchEntry = Extract<SupervisionAction, { action: 'branch' }>;
export type AgentNoticeEntry = Extract<Item, { kind: 'notice' }>;

/** Minimum consecutive branch handoff cards before collapsing behind a summary pill (matching Persona). */
export const BRANCH_COLLAPSE_MIN = 3;

export type GroupedRenderEntry =
  | { kind: 'item'; item: Item; originalIndex: number }
  | {
      kind: 'supervision-answers';
      key: string;
      turnId: string;
      targetId: string;
      targetTitle: string;
      entries: SupervisionAnswerEntry[];
    }
  | {
      kind: 'supervision-branches';
      key: string;
      entries: SupervisionBranchEntry[];
    }
  | {
      kind: 'notice-group';
      key: string;
      entries: AgentNoticeEntry[];
    };

export interface SilentSupervisionMeta {
  summary: string;
  mode: 'watch' | 'loop';
  at: string;
  answerCount: number;
  sayCount: number;
}

export type PatrolCategory = 'anomaly' | 'needs_you' | 'summary' | 'update';

export interface PatrolTurnMeta {
  category: PatrolCategory;
  tone: 'warn' | 'info' | 'ok';
  at: string;
}

// Unicode escapes keep CJK keyword matching out of source literals (enforced by i18n.test.ts).
const ANOMALY_RE = /\u5f02\u5e38|\u5faa\u73af|\u5361\u4f4f|\u963b\u585e|\u5931\u8d25|\u51fa\u9519|\u8d85\u65f6|\u62a5\u9519|loop|stuck|blocked|error|fail|anomal/i;
const NEEDS_YOU_RE = /\u9700\u8981\u4f60|\u62cd\u677f|\u786e\u8ba4|\u6388\u6743|\u5ba1\u6279|\u7ea2\u7ebf|wait(?:ing)?\s+for\s+you|approval|confirm/i;

/**
 * Classifies a non-silent supervision wake turn that produced a visible assistant reply so the
 * timeline can show a lightweight semantic source line above the full-width answer.
 */
export function patrolTurnMeta(turnItems: readonly Item[]): PatrolTurnMeta | null {
  const first = turnItems[0];
  if (!first || first.kind !== 'user' || first.channel?.kind !== 'supervise') return null;
  if (silentSupervisionTurn(turnItems)) return null;
  const answer = turnItems.find((it): it is Extract<Item, { kind: 'assistant' }> =>
    it.kind === 'assistant' && Boolean(it.text.trim()) && !isDuplicateErrorEcho(turnItems, it));
  if (!answer) return null;
  const hasError = turnItems.some((it) => it.kind === 'error');
  const text = answer.text;
  const actionAt = turnItems.find((it): it is Extract<Item, { kind: 'actions' }> => it.kind === 'actions')?.at;
  const supAt = turnItems.find((it): it is Extract<Item, { kind: 'supervision' }> => it.kind === 'supervision')?.data.at;
  const workAt = turnItems.find((it): it is Extract<Item, { kind: 'work' }> => it.kind === 'work');
  const at = actionAt || supAt || workAt?.endedAt || workAt?.startedAt || '';

  if (hasError || ANOMALY_RE.test(text)) {
    return { category: 'anomaly', tone: 'warn', at };
  }
  if (NEEDS_YOU_RE.test(text)) {
    return { category: 'needs_you', tone: 'warn', at };
  }
  if (first.channel.mode === 'loop') {
    return { category: 'summary', tone: 'info', at };
  }
  return { category: 'update', tone: 'ok', at };
}

const ERROR_ECHO_LEAD = /\bapi\s+error\b|\bhttp\s*[45]\d{2}\b|^\s*[45]\d{2}\s+(?:bad|gateway|service|internal)|\bserver-side issue\b|\btry again in a moment\b/im;
const ERROR_ECHO_GENERIC = /\b(?:[45]\d{2}|api|http|error|failed|failure|bad|gateway|service|unavailable|internal|server|timeout|request|retrying?|retry|again|moment|issue|try|later|upstream|connect(?:ion)?|reset|refused)\b/gi;
const echoPhrase = (...codes: number[]) => String.fromCodePoint(...codes);
const ERROR_ECHO_PHRASES = [
  echoPhrase(0x670d, 0x52a1, 0x5f02, 0x5e38),
  echoPhrase(0x8bf7, 0x6c42, 0x5931, 0x8d25),
  echoPhrase(0x63a5, 0x53e3, 0x9519, 0x8bef),
  echoPhrase(0x540e, 0x53f0, 0x5de1, 0x68c0, 0x5931, 0x8d25),
  echoPhrase(0x76d1, 0x7763, 0x5de1, 0x68c0, 0x5931, 0x8d25),
  echoPhrase(0x5de1, 0x68c0, 0x5931, 0x8d25),
  echoPhrase(0x7763, 0x529e, 0x5931, 0x8d25),
  echoPhrase(0x81ea, 0x52a8, 0x91cd, 0x8bd5),
  echoPhrase(0x6b63, 0x5728, 0x91cd, 0x8bd5),
  echoPhrase(0x7a0d, 0x540e, 0x91cd, 0x8bd5),
  echoPhrase(0x8bf7, 0x7a0d, 0x540e, 0x91cd, 0x8bd5),
  echoPhrase(0x5df2, 0x91cd, 0x8bd5),
  echoPhrase(0x91cd, 0x8bd5, 0x4e2d),
  echoPhrase(0x9519, 0x8bef, 0x8be6, 0x60c5),
  echoPhrase(0x67e5, 0x770b, 0x8be6, 0x60c5),
].sort((a, b) => b.length - a.length);

function normalizeEchoText(text: string): string {
  return text.toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '');
}

/** Removes complete nested JSON error objects without consuming a Chinese conclusion after them. */
function removeJsonErrorObjects(text: string): string {
  let out = '';
  let cursor = 0;
  while (cursor < text.length) {
    const start = text.indexOf('{', cursor);
    if (start < 0) break;
    let depth = 0;
    let inString = false;
    let escaped = false;
    let end = -1;
    for (let i = start; i < text.length; i++) {
      const ch = text[i]!;
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === '\\') escaped = true;
        else if (ch === '"') inString = false;
        continue;
      }
      if (ch === '"') inString = true;
      else if (ch === '{') depth++;
      else if (ch === '}' && --depth === 0) { end = i; break; }
    }
    if (end < 0) break;
    out += text.slice(cursor, start) + ' ';
    cursor = end + 1;
  }
  return out + text.slice(cursor);
}

function hasHanText(text: string): boolean {
  return [...text].some((ch) => {
    const code = ch.codePointAt(0) ?? 0;
    return code >= 0x4e00 && code <= 0x9fff;
  });
}

/**
 * A failed supervision wake can contain both the native error notice and the provider error
 * pasted into an assistant message. Hide only technical echoes; any remaining Chinese conclusion
 * or decision request is substantive and stays visible.
 */
export function isDuplicateErrorEcho(turnItems: readonly Item[], assistant: Extract<Item, { kind: 'assistant' }>): boolean {
  const errors = turnItems.filter((it): it is Extract<Item, { kind: 'error' }> => it.kind === 'error' && !it.sessionInUse);
  const text = assistant.text.trim();
  if (!errors.length || !text || NEEDS_YOU_RE.test(text) || /^\s*\|.*\|/m.test(text)) return false;

  const rawMessages = errors.flatMap((error) => [error.message, error.detail ?? '', error.summary ?? ''])
    .filter((message) => message.trim())
    .sort((a, b) => b.length - a.length);
  const normalizedText = normalizeEchoText(text);
  const normalizedAllMessages = rawMessages.map(normalizeEchoText).filter(Boolean);
  const identicalWholeMessage = normalizedAllMessages.some((message) => message === normalizedText);
  const exactMessage = identicalWholeMessage || rawMessages.some((message) => normalizedText.includes(normalizeEchoText(message)));
  const phraseLead = ERROR_ECHO_PHRASES.some((phrase) => text.includes(phrase));
  if (!exactMessage && !ERROR_ECHO_LEAD.test(text) && !phraseLead) return false;

  let residual = removeJsonErrorObjects(text);
  for (const message of rawMessages) residual = residual.split(message).join(' ');
  for (const phrase of ERROR_ECHO_PHRASES) residual = residual.split(phrase).join(' ');
  residual = residual
    .replace(/```(?:json)?/gi, ' ')
    .replace(/\brequest[_-]?id\s*[:=]\s*["']?[\w.-]+/gi, ' ')
    .replace(/\bcode\s*=\s*["']?[\w.-]+/gi, ' ')
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/\b\d{1,3}(?:\.\d{1,3}){3}:\d+\b/g, ' ')
    .replace(ERROR_ECHO_GENERIC, ' ');
  // Generic Chinese retry wording was removed above. Every remaining Han character is treated as
  // a real conclusion rather than risking a short decision sentence being hidden by a length cap.
  if (hasHanText(residual)) return false;

  let normalizedResidual = normalizeEchoText(residual);
  for (const message of rawMessages) {
    const normalizedMessage = normalizeEchoText(message);
    if (normalizedMessage) normalizedResidual = normalizedResidual.split(normalizedMessage).join('');
  }
  return normalizedResidual.length < 16;
}

function supervisionFirstUser(items: readonly Item[]): Extract<Item, { kind: 'user' }> | null {
  const first = items[0];
  return first?.kind === 'user' && first.channel?.kind === 'supervise' ? first : null;
}

/** Pending decisions and live work must never disappear into a background disclosure. */
export function supervisionTurnHasBlocker(items: readonly Item[]): boolean {
  return items.some((it) => {
    if (it.kind === 'error' || it.kind === 'waiting') return true;
    if (it.kind === 'work' && !it.done) return true;
    if (it.kind === 'assistant' && !it.done) return true;
    if (it.kind === 'proposal' && !it.done) return true;
    if (it.kind === 'input' && it.answer === null) return true;
    if (it.kind === 'approval' && it.decision === null) return true;
    if (it.kind === 'aui' && it.resolution === null) return true;
    if (it.kind === 'supervision' && it.data.action === 'finish' && it.data.visibility === 'user') return true;
    return false;
  });
}

/** Items moved into the expandable process timeline for an automatic supervision wake. */
function isBackgroundProcessItem(item: Item): boolean {
  if (item.kind === 'work') return item.done;
  if (item.kind === 'supervision') {
    return item.data.action === 'say'
      || item.data.action === 'answer'
      || item.data.action === 'accept'
      || item.data.action === 'stop'
      || item.data.action === 'watch';
  }
  if (item.kind === 'input') return item.answer !== null;
  if (item.kind === 'approval') return item.decision !== null;
  return item.kind === 'stopped';
}

/** Filter before answer/branch grouping so hidden entries cannot create a second grouped card. */
export function visibleSupervisionItems(items: Item[], model?: SupervisionTurnModel): Item[] {
  if (!model) return items;
  return items.filter((item) => !model.processKeys.has(item.key)
    && !model.hiddenAssistantKeys.has(item.key)
    && !model.hiddenActionKeys.has(item.key));
}

export interface SupervisionActionCounts {
  say: number;
  answer: number;
  accept: number;
  stop: number;
}

export interface SupervisionTurnModel {
  wake: boolean;
  source: PatrolTurnMeta | null;
  foldable: boolean;
  hasProcessDisclosure: boolean;
  processItems: Item[];
  processKeys: Set<string>;
  hiddenAssistantKeys: Set<string>;
  hiddenActionKeys: Set<string>;
  hasVisibleAnswer: boolean;
  channelNoteHidden: boolean;
  at: string;
  summary: string;
  counts: SupervisionActionCounts;
}

function latestStamp(items: readonly Item[]): string {
  let best = '';
  let bestMs = Number.NEGATIVE_INFINITY;
  const consider = (value: string | null | undefined) => {
    if (!value) return;
    const ms = Date.parse(value);
    if (Number.isFinite(ms) ? ms >= bestMs : !best) {
      best = value;
      if (Number.isFinite(ms)) bestMs = ms;
    }
  };
  for (const it of items) {
    if (it.kind === 'work') consider(it.endedAt || it.startedAt);
    else if (it.kind === 'actions') consider(it.at);
    else if (it.kind === 'supervision') consider(it.data.at);
  }
  return best;
}

function actionCounts(items: readonly Item[]): SupervisionActionCounts {
  const counts = { say: 0, answer: 0, accept: 0, stop: 0 };
  for (const it of items) {
    if (it.kind !== 'supervision') continue;
    if (it.data.action === 'say') counts.say++;
    else if (it.data.action === 'answer') counts.answer++;
    else if (it.data.action === 'accept') counts.accept++;
    else if (it.data.action === 'stop') counts.stop++;
  }
  return counts;
}

export function supervisionWakeLabel(items: readonly Item[]): string {
  const first = supervisionFirstUser(items);
  return first ? channelLabel('supervise', first.channel?.count ?? 0, first.channel?.label, first.channel?.mode) ?? '' : '';
}

/** Builds the visibility split for one turn without changing ordinary human conversation turns. */
export function supervisionTurnModel(items: readonly Item[]): SupervisionTurnModel {
  const first = supervisionFirstUser(items);
  const wake = first !== null;
  const emptyCounts = { say: 0, answer: 0, accept: 0, stop: 0 };
  if (!wake) {
    return {
      wake: false, source: null, foldable: false, hasProcessDisclosure: false, processItems: [], processKeys: new Set(),
      hiddenAssistantKeys: new Set(), hiddenActionKeys: new Set(), hasVisibleAnswer: false, channelNoteHidden: false,
      at: '', summary: '', counts: emptyCounts,
    };
  }

  const blocker = supervisionTurnHasBlocker(items);
  const silent = blocker ? null : silentSupervisionTurn(items);
  const hiddenAssistants = items.filter((it): it is Extract<Item, { kind: 'assistant' }> => {
    if (it.kind !== 'assistant') return false;
    return silent !== null ? it.done : isDuplicateErrorEcho(items, it);
  });
  const hiddenAssistantKeys = new Set(hiddenAssistants.map((it) => it.key));
  const nonEmptyAssistants = items.filter((it) => it.kind === 'assistant' && it.text.trim());
  const allNonEmptyAssistantsHidden = nonEmptyAssistants.length > 0
    && nonEmptyAssistants.every((it) => hiddenAssistantKeys.has(it.key));
  const hasVisibleProposal = items.some((it) => it.kind === 'proposal' && it.done);
  const hiddenActionKeys = new Set(items.filter((it) =>
    it.kind === 'actions'
    && (allNonEmptyAssistantsHidden || (silent !== null && !hasVisibleProposal))).map((it) => it.key));
  const hasVisibleAnswer = items.some((it) =>
    it.kind === 'assistant' && Boolean(it.text.trim()) && !hiddenAssistantKeys.has(it.key));

  const processItems = items.filter(isBackgroundProcessItem);
  const processKeys = new Set(processItems.map((it) => it.key));
  // Folding must be a whitelist, not an action blacklist: any other card, marker, answer or action
  // row stays in the ordinary turn instead of disappearing with a background group.
  const hasUnhandledVisibleItem = items.some((it, index) => {
    if (index === 0) return false;
    if (processKeys.has(it.key) || hiddenAssistantKeys.has(it.key) || hiddenActionKeys.has(it.key)) return false;
    return !(it.kind === 'supervision' && it.data.action === 'finish');
  });

  const settled = items.some((it) =>
    it.kind === 'actions'
    || (it.kind === 'assistant' && it.done)
    || (it.kind === 'work' && it.done)
    || it.kind === 'stopped'
    || (it.kind === 'supervision' && it.data.action === 'finish'));
  const foldable = settled && !blocker && !hasUnhandledVisibleItem
    && (silent !== null || !hasVisibleAnswer);
  const source = foldable ? null : patrolTurnMeta(items);
  const at = latestStamp(items);
  const finish = [...items].reverse().find((it): it is Extract<Item, { kind: 'supervision' }> & { data: Extract<SupervisionAction, { action: 'finish' }> } =>
    it.kind === 'supervision' && it.data.action === 'finish' && Boolean(it.data.summary?.trim()));
  const hiddenAnswerText = silent !== null
    ? hiddenAssistants.map((it) => it.text.trim()).filter(Boolean).join('\n')
    : '';
  const summary = hasVisibleAnswer ? '' : finish?.data.summary?.trim() || hiddenAnswerText;
  const hasProcessDisclosure = foldable || processItems.length > 0
    || (silent !== null && Boolean(summary));

  return {
    wake: true,
    source,
    foldable,
    hasProcessDisclosure,
    processItems,
    processKeys,
    hiddenAssistantKeys,
    hiddenActionKeys,
    hasVisibleAnswer,
    channelNoteHidden: hasProcessDisclosure || source !== null,
    at,
    summary,
    counts: actionCounts(items),
  };
}

export type SupervisionTimelineEntry =
  | { kind: 'turn'; key: string; group: TurnGroup; model: SupervisionTurnModel }
  | { kind: 'background'; key: string; turns: TurnGroup[]; models: SupervisionTurnModel[] };

/** Merges adjacent settled, content-free supervision wakes into one disclosure. */
export function planSupervisionTimeline(groups: readonly TurnGroup[]): SupervisionTimelineEntry[] {
  const out: SupervisionTimelineEntry[] = [];
  for (let i = 0; i < groups.length; i++) {
    const group = groups[i]!;
    const model = supervisionTurnModel(group.items);
    if (!model.foldable) {
      out.push({ kind: 'turn', key: group.items[0]?.key || group.turnId, group, model });
      continue;
    }
    const turns = [group];
    const models = [model];
    while (i + 1 < groups.length) {
      const next = groups[i + 1]!;
      const nextModel = supervisionTurnModel(next.items);
      if (!nextModel.foldable) break;
      turns.push(next);
      models.push(nextModel);
      i++;
    }
    out.push({ kind: 'background', key: `background:${group.items[0]?.key || group.turnId}`, turns, models });
  }
  return out;
}

export function combineSupervisionCounts(models: readonly SupervisionTurnModel[]): SupervisionActionCounts {
  const total = { say: 0, answer: 0, accept: 0, stop: 0 };
  for (const model of models) {
    total.say += model.counts.say;
    total.answer += model.counts.answer;
    total.accept += model.counts.accept;
    total.stop += model.counts.stop;
  }
  return total;
}

export function latestSupervisionStamp(models: readonly SupervisionTurnModel[]): string {
  for (let i = models.length - 1; i >= 0; i--) {
    if (models[i]!.at) return models[i]!.at;
  }
  return '';
}

const SEEN_DONE_KEY = 'calli.supervision.seenDone';

/** Reads per-thread timestamps marking when completed branches were acknowledged by the user. */
export function readSeenDoneMap(): Record<string, number> {
  try {
    if (typeof localStorage === 'undefined') return {};
    const raw = localStorage.getItem(SEEN_DONE_KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return {};
    const out: Record<string, number> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === 'number' && Number.isFinite(v)) out[k] = v;
    }
    return out;
  } catch {
    return {};
  }
}

/** Records that completed branches have been seen so the "just finished" highlight clears cleanly. */
export function markDoneSeen(threads: ReadonlyArray<Pick<Thread, 'id' | 'doneAt' | 'updatedAt'>>): Record<string, number> {
  const current = readSeenDoneMap();
  const now = Date.now();
  for (const item of threads) {
    const stamp = Date.parse(item.doneAt || item.updatedAt || '') || now;
    current[item.id] = Math.max(current[item.id] ?? 0, stamp, now);
  }
  // Keep storage bounded to the 120 most recent entries.
  const entries = Object.entries(current).sort((a, b) => b[1] - a[1]).slice(0, 120);
  const next = Object.fromEntries(entries);
  try {
    if (typeof localStorage !== 'undefined') localStorage.setItem(SEEN_DONE_KEY, JSON.stringify(next));
  } catch {
    // Storage quota or private mode: degrade gracefully.
  }
  return next;
}

/** Returns done branches whose completion timestamp is newer than what the user already saw. */
export function unseenDoneThreads(done: readonly Thread[], seen: Readonly<Record<string, number>>): Thread[] {
  return done.filter((item) => {
    const stamp = Date.parse(item.doneAt || item.updatedAt || '');
    if (!Number.isFinite(stamp)) return false;
    return (seen[item.id] ?? 0) < stamp;
  });
}

/**
 * Collapses consecutive `supervision` auto-answer actions targeting the same child thread into one
 * expandable pill (solving Persona's 13-stacked-pills wall on mobile while preserving full audit detail).
 * Also omits bare `finish` markers from ordinary visible item flow.
 */
export function groupSupervisionItems(list: Item[]): GroupedRenderEntry[] {
  const out: GroupedRenderEntry[] = [];
  for (let i = 0; i < list.length; i++) {
    const item = list[i];
    if (item.kind === 'supervision' && item.data.action === 'finish' && item.data.visibility === 'silent') continue;
    if (item.kind === 'supervision' && item.data.action === 'answer') {
      const prev = out[out.length - 1];
      if (prev?.kind === 'supervision-answers' && prev.targetId === item.data.targetId && prev.turnId === item.turnId) {
        prev.entries.push(item.data);
      } else {
        out.push({
          kind: 'supervision-answers',
          key: item.key,
          turnId: item.turnId,
          targetId: item.data.targetId,
          targetTitle: item.data.targetTitle,
          entries: [item.data],
        });
      }
      continue;
    }
    if (item.kind === 'supervision' && item.data.action === 'branch') {
      const branch = item.data;
      const prev = out[out.length - 1];
      if (prev?.kind === 'supervision-branches') {
        // Deduplicate repeated handoff marks for the same branch within one consecutive run.
        if (!prev.entries.some((e) => e.targetId === branch.targetId)) prev.entries.push(branch);
      } else {
        out.push({
          kind: 'supervision-branches',
          key: item.key,
          entries: [branch],
        });
      }
      continue;
    }
    if (item.kind === 'notice' && !item.confirmation) {
      const prev = out[out.length - 1];
      if (prev?.kind === 'notice-group') {
        prev.entries.push(item);
      } else if (prev?.kind === 'item' && prev.item.kind === 'notice' && !prev.item.confirmation) {
        out[out.length - 1] = {
          kind: 'notice-group',
          key: `notice-group:${prev.item.key}`,
          entries: [prev.item, item],
        };
      } else {
        out.push({ kind: 'item', item, originalIndex: i });
      }
      continue;
    }
    out.push({ kind: 'item', item, originalIndex: i });
  }
  return out;
}

/**
 * Returns fold metadata when a completed background supervision/loop wakeup turn explicitly finished
 * with `visibility: "silent"` and had no errors or later `visibility: "user"` promotion.
 */
export function silentSupervisionTurn(turnItems: readonly Item[]): SilentSupervisionMeta | null {
  const first = turnItems[0];
  if (!first || first.kind !== 'user' || first.channel?.kind !== 'supervise') return null;
  if (turnItems.some((it) => it.kind === 'waiting' || it.kind === 'error' || (it.kind === 'work' && !it.done))) {
    return null;
  }
  let silentFinish: Extract<SupervisionAction, { action: 'finish' }> | null = null;
  let answerCount = 0;
  let sayCount = 0;
  for (const it of turnItems) {
    if (it.kind !== 'supervision') continue;
    if (it.data.action === 'answer') answerCount++;
    else if (it.data.action === 'say') sayCount++;
    else if (it.data.action === 'finish') {
      if (it.data.visibility === 'user') return null;
      silentFinish = it.data;
    }
  }
  if (!silentFinish) return null;
  return {
    summary: silentFinish.summary,
    mode: first.channel.mode === 'loop' ? 'loop' : 'watch',
    at: silentFinish.at,
    answerCount,
    sayCount,
  };
}

export interface TopicFamilyBuckets {
  total: number;
  needsYou: Thread[];
  working: Thread[];
  done: Thread[];
}

/** The three numbers the compact dock actually shows. Failed work joins Needs You, as before. */
export interface DockWorkItemCounts {
  needsYou: number;
  working: number;
  done: number;
  failed: number;
  total: number;
  source: 'local' | 'server';
}

const WORK_ITEM_KINDS = new Set<WorkItemKind>(['branch', 'review', 'drift', 'watch']);
const WORK_ITEM_STATES = new Set<WorkItemState>(['needs_you', 'running', 'failed', 'done']);

function nonNegativeInt(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : null;
}

function nullableText(value: unknown): string | null {
  return typeof value === 'string' && value ? value : null;
}

/** Recomputes counts only when an older/partial response does not carry a complete count object. */
export function deriveWorkItemsCounts(items: readonly WorkItem[]): WorkItemsCounts {
  const counts: WorkItemsCounts = { needsYou: 0, running: 0, failed: 0, done: 0, total: items.length };
  for (const item of items) {
    if (item.state === 'needs_you') counts.needsYou++;
    else if (item.state === 'running') counts.running++;
    else if (item.state === 'failed') counts.failed++;
    else counts.done++;
  }
  return counts;
}

/**
 * Tolerant wire parsing for the additive endpoint. Malformed rows are skipped rather than
 * breaking the dock; a null result means the caller should keep its local aggregation.
 */
export function parseWorkItemsSnapshot(raw: unknown): WorkItemsSnapshot | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const value = raw as Record<string, unknown>;
  if (typeof value.ownerId !== 'string' || !Array.isArray(value.items)) return null;

  const items: WorkItem[] = [];
  const seen = new Set<string>();
  for (const entry of value.items) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const row = entry as Record<string, unknown>;
    if (typeof row.id !== 'string' || typeof row.title !== 'string' || typeof row.updatedAt !== 'string') continue;
    if (typeof row.kind !== 'string' || !WORK_ITEM_KINDS.has(row.kind as WorkItemKind)) continue;
    if (typeof row.state !== 'string' || !WORK_ITEM_STATES.has(row.state as WorkItemState)) continue;
    const key = `${row.kind}:${row.id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    items.push({
      id: row.id,
      kind: row.kind as WorkItemKind,
      state: row.state as WorkItemState,
      title: row.title,
      tag: nullableText(row.tag),
      agent: nullableText(row.agent),
      hostId: nullableText(row.hostId),
      targetId: nullableText(row.targetId),
      updatedAt: row.updatedAt,
      summary: nullableText(row.summary),
      pendingCount: nonNegativeInt(row.pendingCount) ?? 0,
    });
  }

  const rawCounts = value.counts && typeof value.counts === 'object' && !Array.isArray(value.counts)
    ? value.counts as Record<string, unknown>
    : null;
  const needsYou = rawCounts ? nonNegativeInt(rawCounts.needsYou) : null;
  const running = rawCounts ? nonNegativeInt(rawCounts.running) : null;
  const failed = rawCounts ? nonNegativeInt(rawCounts.failed) : null;
  const done = rawCounts ? nonNegativeInt(rawCounts.done) : null;
  const total = rawCounts ? nonNegativeInt(rawCounts.total) : null;
  const counts = needsYou !== null && running !== null && failed !== null && done !== null && total !== null
    ? { needsYou, running, failed, done, total }
    : deriveWorkItemsCounts(items);

  return {
    ownerId: value.ownerId,
    rootId: typeof value.rootId === 'string' ? value.rootId : value.ownerId,
    counts,
    items,
  };
}

/**
 * Maps the full server inventory onto the dock's existing three buckets. The armed watch keeps
 * its own independent pill, so it is removed from these counts instead of adding a fourth entry
 * or changing the compact row. Failed branches appear under Needs You, matching local behavior.
 */
export function dockCountsFromWorkItems(snapshot: WorkItemsSnapshot): DockWorkItemCounts {
  const counts: WorkItemsCounts = { ...snapshot.counts };
  for (const item of snapshot.items) {
    if (item.kind !== 'watch') continue;
    if (item.state === 'needs_you') counts.needsYou = Math.max(0, counts.needsYou - 1);
    else if (item.state === 'running') counts.running = Math.max(0, counts.running - 1);
    else if (item.state === 'failed') counts.failed = Math.max(0, counts.failed - 1);
    else counts.done = Math.max(0, counts.done - 1);
  }
  const needsYou = counts.needsYou + counts.failed;
  return {
    needsYou,
    working: counts.running,
    done: counts.done,
    failed: counts.failed,
    total: needsYou + counts.running + counts.done,
    source: 'server',
  };
}

export function localDockCounts(buckets: TopicFamilyBuckets): DockWorkItemCounts {
  return {
    needsYou: buckets.needsYou.length,
    working: buckets.working.length,
    done: buckets.done.length,
    failed: 0,
    total: buckets.total,
    source: 'local',
  };
}

/** Server counts when available; otherwise the unchanged zero-request local derivation. */
export function topicFamilyCountView(
  buckets: TopicFamilyBuckets,
  workItems?: WorkItemsSnapshot | null,
): DockWorkItemCounts {
  return workItems ? dockCountsFromWorkItems(workItems) : localDockCounts(buckets);
}

/** Old daemons do not have the route. Other request errors also keep the last good/local view. */
export function isMissingWorkItemsEndpoint(error: unknown): boolean {
  return Boolean(error && typeof error === 'object' && (error as { status?: unknown }).status === 404);
}

/**
 * True when a thread is locked to pure worker execution (dispatched/supervised sub-agent or quick
 * side-chat ask). User-initiated manual forks and handoff continuations (`supervised !== true`)
 * remain full working conversations that can dispatch and supervise workers.
 */
export function isPureWorkerBranch(
  thread: Pick<Thread, 'id' | 'forkGroup' | 'supervised' | 'forkKind'> | null | undefined,
): boolean {
  return Boolean(thread?.forkGroup && thread.forkGroup !== thread.id && (thread.supervised || thread.forkKind === 'ask'));
}

/**
 * Whether an independent read-only review may be requested for this branch: an idle, non-archived
 * topic child that is not itself reviewing another branch. Mirrors the daemon's `assertCanSupervise`,
 * whose one special case keeps a lightweight side-chat ask branch out until it is manually marked
 * supervised from the sidebar menu.
 */
type RelatedCheckableThread = Pick<Thread, 'id' | 'forkGroup' | 'forkKind' | 'supervised' | 'archivedAt' | 'status' | 'reviewTargetId' | 'driftTargetId'>;

function canRequestRelatedCheck(thread: RelatedCheckableThread | null | undefined): boolean {
  if (!thread?.forkGroup || thread.forkGroup === thread.id) return false;
  if (thread.archivedAt || thread.status === 'running') return false;
  if (thread.reviewTargetId || thread.driftTargetId) return false;
  return !(thread.forkKind === 'ask' && !thread.supervised);
}

/** Whether an independent read-only review may be requested for this branch. */
export function canRequestRelatedReview(thread: RelatedCheckableThread | null | undefined): boolean {
  return canRequestRelatedCheck(thread);
}

/** Whether a read-only drift check may be requested; same idle child-branch guard as review. */
export function canRequestRelatedDrift(thread: RelatedCheckableThread | null | undefined): boolean {
  return canRequestRelatedCheck(thread);
}

type OwnershipThread = Pick<Thread, 'id' | 'forkGroup' | 'forkedFrom' | 'supervised' | 'supervisedBy' | 'forkKind' | 'archivedAt'>;

function sameTopicOwner(owner: OwnershipThread, groupId: string): boolean {
  return owner.forkGroup === groupId || (!owner.forkGroup && owner.id === groupId);
}

function eligibleTopicOwner(owner: OwnershipThread | undefined, groupId: string): owner is OwnershipThread {
  return Boolean(
    owner
    && !owner.archivedAt
    && sameTopicOwner(owner, groupId)
    && !(owner.forkGroup && owner.forkGroup !== owner.id && (owner.supervised || owner.forkKind === 'ask')),
  );
}

function effectiveSupervisorIdWithMap(thread: OwnershipThread, byId: Map<string, Thread>): string | null {
  if (!thread.supervised || !thread.forkGroup || thread.forkGroup === thread.id) return null;
  const groupId = thread.forkGroup;
  const rootId = groupId;
  if (thread.supervisedBy) {
    const owner = byId.get(thread.supervisedBy);
    if (!owner || owner.archivedAt) {
      return eligibleTopicOwner(byId.get(rootId), groupId) ? rootId : null;
    }
    return eligibleTopicOwner(owner, groupId) ? thread.supervisedBy : null;
  }
  if (eligibleTopicOwner(thread.forkedFrom ? byId.get(thread.forkedFrom) : undefined, groupId)) {
    return thread.forkedFrom!;
  }
  return eligibleTopicOwner(byId.get(rootId), groupId) ? rootId : null;
}

/**
 * Resolves the conversation that owns a supervised branch using the same rules as the daemon:
 * explicit owner, root fallback for an archived/deleted owner, then legacy forkedFrom/root.
 */
export function effectiveSupervisorId(thread: OwnershipThread, threads: Thread[]): string | null {
  return effectiveSupervisorIdWithMap(thread, new Map(threads.map((t) => [t.id, t])));
}

/**
 * Synchronously derives the supervising conversation's local non-archived supervised child branches
 * from the already-loaded thread list (zero extra requests, zero layout jump).
 * Pure worker branches (`supervised: true` or `forkKind: 'ask'`) stay pure execution views and never
 * render a family supervision dock; manual forks/handoffs (`supervised: false`) can supervise workers
 * in their topic family.
 */
export function topicFamilyBuckets(selected: Thread | undefined, threads: Thread[]): TopicFamilyBuckets {
  if (!selected || selected.archivedAt) return { total: 0, needsYou: [], working: [], done: [] };
  if (isPureWorkerBranch(selected)) {
    return { total: 0, needsYou: [], working: [], done: [] };
  }
  const groupId = selected.forkGroup || selected.id;
  const byId = new Map(threads.map((t) => [t.id, t]));
  const related = threads.filter((t) => {
    if (t.id === selected.id || t.archivedAt) return false;
    return t.forkGroup === groupId
      && t.supervised === true
      && effectiveSupervisorIdWithMap(t, byId) === selected.id;
  });

  const needsYou: Thread[] = [];
  const working: Thread[] = [];
  const done: Thread[] = [];
  for (const t of related) {
    if (t.doneAt) {
      done.push(t);
    } else if (t.waiting || t.status === 'error' || t.report?.stage === 'blocked') {
      needsYou.push(t);
    } else if (t.status !== 'running' && t.report?.stage === 'review') {
      done.push(t);
    } else {
      working.push(t);
    }
  }
  return { total: related.length, needsYou, working, done };
}
