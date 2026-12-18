import { execFile } from 'node:child_process';
import { lstatSync, mkdirSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { randomUUID } from 'node:crypto';
import { HttpError } from './errors.js';
import { ensureWorktreesDirIgnored, findCheckout } from './worktrees.js';

/**
 * Safe removal of linked git worktrees. A checkout is eligible only when every guard below is
 * green: it is not the main checkout or the daemon's own directory, no live conversation uses it,
 * it has neither tracked/untracked changes nor ignored local files, its HEAD is already contained
 * in the default base branch, and its newest activity is older than the retention window. Removal
 * itself is always plain `git worktree remove`; `--force` is never used.
 *
 * The audit ledger stores the full HEAD before removal, so a deleted checkout can be re-created
 * later as a detached worktree even though its local branch is intentionally left untouched.
 */

export const DEFAULT_MIN_AGE_DAYS = 3;
export const MAX_MIN_AGE_DAYS = 90;
export const CLEANUP_HISTORY_KEY = 'worktree.cleanupHistory';
export const CLEANUP_HISTORY_LIMIT = 200;
export const CLEANUP_HISTORY_PREVIEW = 50;
const DAY_MS = 86_400_000;
const RECORD_ID_PATTERN = /^wt_[a-f0-9]{16}$/;
const FULL_SHA_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;

export interface WorktreeThreadInput {
  id: string;
  title?: string | null;
  cwd: string;
  updatedAt?: string | null;
  status?: string | null;
  waiting?: boolean | null;
  waitingReason?: string | null;
  runningSince?: string | null;
  archivedAt?: string | null;
  doneAt?: string | null;
  worktree?: { root: string; branch?: string | null; of?: string } | null;
}

export type ActiveWorktreeThreads =
  | readonly WorktreeThreadInput[]
  | (() => readonly WorktreeThreadInput[]);

export type WorktreeThreadState = 'running' | 'waiting' | 'open';

export interface WorktreeCandidate {
  path: string;
  branch: string | null;
  headSha: string;
  shortSha: string;
  ageDays: number;
  threadId?: string;
  threadTitle?: string;
  threadState?: WorktreeThreadState;
  /** Stable guard codes, for example `dirty`, `unmerged` or `too-recent`. */
  reasons: string[];
}

export interface WorktreeScan {
  repoRoot: string;
  baseBranch: string | null;
  scannedAt: string;
  total: number;
  safe: WorktreeCandidate[];
  protected: WorktreeCandidate[];
}

export interface ScanWorktreesOptions {
  /** Defaults to 3; 0 disables the retention guard. */
  minAgeDays?: number;
  activeThreads?: ActiveWorktreeThreads;
  /** Defaults to the daemon's process cwd. Pass null to disable that guard in a direct caller. */
  daemonCwd?: string | null;
}

export interface CleanupHistoryStore {
  hubSetting<T>(key: string, fallback: T): T;
  saveHubSetting(key: string, value: unknown): void;
}

export type CleanupRecordStatus = 'pending' | 'removed' | 'failed';

export interface WorktreeCleanupRecord {
  id: string;
  repoRoot: string;
  path: string;
  branch: string | null;
  headSha: string;
  baseBranch: string | null;
  removedAt: string;
  threadId?: string;
  threadTitle?: string;
  status: CleanupRecordStatus;
  error?: string;
  restoredAt?: string;
  restorePath?: string;
}

export interface PruneWorktreesOptions extends ScanWorktreesOptions {
  paths: string[];
  /** Defaults to true. Only the literal false performs removal. */
  dryRun?: boolean;
  /** hub_settings-backed ledger. Without one, an in-process memory ledger is used. */
  store?: CleanupHistoryStore | null;
}

export type PruneItemStatus = 'would-remove' | 'removed' | 'protected' | 'failed';

export interface PruneItemResult extends WorktreeCandidate {
  status: PruneItemStatus;
  recordId?: string;
  error?: string;
}

export interface PruneWorktreesResult {
  repoRoot: string;
  baseBranch: string | null;
  dryRun: boolean;
  results: PruneItemResult[];
  wouldRemove: PruneItemResult[];
  removed: PruneItemResult[];
  protected: PruneItemResult[];
  failed: PruneItemResult[];
  removedCount: number;
  protectedCount: number;
  failedCount: number;
  history: WorktreeCleanupRecord[];
}

export interface RestoreWorktreeOptions {
  store?: CleanupHistoryStore | null;
}

export interface RestoreWorktreeResult {
  record: WorktreeCleanupRecord;
  path: string;
  alreadyRestored: boolean;
}

interface GitWorktreeEntry {
  path: string;
  headSha: string;
  branch: string | null;
  bare: boolean;
  locked: boolean;
  prunable: boolean;
}

interface PreparedThread {
  thread: WorktreeThreadInput;
  cwd: string;
  updatedMs: number;
  state: WorktreeThreadState | null;
}

interface ThreadGroup {
  threads: PreparedThread[];
  latestMs: number;
  active: PreparedThread | null;
  newest: PreparedThread | null;
  /** The live-thread provider failed, so this checkout cannot be proven unused. */
  unknown?: boolean;
}

interface ScanContext {
  main: string;
  baseBranch: string | null;
  entries: GitWorktreeEntry[];
  minAgeDays: number;
  daemonCwd: string | null;
  nowMs: number;
  activeThreads?: ActiveWorktreeThreads;
}

const memoryValues = new Map<string, unknown>();
const memoryStore: CleanupHistoryStore = {
  hubSetting<T>(key: string, fallback: T): T {
    return memoryValues.has(key) ? memoryValues.get(key) as T : fallback;
  },
  saveHubSetting(key: string, value: unknown): void {
    memoryValues.set(key, value);
  },
};

/** Records written in this process remain findable even when a direct caller did not pass a store. */
const recordsById = new Map<string, WorktreeCleanupRecord>();

function resolveStore(explicit?: CleanupHistoryStore | null): CleanupHistoryStore {
  return explicit ?? memoryStore;
}

export function normalizeMinAgeDays(value: unknown): number {
  if (value === undefined || value === null || value === '') return DEFAULT_MIN_AGE_DAYS;
  const days = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(days) || days < 0 || days > MAX_MIN_AGE_DAYS) {
    throw new HttpError(400, `minAgeDays must be a number between 0 and ${MAX_MIN_AGE_DAYS}`);
  }
  return days;
}

function git(cwd: string, args: string[]): Promise<string> {
  return new Promise((resolvePromise, reject) => {
    execFile(
      'git',
      args,
      {
        cwd,
        maxBuffer: 64 * 1024 * 1024,
        // Never wait for credentials, an editor or a pager during a settings scan.
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_EDITOR: 'true', LC_ALL: 'C' },
      },
      (err, stdout, stderr) => {
        if (err) reject(new Error((stderr || err.message).trim().split('\n').slice(-1)[0] || `git ${args[0]} failed`));
        else resolvePromise(stdout);
      },
    );
  });
}

function canonical(path: string): string {
  const absolute = resolve(path);
  try {
    // A symlinked project root and the path git reports must compare equal.
    return realpathSync(absolute);
  } catch {
    return absolute;
  }
}

function pathWithin(child: string, parent: string): boolean {
  return child === parent || child.startsWith(parent.endsWith(sep) ? parent : parent + sep);
}

function samePath(a: string, b: string): boolean {
  return canonical(a) === canonical(b);
}

async function detectBaseBranch(main: string): Promise<string | null> {
  const local = async (branch: 'main' | 'master') => {
    const exists = await git(main, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`]).then(() => true, () => false);
    return exists ? branch : null;
  };
  const mainBranch = await local('main');
  if (mainBranch) return mainBranch;
  const master = await local('master');
  if (master) return master;
  const originHead = await git(main, ['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD']).then(
    (value) => value.trim() || null,
    () => null,
  );
  if (originHead) {
    const exists = await git(main, ['rev-parse', '--verify', '--quiet', `${originHead}^{commit}`]).then(() => true, () => false);
    if (exists) return originHead;
  }
  return null;
}

function parseWorktreeList(raw: string): GitWorktreeEntry[] {
  const entries: GitWorktreeEntry[] = [];
  let current: Partial<GitWorktreeEntry> | null = null;
  const flush = () => {
    if (current?.path) {
      entries.push({
        path: current.path,
        headSha: current.headSha ?? '',
        branch: current.branch ?? null,
        bare: current.bare === true,
        locked: current.locked === true,
        prunable: current.prunable === true,
      });
    }
    current = null;
  };
  for (const line of raw.split('\n')) {
    if (!line) {
      flush();
      continue;
    }
    if (line.startsWith('worktree ')) {
      flush();
      current = { path: line.slice('worktree '.length), headSha: '', branch: null, bare: false, locked: false, prunable: false };
    } else if (!current) {
      continue;
    } else if (line.startsWith('HEAD ')) {
      current.headSha = line.slice('HEAD '.length).trim();
    } else if (line.startsWith('branch ')) {
      const ref = line.slice('branch '.length).trim();
      current.branch = ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : ref;
    } else if (line === 'detached') {
      current.branch = null;
    } else if (line === 'bare') {
      current.bare = true;
    } else if (line.startsWith('locked')) {
      current.locked = true;
    } else if (line.startsWith('prunable')) {
      current.prunable = true;
    }
  }
  flush();
  return entries;
}

async function createContext(repoRoot: string, options: ScanWorktreesOptions): Promise<ScanContext> {
  const checkout = await findCheckout(repoRoot).catch(() => null);
  if (!checkout) throw new HttpError(400, 'repo must be a git checkout with at least one commit');
  const main = canonical(checkout.main);
  const [baseBranch, rawList] = await Promise.all([
    detectBaseBranch(main),
    git(main, ['worktree', 'list', '--porcelain']),
  ]);
  const daemonCwd = options.daemonCwd === null
    ? null
    : canonical(options.daemonCwd ?? process.cwd());
  return {
    main,
    baseBranch,
    entries: parseWorktreeList(rawList),
    minAgeDays: normalizeMinAgeDays(options.minAgeDays),
    daemonCwd,
    nowMs: Date.now(),
    activeThreads: options.activeThreads,
  };
}

function readActiveThreads(source: ActiveWorktreeThreads | undefined): readonly WorktreeThreadInput[] {
  if (!source) return [];
  return typeof source === 'function' ? source() : source;
}

/**
 * Reads HEAD and the branch from the checkout itself. `git worktree list --porcelain` is only a
 * snapshot: a detached commit made after it must be visible to the apply-time ancestry check and
 * to the audit record.
 */
async function refreshEntryHead(entry: GitWorktreeEntry): Promise<GitWorktreeEntry> {
  const headSha = await git(entry.path, ['rev-parse', '--verify', '--quiet', 'HEAD']).then(
    (value) => value.trim(),
    () => '',
  );
  const branch = headSha
    ? await git(entry.path, ['symbolic-ref', '--quiet', '--short', 'HEAD']).then(
      (value) => value.trim() || null,
      () => null,
    )
    : null;
  return { ...entry, headSha, branch };
}

function threadState(thread: WorktreeThreadInput): WorktreeThreadState | null {
  if (thread.status === 'running' || thread.runningSince) return 'running';
  if (thread.waiting === true || Boolean(thread.waitingReason)) return 'waiting';
  // Any unarchived conversation that has not explicitly been marked done still counts as live,
  // including an idle one. This is deliberately broader than the running process set.
  if (!thread.archivedAt && !thread.doneAt) return 'open';
  return null;
}

function prepareThreads(threads: readonly WorktreeThreadInput[]): PreparedThread[] {
  const prepared: PreparedThread[] = [];
  for (const thread of threads) {
    if (!thread || typeof thread.id !== 'string' || typeof thread.cwd !== 'string') continue;
    const updatedMs = Date.parse(thread.updatedAt ?? '');
    prepared.push({
      thread,
      cwd: canonical(thread.cwd),
      updatedMs: Number.isFinite(updatedMs) ? updatedMs : 0,
      state: threadState(thread),
    });
  }
  return prepared;
}

/**
 * Assigns each conversation to the most specific registered checkout containing its cwd. A thread
 * in a linked worktree therefore does not also count as a thread of the main checkout that contains
 * the `.worktrees/` directory.
 */
function groupThreads(entries: GitWorktreeEntry[], threads: readonly WorktreeThreadInput[]): Map<string, ThreadGroup> {
  const paths = entries.map((entry) => ({ path: canonical(entry.path), entry }));
  const byPath = new Map(paths.map((item) => [item.path, item.entry]));
  const groups = new Map<string, ThreadGroup>();
  const ensure = (path: string): ThreadGroup => {
    let group = groups.get(path);
    if (!group) {
      group = { threads: [], latestMs: 0, active: null, newest: null };
      groups.set(path, group);
    }
    return group;
  };
  const activeRank = (state: WorktreeThreadState | null) => state === 'running' ? 3 : state === 'waiting' ? 2 : state === 'open' ? 1 : 0;

  for (const prepared of prepareThreads(threads)) {
    let matchedPath: string | null = null;
    const worktreeRoot = prepared.thread.worktree?.root;
    if (worktreeRoot) {
      const root = canonical(worktreeRoot);
      if (byPath.has(root)) matchedPath = root;
    }
    if (!matchedPath) {
      let bestLength = -1;
      for (const item of paths) {
        if (item.path.length <= bestLength || !pathWithin(prepared.cwd, item.path)) continue;
        matchedPath = item.path;
        bestLength = item.path.length;
      }
    }
    if (!matchedPath) continue;
    const group = ensure(matchedPath);
    group.threads.push(prepared);
    if (prepared.updatedMs > group.latestMs) {
      group.latestMs = prepared.updatedMs;
      group.newest = prepared;
    }
    if (prepared.state && (!group.active
      || activeRank(prepared.state) > activeRank(group.active.state)
      || (activeRank(prepared.state) === activeRank(group.active.state) && prepared.updatedMs > group.active.updatedMs))) {
      group.active = prepared;
    }
  }
  return groups;
}

interface WorktreeStatus {
  dirty: boolean;
  ignoredFiles: boolean;
}

/** Ordinary changes and ignored local data are separate: both make removal unsafe. */
async function readWorktreeStatus(path: string): Promise<WorktreeStatus | null> {
  const [status, ignored] = await Promise.all([
    git(path, ['status', '--porcelain=v1', '--untracked-files=all']).catch(() => null),
    // Ordinary status hides ignored files, but plain `git worktree remove` still deletes them.
    // Treat every ignored entry as unsafe rather than classifying caches versus local data.
    git(path, ['status', '--porcelain=v1', '--ignored=matching', '-z']).catch(() => null),
  ]);
  if (status === null || ignored === null) return null;
  return {
    dirty: status.trim().length > 0,
    ignoredFiles: ignored.split('\0').some((entry) => entry.startsWith('!! ')),
  };
}

async function inspectEntry(
  entry: GitWorktreeEntry,
  ctx: ScanContext,
  group: ThreadGroup | undefined,
): Promise<WorktreeCandidate> {
  const reasons: string[] = [];
  const addReason = (reason: string) => { if (!reasons.includes(reason)) reasons.push(reason); };
  const path = entry.path;
  const absolute = canonical(path);
  const isMain = samePath(path, ctx.main);
  if (isMain) addReason('main-checkout');
  if (ctx.daemonCwd && pathWithin(ctx.daemonCwd, absolute)) addReason('daemon-cwd');
  if (entry.bare) addReason('bare');
  if (entry.locked) addReason('locked');
  if (entry.prunable) addReason('prunable');

  let directoryMtimeMs = 0;
  let isDirectory = false;
  try {
    const stat = statSync(path);
    isDirectory = stat.isDirectory();
    directoryMtimeMs = stat.mtimeMs;
    if (!isDirectory) addReason('not-directory');
  } catch {
    addReason('missing');
  }

  const active = group?.active ?? null;
  if (group?.unknown) addReason('thread-state-unknown');
  if (active) addReason('active-thread');

  let commitMs = 0;
  if (entry.headSha) {
    const commitTime = await git(ctx.main, ['show', '-s', '--format=%ct', entry.headSha]).catch(() => null);
    if (commitTime === null) addReason('unknown-head');
    else {
      const seconds = Number(commitTime.trim());
      if (Number.isFinite(seconds)) commitMs = seconds * 1000;
      else addReason('unknown-head');
    }
  } else {
    addReason('unknown-head');
  }

  if (isDirectory) {
    const status = await readWorktreeStatus(path);
    if (!status) addReason('status-unknown');
    else {
      if (status.dirty) addReason('dirty');
      if (status.ignoredFiles) addReason('ignored-files');
    }
  }

  if (!ctx.baseBranch) {
    addReason('base-unknown');
  } else if (entry.headSha) {
    const count = await git(ctx.main, ['rev-list', '--count', `${ctx.baseBranch}..${entry.headSha}`]).catch(() => null);
    if (count === null || !Number.isFinite(Number(count.trim()))) addReason('ancestry-unknown');
    else if (Number(count.trim()) > 0) addReason('unmerged');
  }

  const threadUpdatedMs = group?.latestMs ?? 0;
  const latestMs = Math.max(directoryMtimeMs, commitMs, threadUpdatedMs);
  let ageDays = 0;
  if (latestMs > 0) {
    ageDays = Math.max(0, (ctx.nowMs - latestMs) / DAY_MS);
    // "Not older than the retention window" includes the boundary itself. 0 disables the guard.
    if (ctx.minAgeDays > 0 && ageDays <= ctx.minAgeDays) addReason('too-recent');
  } else {
    addReason('age-unknown');
  }

  const associated = active ?? group?.newest ?? null;
  return {
    path,
    branch: entry.branch,
    headSha: entry.headSha,
    shortSha: entry.headSha.slice(0, 7),
    ageDays: Number(ageDays.toFixed(1)),
    ...(associated ? {
      threadId: associated.thread.id,
      ...(associated.thread.title ? { threadTitle: associated.thread.title } : {}),
      ...(associated.state ? { threadState: associated.state } : {}),
    } : {}),
    reasons,
  };
}

async function inspectAll(ctx: ScanContext): Promise<WorktreeCandidate[]> {
  let groups: Map<string, ThreadGroup>;
  try {
    groups = groupThreads(ctx.entries, readActiveThreads(ctx.activeThreads));
  } catch {
    // A failed thread-state provider makes every checkout indeterminate, so none is safe.
    groups = new Map();
    for (const entry of ctx.entries) {
      groups.set(canonical(entry.path), {
        threads: [], latestMs: 0, active: null, newest: null, unknown: true,
      });
    }
  }
  const candidates: WorktreeCandidate[] = [];
  // Bound the number of concurrent git processes on a machine that already runs many agents.
  for (let i = 0; i < ctx.entries.length; i += 6) {
    const batch = ctx.entries.slice(i, i + 6);
    const inspected = await Promise.all(batch.map((entry) => inspectEntry(entry, ctx, groups.get(canonical(entry.path)))));
    candidates.push(...inspected);
  }
  return candidates.sort((a, b) => a.path.localeCompare(b.path));
}

export async function scanWorktrees(repoRoot: string, options: ScanWorktreesOptions = {}): Promise<WorktreeScan> {
  const ctx = await createContext(repoRoot, options);
  const candidates = await inspectAll(ctx);
  const safe = candidates.filter((candidate) => candidate.reasons.length === 0);
  const protectedRows = candidates.filter((candidate) => candidate.reasons.length > 0);
  return {
    repoRoot: ctx.main,
    baseBranch: ctx.baseBranch,
    scannedAt: new Date(ctx.nowMs).toISOString(),
    total: candidates.length,
    safe,
    protected: protectedRows,
  };
}

function isRecord(value: unknown): value is WorktreeCleanupRecord {
  if (!value || typeof value !== 'object') return false;
  const record = value as Partial<WorktreeCleanupRecord>;
  return typeof record.id === 'string'
    && typeof record.repoRoot === 'string'
    && typeof record.path === 'string'
    && typeof record.headSha === 'string'
    && typeof record.removedAt === 'string';
}

function historyFrom(store: CleanupHistoryStore, limit: number, strict: boolean): WorktreeCleanupRecord[] {
  let value: unknown;
  try {
    value = store.hubSetting<unknown>(CLEANUP_HISTORY_KEY, []);
  } catch (err) {
    if (strict) throw err;
    return [];
  }
  if (!Array.isArray(value)) {
    if (strict) throw new Error(`${CLEANUP_HISTORY_KEY} is not a list`);
    return [];
  }
  return value.filter(isRecord).slice(0, CLEANUP_HISTORY_LIMIT).slice(0, limit);
}

export function listCleanupHistory(store?: CleanupHistoryStore | null, limit = CLEANUP_HISTORY_PREVIEW): WorktreeCleanupRecord[] {
  const resolved = resolveStore(store);
  const rows = historyFrom(resolved, Math.max(1, Math.min(CLEANUP_HISTORY_LIMIT, limit)), false);
  return rows;
}

function saveRecord(store: CleanupHistoryStore, record: WorktreeCleanupRecord): void {
  const rows = historyFrom(store, CLEANUP_HISTORY_LIMIT, true);
  const index = rows.findIndex((row) => row.id === record.id);
  if (index >= 0) rows[index] = record;
  else rows.unshift(record);
  store.saveHubSetting(CLEANUP_HISTORY_KEY, rows.slice(0, CLEANUP_HISTORY_LIMIT));
  recordsById.set(record.id, record);
}

function allKnownRecords(store: CleanupHistoryStore): WorktreeCleanupRecord[] {
  const merged = new Map<string, WorktreeCleanupRecord>();
  for (const row of historyFrom(store, CLEANUP_HISTORY_LIMIT, false)) merged.set(row.id, row);
  for (const row of recordsById.values()) merged.set(row.id, row);
  return [...merged.values()];
}

function assertValidRecordIdentity(record: WorktreeCleanupRecord): void {
  if (!RECORD_ID_PATTERN.test(record.id)) throw new HttpError(400, 'invalid cleanup record id');
  if (!FULL_SHA_PATTERN.test(record.headSha)) throw new HttpError(400, 'invalid cleanup record head SHA');
}

/** Resolves a full record id, rejecting malformed ledger references before touching git. */
export function findCleanupRecord(recordId: string, store?: CleanupHistoryStore | null): WorktreeCleanupRecord {
  const id = typeof recordId === 'string' ? recordId : '';
  if (!id) throw new HttpError(400, 'recordId is required');
  if (!RECORD_ID_PATTERN.test(id)) throw new HttpError(400, 'invalid cleanup record id');
  const resolved = resolveStore(store);
  // With an explicit ledger (the hub's SQLite store) only that ledger is authoritative. The
  // process-wide index is a fallback for direct one-argument calls after a test or CLI-style use.
  const all = store === undefined || store === null
    ? allKnownRecords(resolved)
    : historyFrom(resolved, CLEANUP_HISTORY_LIMIT, false);
  const exact = all.find((record) => record.id === id);
  if (!exact) throw new HttpError(404, 'cleanup record not found');
  const record = store === undefined || store === null ? recordsById.get(exact.id) ?? exact : exact;
  assertValidRecordIdentity(record);
  return record;
}

function resultFor(candidate: WorktreeCandidate, status: PruneItemStatus, extra: Partial<PruneItemResult> = {}): PruneItemResult {
  return { ...candidate, status, ...extra };
}

/**
 * Re-checks only the requested registered checkouts immediately before acting. A path that is not
 * in `git worktree list` is rejected rather than resolved as an arbitrary directory.
 */
export async function pruneWorktrees(repoRoot: string, options: PruneWorktreesOptions): Promise<PruneWorktreesResult> {
  if (!Array.isArray(options.paths) || options.paths.length === 0) {
    throw new HttpError(400, 'paths must be a non-empty array');
  }
  if (options.paths.some((path) => typeof path !== 'string' || !path.trim())) {
    throw new HttpError(400, 'every path must be a non-empty string');
  }
  if (options.paths.length > 500) throw new HttpError(400, 'at most 500 paths can be cleaned at once');
  const dryRun = options.dryRun !== false;
  const store = resolveStore(options.store);
  const ctx = await createContext(repoRoot, options);
  const byCanonicalPath = new Map(ctx.entries.map((entry) => [canonical(entry.path), entry]));
  const requested: string[] = [];
  const seen = new Set<string>();
  for (const raw of options.paths) {
    const key = canonical(raw);
    if (seen.has(key)) continue;
    seen.add(key);
    requested.push(key);
  }

  const results: PruneItemResult[] = [];
  for (const key of requested) {
    const entry = byCanonicalPath.get(key);
    if (!entry) {
      results.push(resultFor({
        path: key, branch: null, headSha: '', shortSha: '', ageDays: 0,
        reasons: ['not-registered'],
      }, 'protected'));
      continue;
    }

    // Thread state is read again for every path, so a conversation started after the preview is
    // seen here. A provider failure blocks removal instead of failing open.
    let group: ThreadGroup | undefined;
    try {
      const groups = groupThreads(ctx.entries, readActiveThreads(ctx.activeThreads));
      group = groups.get(key);
    } catch {
      results.push(resultFor({
        path: entry.path, branch: entry.branch, headSha: entry.headSha, shortSha: entry.headSha.slice(0, 7),
        ageDays: 0, reasons: ['thread-state-unknown'],
      }, 'protected'));
      continue;
    }

    // Read HEAD only after the thread provider has run: a callback or another process may have
    // created a detached commit while this path was being prepared.
    const liveEntry = await refreshEntryHead(entry);
    const candidate = await inspectEntry(liveEntry, ctx, group);
    if (candidate.reasons.length > 0) {
      results.push(resultFor(candidate, 'protected'));
      continue;
    }
    if (dryRun) {
      results.push(resultFor(candidate, 'would-remove'));
      continue;
    }

    const id = `wt_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
    const record: WorktreeCleanupRecord = {
      id,
      repoRoot: ctx.main,
      path: liveEntry.path,
      branch: liveEntry.branch,
      headSha: liveEntry.headSha,
      baseBranch: ctx.baseBranch,
      removedAt: new Date(ctx.nowMs).toISOString(),
      ...(candidate.threadId ? { threadId: candidate.threadId } : {}),
      ...(candidate.threadTitle ? { threadTitle: candidate.threadTitle } : {}),
      status: 'pending',
    };

    // No audit write, no deletion. A ledger outage must leave every directory untouched.
    try {
      saveRecord(store, record);
    } catch (err) {
      results.push(resultFor(candidate, 'failed', {
        error: `could not write cleanup audit record: ${err instanceof Error ? err.message : String(err)}`,
      }));
      continue;
    }

    // The audit write is synchronous, but a commit can still land between inspection and removal.
    // Compare both HEAD and branch once more; any difference aborts without touching the folder.
    const beforeRemove = await refreshEntryHead(entry);
    const finalStatus = await readWorktreeStatus(entry.path);
    const finalReasons: string[] = [];
    const headChanged = beforeRemove.headSha !== candidate.headSha || beforeRemove.branch !== candidate.branch;
    if (headChanged) finalReasons.push('head-changed');
    if (!finalStatus) finalReasons.push('status-unknown');
    else {
      if (finalStatus.dirty) finalReasons.push('dirty');
      if (finalStatus.ignoredFiles) finalReasons.push('ignored-files');
    }
    if (finalReasons.length > 0) {
      record.status = 'failed';
      record.error = headChanged
        ? 'HEAD or branch changed after validation; removal aborted'
        : 'working tree changed after validation; removal aborted';
      try {
        saveRecord(store, record);
      } catch {
        recordsById.set(record.id, record);
      }
      results.push(resultFor({ ...candidate, reasons: finalReasons }, 'protected', {
        recordId: record.id,
        error: record.error,
      }));
      continue;
    }

    try {
      // Deliberately no --force: git independently refuses a dirty or untracked working tree.
      await git(ctx.main, ['worktree', 'remove', entry.path]);
      record.status = 'removed';
      try {
        saveRecord(store, record);
      } catch {
        // The pending record already contains everything needed for recovery; keep it findable.
        recordsById.set(record.id, record);
      }
      results.push(resultFor(candidate, 'removed', { recordId: record.id }));
    } catch (err) {
      record.status = 'failed';
      record.error = err instanceof Error ? err.message.slice(0, 500) : String(err);
      try {
        saveRecord(store, record);
      } catch {
        recordsById.set(record.id, record);
      }
      results.push(resultFor(candidate, 'failed', { recordId: record.id, error: record.error }));
    }
  }

  const removed = results.filter((result) => result.status === 'removed');
  if (removed.length > 0) {
    // `remove` unregisters a healthy checkout; prune only clears any stale metadata left behind.
    await git(ctx.main, ['worktree', 'prune']).catch(() => undefined);
  }
  const wouldRemove = results.filter((result) => result.status === 'would-remove');
  const protectedRows = results.filter((result) => result.status === 'protected');
  const failed = results.filter((result) => result.status === 'failed');
  return {
    repoRoot: ctx.main,
    baseBranch: ctx.baseBranch,
    dryRun,
    results,
    wouldRemove,
    removed,
    protected: protectedRows,
    failed,
    removedCount: removed.length,
    protectedCount: protectedRows.length,
    failedCount: failed.length,
    history: listCleanupHistory(store, CLEANUP_HISTORY_PREVIEW),
  };
}

function safeLeaf(path: string): string {
  const leaf = basename(path).replace(/[^\p{L}\p{N}._-]+/gu, '-').replace(/^[.-]+/, '').slice(0, 60);
  return leaf || 'worktree';
}

async function registeredHead(main: string, path: string): Promise<string | null> {
  const output = await git(main, ['worktree', 'list', '--porcelain']).catch(() => '');
  const entries = parseWorktreeList(output);
  const entry = entries.find((candidate) => samePath(candidate.path, path));
  return entry?.headSha ?? null;
}

function lstatIfExists(path: string) {
  try {
    return lstatSync(path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
}

function requireRealDirectory(path: string, label: string): void {
  const stat = lstatIfExists(path);
  if (stat?.isSymbolicLink()) throw new HttpError(400, `${label} must not be a symbolic link`);
  if (stat && !stat.isDirectory()) throw new HttpError(400, `${label} is not a directory`);
}

/** Re-checks both path components after mkdir, so a swapped symlink cannot escape the repository. */
function verifyRestoreRoot(main: string): string {
  const worktrees = join(main, '.worktrees');
  const root = join(worktrees, 'restored');
  requireRealDirectory(worktrees, '.worktrees');
  requireRealDirectory(root, 'restored');
  const realMain = realpathSync(main);
  const realWorktrees = realpathSync(worktrees);
  const realRoot = realpathSync(root);
  if (realWorktrees !== join(realMain, '.worktrees') || realRoot !== join(realWorktrees, 'restored')) {
    throw new HttpError(400, 'restore directory escapes the repository');
  }
  return realRoot;
}

/**
 * Recreates a removed checkout at the recorded HEAD. The destination is a new folder under the
 * repository's ignored `.worktrees/restored/` area, never the deleted path, and HEAD is detached so
 * an existing local branch cannot block recovery.
 */
export async function restoreWorktree(recordId: string, options: RestoreWorktreeOptions | CleanupHistoryStore = {}): Promise<RestoreWorktreeResult> {
  const normalized: RestoreWorktreeOptions = 'hubSetting' in options ? { store: options } : options;
  const hasExplicitStore = normalized.store !== undefined && normalized.store !== null;
  const store = resolveStore(normalized.store);
  const record = findCleanupRecord(recordId, hasExplicitStore ? store : undefined);
  if (record.status === 'failed') throw new HttpError(409, 'this record belongs to a failed removal');

  const checkout = await findCheckout(record.repoRoot).catch(() => null);
  if (!checkout) throw new HttpError(409, 'the repository no longer exists or has no commits');
  const main = canonical(checkout.main);
  const reachable = await git(main, ['cat-file', '-e', `${record.headSha}^{commit}`]).then(() => true, () => false);
  if (!reachable) {
    throw new HttpError(409, `HEAD ${record.headSha.slice(0, 12)} is no longer available in this repository`);
  }

  // Reject symlinked parents before creating anything, then verify their real locations again.
  requireRealDirectory(join(main, '.worktrees'), '.worktrees');
  requireRealDirectory(join(main, '.worktrees', 'restored'), 'restored');
  await ensureWorktreesDirIgnored(main);
  mkdirSync(join(main, '.worktrees', 'restored'), { recursive: true });
  const restoreRoot = verifyRestoreRoot(main);

  if (record.restorePath) {
    const previous = resolve(record.restorePath);
    if (dirname(previous) !== restoreRoot) throw new HttpError(400, 'restore record path is outside the restore directory');
    const previousStat = lstatIfExists(previous);
    if (previousStat?.isSymbolicLink()) throw new HttpError(400, 'restore destination must not be a symbolic link');
    if (previousStat?.isDirectory()) {
      const head = await registeredHead(main, previous);
      if (head === record.headSha) return { record, path: previous, alreadyRestored: true };
    }
  }

  const idPart = record.id.slice(3, 11);
  const base = join(restoreRoot, `${safeLeaf(record.path)}-${idPart}`);
  let destination = base;
  let suffix = 2;
  for (;;) {
    const stat = lstatIfExists(destination);
    // existsSync() misses dangling symlinks; lstat does not, and neither may be followed.
    if (stat?.isSymbolicLink()) throw new HttpError(400, 'restore destination must not be a symbolic link');
    if (!stat) break;
    destination = `${base}-${suffix++}`;
  }

  try {
    verifyRestoreRoot(main);
    if (realpathSync(dirname(destination)) !== restoreRoot) throw new HttpError(400, 'restore parent escapes the repository');
    const raced = lstatIfExists(destination);
    if (raced?.isSymbolicLink()) throw new HttpError(400, 'restore destination must not be a symbolic link');
    if (raced) throw new HttpError(409, 'restore destination already exists');
    await git(main, ['worktree', 'add', '--detach', '--quiet', destination, record.headSha]);
  } catch (err) {
    if (err instanceof HttpError) throw err;
    throw new HttpError(409, `could not restore worktree: ${err instanceof Error ? err.message : String(err)}`);
  }

  record.restoredAt = new Date().toISOString();
  record.restorePath = destination;
  try {
    saveRecord(store, record);
  } catch {
    recordsById.set(record.id, record);
  }
  return { record, path: destination, alreadyRestored: false };
}
