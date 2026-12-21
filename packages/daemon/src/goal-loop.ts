import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import type { StoredEvent } from './events.js';
import { HttpError } from './errors.js';
import type { Store } from './store.js';
import type { ThreadRecord } from './store.js';

function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, Math.max(0, max - 1))}…`;
}

export type GoalLoopStatus = 'planning' | 'active' | 'paused' | 'blocked' | 'done';
export type GoalLoopItemStatus = 'pending' | 'running' | 'done' | 'blocked' | 'skipped';

export const GOAL_LOOP_STATUSES: readonly GoalLoopStatus[] = ['planning', 'active', 'paused', 'blocked', 'done'];
export const GOAL_LOOP_ITEM_STATUSES: readonly GoalLoopItemStatus[] = ['pending', 'running', 'done', 'blocked', 'skipped'];

export const DEFAULT_MAX_ROUNDS = 20;
export const DEFAULT_MAX_ITEM_ATTEMPTS = 2;
const MAX_OBJECTIVE_CHARS = 2_000;
const MAX_DONE_WHEN_CHARS = 2_000;
const MAX_ITEMS = 200;
const MAX_TITLE_CHARS = 240;
const MAX_DETAIL_CHARS = 4_000;
const MAX_VERIFY_CMD_CHARS = 1_000;
const MAX_EVIDENCE_CHARS = 2_000;
const MAX_ERROR_CHARS = 1_000;
const MAX_ROUNDS_LIMIT = 100;
const MAX_ATTEMPTS_LIMIT = 10;
const SAFE_THREAD_ID_RE = /^[a-zA-Z0-9_-]{1,128}$/;
const SAFE_ITEM_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;
const EXPLICIT_FAILURE_RE = /(?:^|\n)\s*(?:\[GOAL_LOOP_FAILED\]|GOAL_LOOP_STATUS:\s*FAILED|\[进度\]\s*(?:失败|阻塞|blocked|failed))/i;
const CALLI_RESULT_RE = /<calli-result>\s*([\s\S]*?)\s*<\/calli-result>/i;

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
  createdAt: string;
  updatedAt: string;
}

export type GoalLoopAction = 'start' | 'step' | 'pause' | 'resume' | 'clear';

export interface GoalLoopHost {
  getThread(id: string): ThreadRecord;
  subscribe(listener: (ev: StoredEvent) => void): () => void;
  emitGoalLoopUpdated(threadId: string, goalLoop: GoalLoopRecord | null): void;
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
  lines.push('');
  return lines.join('\n');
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

/**
 * Externalized Goal Loop engine: stores structured goal + todo state in SQLite (`goal_loops`)
 * plus a read-only Markdown mirror under `<dataDir>/goals/<threadId>.md` (never writing into
 * user Git repositories), driving clean short-context worker branches via TopicSupervision.spawn.
 */
export class GoalLoopEngine {
  private unsubscribe: (() => void) | null = null;
  private readonly workers = new Map<string, { ownerThreadId: string; itemId: string }>();
  private readonly stepping = new Set<string>();
  private readonly advanceTimers = new Map<string, NodeJS.Timeout>();
  private readonly injectedDigests = new Map<string, string>();
  private disposed = false;

  constructor(
    private readonly store: Store,
    private readonly host: GoalLoopHost,
  ) {}

  start(): void {
    this.disposed = false;
    this.rebuildWorkerIndex();
    if (!this.unsubscribe) {
      this.unsubscribe = this.host.subscribe((ev) => this.handleEvent(ev));
    }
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
    const json = JSON.stringify(loop);
    this.store.saveGoalLoop(loop.threadId, json, loop.createdAt, loop.updatedAt);
    this.indexLoopWorkers(loop);
    this.writeMirror(loop);
    if (emit) this.host.emitGoalLoopUpdated(loop.threadId, loop);
    return loop;
  }

  get(threadId: string): GoalLoopRecord | null {
    const raw = this.store.getGoalLoop(threadId);
    if (!raw) return null;
    try {
      return JSON.parse(raw) as GoalLoopRecord;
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
    if (next.status === 'pending' && patch.status === 'pending' && patch.attempts === undefined && prev.status === 'blocked') {
      next.attempts = 0;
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
      const fresh = this.get(threadId) ?? loop;
      const item = fresh.items.find((i) => i.id === next.id);
      if (item) {
        item.status = 'running';
        item.attempts += 1;
        if (workerThreadId) item.workerThreadId = workerThreadId;
        item.updatedAt = now;
      }
      fresh.status = 'active';
      fresh.activeItemId = next.id;
      fresh.roundsUsed += 1;
      delete fresh.blockedReason;
      fresh.updatedAt = now;
      this.injectedDigests.delete(threadId);
      const saved = this.persist(fresh);
      if (workerThreadId) this.reconcileWorkerIfSettled(threadId, next.id, workerThreadId);
      return { goalLoop: this.get(threadId) ?? saved, spawned };
    } finally {
      this.stepping.delete(threadId);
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

  private settleWorkerSuccess(ownerThreadId: string, itemId: string, evidence: string): void {
    const loop = this.get(ownerThreadId);
    if (!loop) return;
    const item = loop.items.find((i) => i.id === itemId);
    if (!item || item.status === 'done' || item.status === 'skipped') return;
    const now = new Date().toISOString();
    item.status = 'done';
    if (evidence) item.evidence = clip(evidence, MAX_EVIDENCE_CHARS);
    delete item.lastError;
    item.updatedAt = now;
    if (loop.activeItemId === itemId) loop.activeItemId = null;
    if (allItemsSettled(loop)) {
      loop.status = 'done';
      delete loop.blockedReason;
    }
    loop.updatedAt = now;
    this.injectedDigests.delete(ownerThreadId);
    const saved = this.persist(loop);
    if (saved.status === 'active' && saved.autoAdvance && pickNextItem(saved)) {
      this.scheduleAdvance(ownerThreadId);
    }
  }

  private settleWorkerFailure(ownerThreadId: string, itemId: string, errorMessage: string): void {
    const loop = this.get(ownerThreadId);
    if (!loop) return;
    const item = loop.items.find((i) => i.id === itemId);
    if (!item || item.status !== 'running') return;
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
        this.settleWorkerFailure(ref.ownerThreadId, ref.itemId, 'worker returned empty output');
        return;
      }
      if (EXPLICIT_FAILURE_RE.test(rawText)) {
        this.settleWorkerFailure(ref.ownerThreadId, ref.itemId, extractEvidenceSummary(rawText) || 'worker reported failure');
        return;
      }
      this.settleWorkerSuccess(ref.ownerThreadId, ref.itemId, extractEvidenceSummary(rawText));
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
      this.settleWorkerFailure(ref.ownerThreadId, ref.itemId, msg);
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
    const lines = [
      '<calli-goal-loop>',
      `长期目标：${clip(loop.objective, 200)}`,
      `状态：${loop.status}｜进度：${doneCount}/${loop.items.length}｜轮次：${loop.roundsUsed}/${loop.maxRounds}`,
      ...(loop.blockedReason ? [`阻塞原因：${clip(loop.blockedReason, 200)}`] : []),
      ...(next ? [`${active ? '当前执行' : '下一条'}：${next.id} ${clip(next.title, 120)}`] : []),
      '外置状态可用 `calli goal-loop show|step|done|block|pause|resume` 查看与推进。',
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
