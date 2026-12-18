/** How threads are arranged in the sidebar. Pure, so it can be tested directly. */
import type { Attention } from '@calli/extension-api';
import type { AgentInfo, ExternalSession, Section, Thread } from './api';
import { folderName } from './paths';
import type { AgentMarkInfo } from './thread-cache';
import { t } from './i18n';

/** Desktop sidebar bounds keep the thread list useful without squeezing the conversation away. */
export const SIDEBAR_MIN_WIDTH = 240;
export const SIDEBAR_MAX_WIDTH = 520;
/** The width nobody chose: a quarter of the window, between these two. */
export const SIDEBAR_DEFAULT_MIN = 288;
export const SIDEBAR_DEFAULT_MAX = 360;

export function clampSidebarWidth(width: number): number {
  return Math.min(SIDEBAR_MAX_WIDTH, Math.max(SIDEBAR_MIN_WIDTH, Math.round(width)));
}

/**
 * Until the list is dragged, its width follows the window: a wide screen has room for whole thread
 * titles, a laptop keeps the conversation its space.
 */
export function defaultSidebarWidth(viewport: number): number {
  return Math.min(SIDEBAR_DEFAULT_MAX, Math.max(SIDEBAR_DEFAULT_MIN, Math.round(viewport / 4)));
}

/** A width the user dragged to, or null when there is none (or what is stored is not a width). */
export function savedSidebarWidth(value: string | null): number | null {
  if (value === null) return null;
  const width = Number(value);
  return Number.isFinite(width) ? clampSidebarWidth(width) : null;
}

/**
 * Which agents need their name next to their mark: a mark several agents share is only
 * ambiguous for the agents after its first one, which is the original built-in.
 */
export function taggedAgents(agents: Array<Pick<AgentInfo, 'icon'> & { id?: string }>): Set<string> {
  const firstWithIcon = new Map<string, string>();
  const tagged = new Set<string>();
  for (const { id, icon } of agents) {
    if (!icon) continue;
    const first = firstWithIcon.get(icon);
    if (first === undefined) firstWithIcon.set(icon, id ?? '');
    else if (id && id !== first) tagged.add(id);
  }
  return tagged;
}

/** A page the sidebar lists behind its "more" button: whether the main area shows it now, and whether it carries a state worth a glance (a desktop still connected). */
export interface OverflowPage {
  active: boolean;
  live?: boolean;
}

/** The pages after "New thread" and "Plans" sit behind a "more" button — except the one on screen, or one with a state to keep an eye on, which stays a row of its own. */
export function navOverflow<T extends OverflowPage>(pages: T[]): { shown: T[]; hidden: T[] } {
  const own = (p: T) => p.active || p.live === true;
  return { shown: pages.filter(own), hidden: pages.filter((p) => !own(p)) };
}

/**
 * The directory a thread counts under. A fork in a git worktree stands in a directory of its own,
 * but it is still work on the project it was forked in, so that is where it is listed.
 */
export function projectDir(t: Pick<Thread, 'cwd' | 'cwdReal' | 'worktree'>): { cwd: string; real: string } {
  return t.worktree ? { cwd: t.worktree.of, real: t.worktree.ofReal || t.worktree.of } : { cwd: t.cwd, real: t.cwdReal || t.cwd };
}

/** Historical research threads without stored metadata all share this one fallback bucket. */
export const RESEARCH_FALLBACK_KEY = '__research__';
/** The daemon's legacy research title prefix, as code points because it is stored data rather than UI copy. */
const RESEARCH_TITLE_PREFIX = String.fromCharCode(0x5b, 0x8c03, 0x7814, 0x5d, 0x20);

type ResearchGroupable = Partial<Pick<Thread,
  'title' | 'preview' | 'researchTrigger' | 'archivedAt' | 'doneAt' | 'pinned' | 'forkGroup' | 'coordination' | 'external'
>>;

const chars = (value: string) => [...value].length;

/**
 * The trigger word a research thread belongs to, or null when it must stay a normal top-level row.
 * New threads carry the phrase directly. Older rows are recognised from their preview or short
 * research title; everything else with that prefix lands in one local fallback bucket.
 */
export function researchTriggerGroupOf(thread: ResearchGroupable): string | null {
  if (thread.external) return null;
  if (thread.archivedAt || thread.doneAt || thread.pinned || thread.forkGroup || thread.coordination) return null;
  const stored = thread.researchTrigger?.phrase?.trim();
  if (stored) return stored;
  const title = thread.title ?? '';
  if (!title.startsWith(RESEARCH_TITLE_PREFIX)) return null;

  const preview = thread.preview?.trim();
  if (preview
    && chars(preview) >= 1 && chars(preview) <= 16
    && !/[\r\n]|https?:\/\//i.test(preview)
    && (preview.match(/[。！？!?；;，,、]/g) ?? []).length < 2) {
    return preview;
  }
  const titleSubject = title.slice(RESEARCH_TITLE_PREFIX.length).trim();
  if (titleSubject
    && chars(titleSubject) >= 1 && chars(titleSubject) <= 12
    && !/[。！？!?；;，,：:·]|https?:\/\//i.test(titleSubject)) {
    return titleSubject;
  }
  return RESEARCH_FALLBACK_KEY;
}

/** Case-folded identity for grouping; the display key comes from the newest/first row. */
export function researchGroupIdentityOf(thread: ResearchGroupable): string | null {
  const key = researchTriggerGroupOf(thread);
  return key === null ? null : key === RESEARCH_FALLBACK_KEY ? key : key.toLocaleLowerCase();
}

/** The child row title without the redundant research prefix. */
export function researchRowTitle(title: string): string {
  return title.startsWith(RESEARCH_TITLE_PREFIX) ? title.slice(RESEARCH_TITLE_PREFIX.length) || title : title;
}

export interface ResearchGroup {
  /** Phrase shown on the parent row; `__research__` means the localized fallback label. */
  key: string;
  identity: string;
  /** Host/list scope, so the merged view never folds two machines together. */
  scope: string;
  fallback: boolean;
  threads: Thread[];
  latest: Thread;
  updatedAt: string;
  /** Highest urgency among members: waiting/error-unread 0, unread 1, running 2. */
  urgent: number | null;
  /** Latest activity used for ordering; may include bubbled branch activity. */
  activityAt: string;
}

export type SidebarRow =
  | { kind: 'thread'; thread: Thread }
  | { kind: 'research'; group: ResearchGroup };

interface ResearchBucket {
  key: string;
  identity: string;
  scope: string;
  threads: Thread[];
}

function collectResearchGroups(
  threads: Thread[],
  selectedId: string | null = null,
  scopeOf: (thread: Thread) => string = () => '',
  children?: ActivityChildren,
): Map<string, ResearchGroup> {
  const buckets = new Map<string, ResearchBucket>();
  for (const thread of threads) {
    // A topic tree must stay intact: folding its root would hide the fork/team drawer.
    if ((children?.forks?.get(thread.id)?.length ?? 0) > 0 || (children?.members?.get(thread.id)?.length ?? 0) > 0) continue;
    const identity = researchGroupIdentityOf(thread);
    if (!identity) continue;
    const scope = scopeOf(thread);
    const bucketId = `${scope}\u0000${identity}`;
    const existing = buckets.get(bucketId);
    if (existing) existing.threads.push(thread);
    else buckets.set(bucketId, { key: researchTriggerGroupOf(thread)!, identity, scope, threads: [thread] });
  }
  const groups = new Map<string, ResearchGroup>();
  for (const [bucketId, bucket] of buckets) {
    if (bucket.threads.length < 2) continue;
    let latest = bucket.threads[0];
    for (const thread of bucket.threads.slice(1)) {
      if (thread.updatedAt > latest.updatedAt) latest = thread;
    }
    const urgents = bucket.threads.map((thread) => threadUrgency(thread, selectedId)).filter((n): n is number => n !== null);
    groups.set(bucketId, {
      key: bucket.key,
      identity: bucket.identity,
      scope: bucket.scope,
      fallback: bucket.key === RESEARCH_FALLBACK_KEY,
      threads: bucket.threads,
      latest,
      updatedAt: latest.updatedAt,
      urgent: urgents.length ? Math.min(...urgents) : null,
      activityAt: latest.updatedAt,
    });
  }
  return groups;
}

/**
 * Replace each bucket of two or more research rows with one parent at the position of its first
 * row. Single research conversations stay ordinary rows, with no extra wrapper.
 */
export function arrangeResearchRows(
  threads: Thread[],
  selectedId: string | null = null,
  scope = '',
  children?: ActivityChildren,
): { rows: SidebarRow[]; researchGroups: ResearchGroup[] } {
  const groups = collectResearchGroups(threads, selectedId, () => scope, children);
  const byThread = new Map<string, ResearchGroup>();
  for (const group of groups.values()) for (const thread of group.threads) byThread.set(thread.id, group);
  const emitted = new Set<string>();
  const rows: SidebarRow[] = [];
  for (const thread of threads) {
    const group = byThread.get(thread.id);
    if (group) {
      if (emitted.has(group.identity)) continue;
      emitted.add(group.identity);
      rows.push({ kind: 'research', group });
    } else {
      rows.push({ kind: 'thread', thread });
    }
  }
  return { rows, researchGroups: [...groups.values()] };
}

/** Selected, running or waiting conversations are the only ones that peek out of a closed group. */
export function isHotResearchThread(thread: Thread, selectedId: string | null): boolean {
  return thread.id === selectedId || thread.status === 'running' || thread.waiting;
}

/**
 * What a research drawer shows right now. Unread results deliberately are not hot: they aggregate
 * into the parent dot/count instead of opening the whole list. Focus mode further narrows an open
 * drawer to conversations that need attention.
 */
export function sliceResearchGroup(
  group: ResearchGroup,
  selectedId: string | null,
  options: { search?: boolean; manualOpen?: boolean; focusing?: boolean; now?: number } = {},
): { threads: Thread[]; effectiveThreads: Thread[]; hiddenCount: number; allOpen: boolean; closed: boolean } {
  const searching = options.search === true;
  const allOpen = searching || options.manualOpen === true;
  const closed = !searching && options.manualOpen === false;
  // Focus narrows the whole group, not only the rows that happen to be rendered after peeking.
  const effectiveThreads = options.focusing
    ? group.threads.filter((thread) => threadNeedsFocus(thread, options.now ?? Date.now()))
    : group.threads;
  const ordered = [...effectiveThreads].sort((a, b) => compareBranches(a, b, selectedId));
  const hot = ordered.filter((thread) => isHotResearchThread(thread, selectedId));
  const base = allOpen ? ordered : closed ? [] : hot;
  return {
    threads: base,
    effectiveThreads,
    hiddenCount: allOpen ? 0 : Math.max(0, effectiveThreads.length - base.length),
    allOpen,
    closed,
  };
}

/** The stored phrase plus the phrase derived for an older daemon's row, for title/folder search. */
function researchSearchText(thread: Thread): string {
  const derived = researchTriggerGroupOf(thread);
  return [thread.researchTrigger?.phrase ?? '', derived === RESEARCH_FALLBACK_KEY ? '' : derived ?? ''].join('\0');
}

/** The threads a search leaves: title, directory or the stored/derived trigger phrase. All of them when nothing is typed. */
function matching(threads: Thread[], search: string): Thread[] {
  const query = search.trim().toLowerCase();
  return query ? threads.filter((t) => `${t.title}\0${t.cwd}\0${researchSearchText(t)}`.toLowerCase().includes(query)) : threads;
}

export interface SidebarModel {
  pinned: Thread[];
  sections: Array<{ section: Section; threads: Thread[]; rows: SidebarRow[]; researchGroups: ResearchGroup[] }>;
  /** `key` identifies the project (and its collapsed state); `cwd` is the path to show. */
  projects: Array<{ key: string; cwd: string; name: string; threads: Thread[]; rows: SidebarRow[]; researchGroups: ResearchGroup[] }>;
  /** Threads in no project (each in a scratch folder of its own), together after the projects. */
  scratch: Thread[];
  scratchRows: SidebarRow[];
  scratchResearchGroups: ResearchGroup[];
  /** Every research parent in the project/section/scratch lists, flattened for tests and summaries. */
  researchGroups: ResearchGroup[];
  /** Threads the person marked done, together at the bottom under one fold — kept in reach, out of the way. */
  done: Thread[];
  /** Number of threads shown after filtering. */
  count: number;
}

/** A session that is not a thread yet, shaped as the list's rows: it mixes in by its time and
 *  its directory, and the row it becomes carries the session for importing on click. */
export function externalThreadRow(session: ExternalSession): Thread {
  const at = session.updatedAt ?? '';
  return {
    id: `ext:${session.agent}:${session.sessionId}`,
    agent: session.agent,
    cwd: session.cwd,
    cwdReal: session.cwd,
    title: session.title || session.cwd,
    agentSessionId: null,
    status: 'idle',
    pinned: false,
    permissionMode: 'auto_edit',
    model: null,
    effort: null,
    archivedAt: null,
    sectionId: null,
    forkedFrom: null,
    unread: false,
    preview: null,
    terminalActivity: false,
    waiting: false,
    queued: [],
    resumeCommand: null,
    createdAt: at,
    updatedAt: at,
    external: session,
  };
}

/** The list the sidebar shows: threads and this machine's not-yet-thread sessions, by time. The
 *  stable sort keeps threads in the order the API gave them (already newest first). */
export function withExternalSessions(threads: Thread[], external: ExternalSession[]): Thread[] {
  if (!external.length) return threads;
  return [...threads, ...external.map(externalThreadRow)]
    .sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : 0));
}

/** A thread appears exactly once: under "done" if the person marked it done, else under "pinned"
 * if pinned, else under its section if it has one, else under its project (working directory).
 * Threads keep the order they arrive in, except done, which follows when it was finished.
 *
 * Projects are told apart by the directory with symlinks resolved: the same folder reached by two
 * spellings is one project. The group shows the spelling of its most recent thread.
 */
export function buildSidebar(threads: Thread[], sections: Section[], search: string, selectedId: string | null = null, children?: ActivityChildren): SidebarModel {  const query = search.trim().toLowerCase();
  const visible = matching(threads, search);

  const sectionIds = new Set(sections.map((s) => s.id));
  const done: Thread[] = [];
  const pinned: Thread[] = [];
  const bySection = new Map<string, Thread[]>();
  const byProject = new Map<string, Thread[]>();
  const scratch: Thread[] = [];

  for (const t of visible) {
    // Done outranks a pin, the way finishing outranks keeping: un-done, the pin takes hold again.
    if (t.doneAt) {
      done.push(t);
    } else if (t.pinned) {
      pinned.push(t);
    } else if (t.sectionId && sectionIds.has(t.sectionId)) {
      bySection.set(t.sectionId, [...(bySection.get(t.sectionId) ?? []), t]);
    } else if (t.scratch) {
      scratch.push(t);
    } else {
      const key = projectDir(t).real;
      byProject.set(key, [...(byProject.get(key) ?? []), t]);
    }
  }

  const present = (list: Thread[], scope: string) => arrangeResearchRows(list, selectedId, scope, children);
  const sectionModels = [...sections]
    .sort((a, b) => a.position - b.position)
    .map((section) => {
      const list = bySection.get(section.id) ?? [];
      const presentation = present(list, `section:${section.id}`);
      return { section, threads: list, ...presentation };
    })
    .filter((s) => !query || s.threads.length > 0);
  const projectModels = [...byProject.entries()]
    .map(([key, list]) => {
      const presentation = present(list, `project:${key}`);
      return { key, cwd: projectDir(list[0]).cwd, name: folderName(projectDir(list[0]).cwd), threads: list, ...presentation };
    })
    // Projects follow their most recent thread, which is first in each list.
    .sort((a, b) => (a.threads[0].updatedAt < b.threads[0].updatedAt ? 1 : -1));
  const scratchPresentation = present(scratch, 'scratch');

  return {
    pinned,
    // While searching, empty sections are noise. Otherwise they stay visible so threads can be filed into them.
    sections: sectionModels,
    projects: projectModels,
    scratch,
    scratchRows: scratchPresentation.rows,
    scratchResearchGroups: scratchPresentation.researchGroups,
    researchGroups: [...sectionModels, ...projectModels].flatMap((item) => item.researchGroups).concat(scratchPresentation.researchGroups),
    // Finished most recently first, as T3 Code's settled shelf does.
    done: done.sort((a, b) => (a.doneAt! < b.doneAt! ? 1 : -1)),
    count: visible.length,
  };
}

/** Where the currently viewed thread lives in the project/section sidebar so leaving activity view can reveal it. */
export interface SidebarLocation {
  /** Collapsible group key (`pinned`, `section:<id>`, `project:<key>`, `scratch`), or null when in `done`. */
  groupKey: string | null;
  /** Parent lead thread id when the viewed thread is a forked sub-conversation or team member nested under it. */
  parallelParentId: string | null;
  /** Present when the selected research conversation is folded into a trigger group. */
  researchGroupKey?: string;
  /** True when the viewed thread (or its parent lead) lives inside the floating "done" drawer. */
  inDone: boolean;
}

export function locateThreadInSidebar(
  model: SidebarModel,
  selectedId: string | null,
  members?: Map<string, Thread[]>,
  forks?: Map<string, ForkSubchatItem[]>,
): SidebarLocation | null {
  if (!selectedId) return null;
  const matchIn = (list: Thread[]): { parallelParentId: string | null; researchGroupKey?: string } | null => {
    const research = arrangeResearchRows(list, null, '', { forks, members }).researchGroups;
    const researchKey = new Map<string, string>();
    for (const group of research) for (const thread of group.threads) researchKey.set(thread.id, group.identity);
    for (const thread of list) {
      if (thread.id === selectedId) {
        const key = researchKey.get(thread.id);
        return { parallelParentId: null, ...(key ? { researchGroupKey: key } : {}) };
      }
      const inTeam = members?.get(thread.id)?.some((m) => m.id === selectedId) ?? false;
      const inFork = forks?.get(thread.id)?.some((f) => f.thread.id === selectedId) ?? false;
      if (inTeam || inFork) return { parallelParentId: thread.id };
    }
    return null;
  };
  const at = (groupKey: string | null, found: { parallelParentId: string | null; researchGroupKey?: string }, inDone: boolean): SidebarLocation => ({
    groupKey,
    parallelParentId: found.parallelParentId,
    inDone,
    ...(found.researchGroupKey ? { researchGroupKey: found.researchGroupKey } : {}),
  });
  const pinned = matchIn(model.pinned);
  if (pinned) return at('pinned', pinned, false);
  for (const { section, threads } of model.sections) {
    const found = matchIn(threads);
    if (found) return at(`section:${section.id}`, found, false);
  }
  for (const project of model.projects) {
    const found = matchIn(project.threads);
    if (found) return at(`project:${project.key}`, found, false);
  }
  const scratch = matchIn(model.scratch);
  if (scratch) return at('scratch', scratch, false);
  const done = matchIn(model.done);
  if (done) return at(null, done, true);
  return null;
}

export interface ActivityModel {
  /** In the order shown; a group with nothing in it is left out. */
  groups: Array<{ key: string; label: string; threads: Thread[]; rows: SidebarRow[]; researchGroups: ResearchGroup[] }>;
  /** Threads the person marked done, together at the bottom under one fold, newest finish first. */
  done: Thread[];
  /** Number of threads shown after filtering. */
  count: number;
}

const DAY_MS = 24 * 60 * 60 * 1000;
const startOfDay = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();

/**
 * What a thread wants from a person, most pressing first: an approval, a question, a plan to
 * confirm, then a result nobody has looked at, a failed one named as such. Null when it wants
 * nothing. The sidebar, its dots and the summaries extensions read all go by this, so a thread is
 * in the same state everywhere. The thread on screen is being read right now: it is never unread.
 */
/** Whether focus mode should show a row: a pin stays, otherwise only a current error, unread
 *  result or live wait. Snoozed and finished conversations stay quiet until their time comes. */
export function threadNeedsFocus(
  t: Pick<Thread, 'waiting' | 'status' | 'unread' | 'pinned' | 'snoozedUntil' | 'doneAt' | 'archivedAt'>,
  now = Date.now(),
): boolean {
  if (t.doneAt || t.archivedAt) return false;
  if (t.pinned) return true;
  if (t.snoozedUntil && Date.parse(t.snoozedUntil) > now) return false;
  return t.waiting || t.status === 'error' || t.unread;
}

export function threadAttention(t: Pick<Thread, 'id' | 'waiting' | 'waitingReason' | 'unread' | 'status' | 'snoozedUntil'>, selectedId: string | null, now = Date.now()): Attention | null {
  // Snoozed, the thread asked not to be heard from until its time comes: no dot, no count, no board block.
  if (t.snoozedUntil && Date.parse(t.snoozedUntil) > now) return null;
  // Older daemons do not say what is awaited; approvals were all there was.
  if (t.waiting) return { kind: t.waitingReason ?? 'approval' };
  if (t.unread && t.id !== selectedId) return { kind: t.status === 'error' ? 'error' : 'unread' };
  return null;
}

/** Whether a thread's snooze still stands at `now`. */
export function snoozed(t: Pick<Thread, 'snoozedUntil'>, now = Date.now()): string | null {
  return t.snoozedUntil && Date.parse(t.snoozedUntil) > now ? t.snoozedUntil : null;
}

/** When a snoozed thread comes back: the clock time today, the date and time on a later day. */
export function snoozeTimeLabel(iso: string, now = new Date()): string {
  const at = new Date(iso);
  const clock = `${String(at.getHours()).padStart(2, '0')}:${String(at.getMinutes()).padStart(2, '0')}`;
  const sameDay = at.getFullYear() === now.getFullYear() && at.getMonth() === now.getMonth() && at.getDate() === now.getDate();
  return sameDay ? clock : `${at.getMonth() + 1}/${at.getDate()} ${clock}`;
}

export type BoardStage = 'backlog' | 'doing' | 'blocked' | 'review' | 'done';

/** The board column a thread sits in, judged in the board's order: done, waiting, running, then what was reported. */
export function boardStage(t: Pick<Thread, 'id' | 'waiting' | 'waitingReason' | 'unread' | 'status' | 'doneAt' | 'report' | 'snoozedUntil'>): BoardStage {
  if (t.doneAt) return 'done';
  const attention = threadAttention(t, null);
  if (attention && attention.kind !== 'unread') return 'blocked';
  if (t.status === 'running') return 'doing';
  return t.report?.stage ?? 'review';
}

/** Whether an attention is a person being waited on, as against a result to look at. */
export const isWait = (a: Attention | null): boolean => a !== null && a.kind !== 'unread' && a.kind !== 'error';

/** What a thread wants, most pressing first; null when it wants nothing. */
export function threadUrgency(t: Thread, selectedId: string | null): number | null {
  const attention = threadAttention(t, selectedId);
  if (attention) return isWait(attention) ? 0 : 1;
  if (t.status === 'running') return 2;
  return null;
}

/** Nested children under top-level topics that bubble priority and activity time in activity/merged views. */
export interface ActivityChildren {
  forks?: Map<string, ForkSubchatItem[]>;
  members?: Map<string, Thread[]>;
}

/** Active non-retired collaboration members grouped by their lead thread id. */
export function teamMembersByRoot(threads: Thread[]): Map<string, Thread[]> {
  const byLead = new Map<string, Thread[]>();
  for (const t of threads) {
    if (t.coordination && !t.coordination.retired && t.coordination.rootId !== t.id) {
      byLead.set(t.coordination.rootId, [...(byLead.get(t.coordination.rootId) ?? []), t]);
    }
  }
  return byLead;
}

/** True when a child branch is supervised by an active topic root and muted in favor of root summaries. */
export function isMutedSupervisedChild(
  t: Pick<Thread, 'id' | 'forkGroup' | 'supervised'>,
  rootIds?: ReadonlySet<string>,
): boolean {
  if (!t.supervised || !t.forkGroup || t.forkGroup === t.id) return false;
  return rootIds ? rootIds.has(t.forkGroup) : true;
}

/** Whether a fork branch should auto-open and peek in activity/merged views. */
export function isHotFork(thread: Thread, selectedId: string | null): boolean {
  if (thread.id === selectedId) return true;
  if (thread.doneAt) return false;
  if (thread.supervised) return thread.status === 'running' || isWait(threadAttention(thread, selectedId));
  return threadUrgency(thread, selectedId) !== null;
}

/** Whether a collaboration member should auto-open and peek in activity/merged views. */
export function isHotTeamMember(thread: Thread, selectedId: string | null): boolean {
  if (thread.id === selectedId) return true;
  if (thread.doneAt) return false;
  return isWait(threadAttention(thread, selectedId)) || thread.status === 'running';
}

/** Order branches for display: urgent first (waiting -> error/unread -> running), undone before done, newest first. */
export function compareBranches(a: Thread, b: Thread, selectedId: string | null): number {
  const ua = a.doneAt ? 99 : (threadUrgency(a, selectedId) ?? 99);
  const ub = b.doneAt ? 99 : (threadUrgency(b, selectedId) ?? 99);
  if (ua !== ub) return ua - ub;
  const da = Number(Boolean(a.doneAt));
  const db = Number(Boolean(b.doneAt));
  if (da !== db) return da - db;
  return b.updatedAt.localeCompare(a.updatedAt) || b.id.localeCompare(a.id);
}

export interface BranchSlice {
  forks: ForkSubchatItem[];
  team: Thread[];
  hiddenCount: number;
}

/**
 * In activity/merged views, an auto-opened topic drawer shows only the branches that need attention,
 * are running, or are currently open, folding quiet history behind a single "expand N more" row.
 */
export function sliceParallelBranches(
  forks: ForkSubchatItem[],
  team: Thread[],
  selectedId: string | null,
  peek: boolean,
): BranchSlice {
  const sortedForks = [...forks].sort((a, b) => compareBranches(a.thread, b.thread, selectedId));
  const sortedTeam = [...team].sort((a, b) => compareBranches(a, b, selectedId));
  if (!peek) return { forks: sortedForks, team: sortedTeam, hiddenCount: 0 };
  const hotForks = sortedForks.filter((f) => isHotFork(f.thread, selectedId));
  const hotTeam = sortedTeam.filter((m) => isHotTeamMember(m, selectedId));
  const total = sortedForks.length + sortedTeam.length;
  const hot = hotForks.length + hotTeam.length;
  if (hot > 0 && hot < total) {
    return { forks: hotForks, team: hotTeam, hiddenCount: total - hot };
  }
  return { forks: sortedForks, team: sortedTeam, hiddenCount: 0 };
}

/** Count threads needing user attention across top-level rows, nested forks, and waiting team members. */
export function sidebarAttentionCount(
  threads: Thread[],
  selectedId: string | null,
  children?: ActivityChildren,
): number {
  const ids = new Set<string>();
  for (const t of threads) {
    if (!t.doneAt && threadAttention(t, selectedId) !== null) ids.add(t.id);
    const { forks, waitingMembers } = bubblingChildren(t.id, selectedId, children);
    for (const f of forks) {
      if (threadAttention(f, selectedId) !== null) ids.add(f.id);
    }
    for (const m of waitingMembers) {
      ids.add(m.id);
    }
  }
  return ids.size;
}

/**
 * Non-done children that count toward a parent topic's priority and activity timestamp:
 * every undone manual fork/handoff/side-chat branch, running supervised child branches (muted for
 * attention badges), plus collaboration members that are waiting on the user.
 */
function bubblingChildren(rootId: string, selectedId: string | null, children?: ActivityChildren): { forks: Thread[]; supervisedForks: Thread[]; waitingMembers: Thread[] } {
  const allForks = (children?.forks?.get(rootId) ?? [])
    .map((item) => item.thread)
    .filter((t) => !t.doneAt);
  const forks = allForks.filter((t) => !t.supervised);
  const supervisedForks = allForks.filter((t) => t.supervised === true);
  const waitingMembers = (children?.members?.get(rootId) ?? [])
    .filter((m) => !m.doneAt && isWait(threadAttention(m, selectedId)));
  return { forks, supervisedForks, waitingMembers };
}

function matchesWithChildren(thread: Thread, query: string, children?: ActivityChildren): boolean {
  if (!query) return true;
  const hit = (t: Thread) => t.title.toLowerCase().includes(query) || t.cwd.toLowerCase().includes(query)
    || researchSearchText(t).toLowerCase().includes(query);
  if (hit(thread)) return true;
  if (children?.forks?.get(thread.id)?.some((f) => hit(f.thread))) return true;
  if (children?.members?.get(thread.id)?.some(hit)) return true;
  return false;
}

/**
 * The list by what is going on, not by where a thread is filed. First the threads that want the
 * user or are at work: waiting for a response, then finished and not yet read, then running. After
 * them every other thread, newest first, under the day it last moved. Pins, sections and projects
 * play no part here. When nested forks or waiting team members exist under a topic, the parent
 * inherits their highest urgency and latest activity time so finished branches never stay buried.
 */
export function buildActivity(
  threads: Thread[],
  search: string,
  now: Date,
  selectedId: string | null,
  children?: ActivityChildren,
  researchScope: (thread: Thread) => string = () => '',
  researchChildren?: ActivityChildren,
): ActivityModel {
  const query = search.trim().toLowerCase();
  const visible = query ? threads.filter((t) => matchesWithChildren(t, query, children)) : threads;

  const meta = new Map<string, { urgent: number | null; activityAt: string }>();
  for (const t of visible) {
    const { forks, supervisedForks, waitingMembers } = bubblingChildren(t.id, selectedId, children);
    const urgents: number[] = [];
    if (!t.doneAt) {
      const own = threadUrgency(t, selectedId);
      if (own !== null) urgents.push(own);
    }
    let activityAt = t.updatedAt;
    for (const f of forks) {
      const u = threadUrgency(f, selectedId);
      if (u !== null) urgents.push(u);
      if (f.updatedAt > activityAt) activityAt = f.updatedAt;
    }
    // Supervised child branches stay muted for attention badges; only active execution keeps the topic live at top.
    for (const f of supervisedForks) {
      if (f.status === 'running') {
        urgents.push(2);
        if (f.updatedAt > activityAt) activityAt = f.updatedAt;
      }
    }
    for (const m of waitingMembers) {
      urgents.push(0);
      if (m.updatedAt > activityAt) activityAt = m.updatedAt;
    }
    meta.set(t.id, { urgent: urgents.length ? Math.min(...urgents) : null, activityAt });
  }

  const researchGroups = collectResearchGroups(visible, selectedId, researchScope, researchChildren ?? children);
  const groupByThread = new Map<string, ResearchGroup>();
  for (const group of researchGroups.values()) {
    const urgents: number[] = [];
    for (const thread of group.threads) {
      const own = meta.get(thread.id)!;
      if (own.urgent !== null) urgents.push(own.urgent);
      if (own.activityAt > group.activityAt) group.activityAt = own.activityAt;
      groupByThread.set(thread.id, group);
    }
    group.urgent = urgents.length ? Math.min(...urgents) : null;
  }

  type Unit = { kind: 'thread'; thread: Thread } | { kind: 'research'; group: ResearchGroup };
  const units: Unit[] = [];
  const emittedGroups = new Set<string>();
  for (const thread of visible) {
    const group = groupByThread.get(thread.id);
    if (group) {
      const bucketId = `${group.scope}\u0000${group.identity}`;
      if (emittedGroups.has(bucketId)) continue;
      emittedGroups.add(bucketId);
      units.push({ kind: 'research', group });
    } else {
      units.push({ kind: 'thread', thread });
    }
  }
  const urgentOf = (unit: Unit): number | null => unit.kind === 'thread' ? meta.get(unit.thread.id)!.urgent : unit.group.urgent;
  const activityOf = (unit: Unit): string => unit.kind === 'thread' ? meta.get(unit.thread.id)!.activityAt : unit.group.activityAt;

  // Finished threads leave the activity order for the bottom fold unless a nested branch needs attention now.
  const busy: Unit[] = [];
  const done: Thread[] = [];
  for (const unit of units) {
    if (unit.kind === 'thread' && unit.thread.doneAt && meta.get(unit.thread.id)!.urgent === null) done.push(unit.thread);
    else busy.push(unit);
  }
  const newestActivity = (a: Unit, b: Unit) => {
    const atA = activityOf(a);
    const atB = activityOf(b);
    return atA < atB ? 1 : atA > atB ? -1 : 0;
  };

  const priority = busy
    .map((unit) => ({ unit, urgent: urgentOf(unit) ?? Infinity }))
    .filter((entry) => entry.urgent !== Infinity)
    .sort((a, b) => a.urgent - b.urgent || newestActivity(a.unit, b.unit))
    .map((entry) => entry.unit);

  const today = startOfDay(now);
  const ages: Array<{ key: string; label: string; within: number }> = [
    { key: 'today', label: t('sidebar.group.today'), within: 0 },
    { key: 'yesterday', label: t('sidebar.group.yesterday'), within: 1 },
    { key: 'week', label: t('sidebar.group.week'), within: 7 },
    { key: 'month', label: t('sidebar.group.month'), within: 30 },
    { key: 'older', label: t('sidebar.group.older'), within: Infinity },
  ];
  const byAge = new Map<string, Unit[]>();
  for (const unit of busy.filter((item) => urgentOf(item) === null).sort(newestActivity)) {
    // Rounded: a day that a clock change made 23 or 25 hours long is still one day.
    const days = Math.round((today - startOfDay(new Date(activityOf(unit)))) / DAY_MS);
    const { key } = ages.find((a) => days <= a.within)!;
    byAge.set(key, [...(byAge.get(key) ?? []), unit]);
  }

  const present = (list: Unit[]) => ({
    threads: list.flatMap((unit) => unit.kind === 'thread' ? [unit.thread] : unit.group.threads),
    rows: list.map((unit): SidebarRow => unit.kind === 'thread'
      ? { kind: 'thread', thread: unit.thread }
      : { kind: 'research', group: unit.group }),
    researchGroups: list.flatMap((unit) => unit.kind === 'research' ? [unit.group] : []),
  });
  const definitions: Array<{ key: string; label: string; units: Unit[] }> = [
    { key: 'priority', label: t('sidebar.group.priority'), units: priority },
    ...ages.map((a) => ({ key: a.key, label: a.label, units: byAge.get(a.key) ?? [] })),
  ];

  return {
    groups: definitions.filter((g) => g.units.length > 0).map((g) => ({ key: g.key, label: g.label, ...present(g.units) })),
    done: done.sort((a, b) => (a.doneAt! < b.doneAt! ? 1 : -1)),
    count: visible.length,
  };
}

export interface ForkSubchatItem {
  thread: Thread;
}

/**
 * Grouped forks folded by their `forkGroup` root id, sorted newest first.
 */
export function forkGroupsByRoot(threads: Thread[]): Map<string, ForkSubchatItem[]> {
  const byId = new Map(threads.map((t) => [t.id, t]));
  const buckets = new Map<string, Thread[]>();
  for (const t of threads) {
    if (!t.forkGroup || t.forkGroup === t.id) continue;
    // Skip active collaboration members here so they are not shown twice.
    if (t.coordination && !t.coordination.retired && t.coordination.rootId !== t.id) continue;
    if (!byId.has(t.forkGroup)) continue;
    buckets.set(t.forkGroup, [...(buckets.get(t.forkGroup) ?? []), t]);
  }
  const result = new Map<string, ForkSubchatItem[]>();
  for (const [groupId, list] of buckets) {
    const sorted = [...list].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || b.id.localeCompare(a.id));
    result.set(groupId, sorted.map((thread) => ({ thread })));
  }
  return result;
}

/** The threads listed as top-level rows: grouped forks fold under their topic, team members under their lead. */
export function ownRows(threads: Thread[]): Thread[] {
  const byId = new Map(threads.map((t) => [t.id, t]));
  const visibleRootIds = new Set<string>();
  for (const t of threads) {
    if (!t.forkGroup && (!t.coordination || t.coordination.rootId === t.id || !byId.has(t.coordination.rootId))) {
      visibleRootIds.add(t.id);
    }
  }
  return threads.filter((t) => {
    if (t.forkGroup && t.forkGroup !== t.id && visibleRootIds.has(t.forkGroup)) return false;
    return !t.coordination || t.coordination.rootId === t.id || !byId.has(t.coordination.rootId);
  });
}

/** Nested branches belong to their topic: a quiet parent stays while a member or fork needs a word. */
export interface FocusChildren {
  members?: ReadonlyMap<string, readonly Thread[]>;
  forks?: ReadonlyMap<string, readonly ForkSubchatItem[]>;
}

/** Root rows to keep in focus mode, including a parent kept solely by an attention-worthy child. */
export function focusRootIds(roots: readonly Thread[], children: FocusChildren = {}, now = Date.now()): Set<string> {
  const ids = new Set<string>();
  for (const root of roots) {
    if (threadNeedsFocus(root, now)
      || (children.members?.get(root.id) ?? []).some((child) => threadNeedsFocus(child, now))
      || (children.forks?.get(root.id) ?? []).some((item) => threadNeedsFocus(item.thread, now))) {
      ids.add(root.id);
    }
  }
  return ids;
}

/** Root rows kept by Focus, without retaining quiet research siblings just to form a parent. */
export function focusVisibleThreads(threads: Thread[], children: FocusChildren = {}, now = Date.now()): Thread[] {
  const ids = focusRootIds(threads, children, now);
  return threads.filter((thread) => ids.has(thread.id));
}

/** A member/fork drawer in focus mode lists only the branches that earned the parent a place. */
export function focusChildThreads<T extends Thread>(list: readonly T[] | undefined, now = Date.now()): T[] {
  return (list ?? []).filter((thread) => threadNeedsFocus(thread, now));
}

/** Filter one host's full thread set for the merged view: kept roots plus their visible children. */
export function focusThreadTree(threads: Thread[], now = Date.now()): Thread[] {
  const members = teamMembersByRoot(threads);
  const forks = forkGroupsByRoot(threads);
  const ids = focusRootIds(ownRows(threads), { members, forks }, now);
  const childIds = new Set<string>();
  for (const id of ids) {
    for (const child of members.get(id) ?? []) if (threadNeedsFocus(child, now)) childIds.add(child.id);
    for (const item of forks.get(id) ?? []) if (threadNeedsFocus(item.thread, now)) childIds.add(item.thread.id);
  }
  return threads.filter((thread) => ids.has(thread.id) || childIds.has(thread.id));
}

/** A search needs this much typed before conversations are looked through; a single letter is in all of them. */
export const SEARCH_MIN = 2;

/** The words of a search, as the daemon takes them: split at spaces, case put aside. */
export function searchTerms(search: string): string[] {
  return [...new Set(search.toLowerCase().split(/\s+/).filter(Boolean))];
}

/** A found passage cut where the searched words are, so they can be marked. Nothing is marked for an empty search. */
export function markTerms(text: string, search: string): Array<{ text: string; hit: boolean }> {
  const terms = searchTerms(search).sort((a, b) => b.length - a.length);
  if (!terms.length) return [{ text, hit: false }];
  const lower = text.toLowerCase();
  const parts: Array<{ text: string; hit: boolean }> = [];
  let at = 0;
  while (at < text.length) {
    let next = -1;
    let len = 0;
    for (const term of terms) {
      const i = lower.indexOf(term, at);
      if (i >= 0 && (next < 0 || i < next)) { next = i; len = term.length; }
    }
    if (next < 0) break;
    if (next > at) parts.push({ text: text.slice(at, next), hit: false });
    parts.push({ text: text.slice(next, next + len), hit: true });
    at = next + len;
  }
  if (at < text.length) parts.push({ text: text.slice(at), hit: false });
  return parts;
}

/**
 * One machine's part of the merged list. `live`: read just now; `cached`: what was last read on
 * this device, a fresh read under way; `loading`: never read here, reading; `failed`: the read
 * failed, the last list (if any) stands in; `offline`: the machine cannot be reached.
 */
export interface HostSource {
  hostId: string | null;
  label: string;
  state: 'live' | 'cached' | 'loading' | 'failed' | 'offline';
  /** When `threads` was read; null when nothing was. */
  at: string | null;
  threads: Thread[];
  /** That machine's agents, for the rows' marks; null while not known on this device. */
  agents?: AgentMarkInfo[] | null;
}

export interface MergedResearchGroup extends ResearchGroup {
  hostId: string | null;
}

export type MergedRow =
  | { kind: 'thread'; thread: Thread; hostId: string | null }
  | { kind: 'research'; group: MergedResearchGroup; hostId: string | null };

export interface MergedModel {
  groups: Array<{
    key: string;
    label: string;
    items: Array<{ thread: Thread; hostId: string | null }>;
    rowItems: MergedRow[];
    researchGroups: MergedResearchGroup[];
  }>;
  /** Threads the person marked done, together at the bottom under one fold. */
  done: Array<{ thread: Thread; hostId: string | null }>;
  count: number;
  /** Machines not read yet, unreachable or failing, in the order given: the list says so rather than leaving them out. */
  notes: HostSource[];
}

/**
 * Every machine's threads in one list, by what is going on, as the activity view orders them.
 * Team members stay under their lead, as in each machine's own list. Thread ids are UUIDs, so the
 * one open on screen cannot be mistaken for a thread of another machine.
 */
function activityChildrenOf(sources: readonly HostSource[]): {
  forks: Map<string, ForkSubchatItem[]>;
  members: Map<string, Thread[]>;
} {
  const forks = new Map<string, ForkSubchatItem[]>();
  const members = new Map<string, Thread[]>();
  for (const source of sources) {
    for (const [rootId, items] of forkGroupsByRoot(source.threads)) {
      forks.set(rootId, [...(forks.get(rootId) ?? []), ...items]);
    }
    for (const [rootId, items] of teamMembersByRoot(source.threads)) {
      members.set(rootId, [...(members.get(rootId) ?? []), ...items]);
    }
  }
  return { forks, members };
}

export function buildMerged(
  sources: HostSource[],
  search: string,
  now: Date,
  selectedId: string | null,
  researchSources?: readonly HostSource[],
): MergedModel {
  const owner = new Map<Thread, string | null>();
  const all: Thread[] = [];
  const { forks, members } = activityChildrenOf(sources);
  // Focus removes quiet children from `sources` for display, but the full tree still decides
  // whether a root can safely fold into a research parent.
  const researchChildren = researchSources ? activityChildrenOf(researchSources) : { forks, members };
  for (const source of sources) {
    for (const thread of ownRows(source.threads)) {
      owner.set(thread, source.hostId);
      all.push(thread);
    }
  }
  const activity = buildActivity(all, search, now, selectedId, { forks, members }, (thread) => owner.get(thread) ?? 'local', researchChildren);
  const hostOf = (thread: Thread): string | null => owner.get(thread) ?? null;
  return {
    groups: activity.groups.map((g) => ({
      key: g.key,
      label: g.label,
      items: g.threads.map((thread) => ({ thread, hostId: hostOf(thread) })),
      rowItems: g.rows.map((row): MergedRow => row.kind === 'thread'
        ? { kind: 'thread', thread: row.thread, hostId: hostOf(row.thread) }
        : { kind: 'research', group: { ...row.group, hostId: hostOf(row.group.latest) }, hostId: hostOf(row.group.latest) }),
      researchGroups: g.researchGroups.map((group) => ({ ...group, hostId: hostOf(group.latest) })),
    })),
    done: activity.done.map((thread) => ({ thread, hostId: owner.get(thread) ?? null })),
    count: activity.count,
    // A remembered list being refreshed reads as it is; one that cannot be refreshed says so.
    notes: sources.filter((s) => s.state === 'loading' || s.state === 'failed' || s.state === 'offline'),
  };
}

/** One directory entry in the sidebar's single-row workspace filter strip. */
export interface WorkspaceFilterItem {
  key: string;
  name: string;
  attention: boolean;
  updatedAt: string;
  count: number;
}

/**
 * Keep the picked project valid against the full list before focus filtering. Otherwise a project
 * whose rows are all quiet disappears from the strip, the selection resets to All, and another
 * project's attention rows leak into the empty focus view.
 */
export function resolveWorkspaceRows(
  allThreads: readonly Thread[],
  rows: readonly Thread[],
  selected: string | null,
  search: string,
): { active: string | null; rows: Thread[] } {
  const projectKeys = new Set<string>();
  for (const thread of allThreads) {
    if (thread.doneAt || thread.scratch || thread.archivedAt) continue;
    projectKeys.add(projectDir(thread).real);
  }
  const active = selected && projectKeys.has(selected) ? selected : null;
  if (!active || search.trim()) return { active, rows: [...rows] };
  return {
    active,
    rows: rows.filter((thread) => thread.doneAt || (!thread.scratch && projectDir(thread).real === active)),
  };
}

/** Measured pixel widths used to decide how many workspace chips fit beside "All" and "+N". */
export interface WorkspaceStripMetrics {
  availableWidth: number;
  allWidth: number;
  moreWidth: number;
  itemWidths: ReadonlyMap<string, number>;
  gap?: number;
  /** Conservative slot count before the DOM has been measured. */
  fallbackSlots?: number;
}

export interface WorkspaceStripLayout {
  visible: WorkspaceFilterItem[];
  overflow: WorkspaceFilterItem[];
  overflowAttention: boolean;
}

/**
 * Splits workspace filter chips into the single-row front strip and the "+N" overflow menu based
 * on measured pixel widths. Never leaves a trailing chip clipped in half: once remaining items
 * exceed the row, they fold cleanly behind "+N". If the active filter lives in overflow, it is
 * promoted to the front slot so the active directory always stays visible.
 */
export function partitionWorkspaceStrip(
  workspaces: readonly WorkspaceFilterItem[],
  activeKey: string | null,
  metrics: WorkspaceStripMetrics,
): WorkspaceStripLayout {
  if (workspaces.length === 0) {
    return { visible: [], overflow: [], overflowAttention: false };
  }

  const gap = metrics.gap ?? 2;
  const { availableWidth, allWidth, moreWidth, itemWidths } = metrics;
  const widthOf = (item: WorkspaceFilterItem) => itemWidths.get(item.key) ?? 88;

  // Before the strip has a real DOM width, show a conservative prefix so the first paint never
  // flashes a row of half-clipped chips.
  if (availableWidth <= 0) {
    const slots = Math.max(1, metrics.fallbackSlots ?? 2);
    const natural = workspaces.slice(0, slots);
    let visible = natural;
    if (activeKey && !natural.some((item) => item.key === activeKey)) {
      const picked = workspaces.find((item) => item.key === activeKey);
      if (picked) {
        visible = [picked, ...workspaces.filter((item) => item.key !== activeKey).slice(0, Math.max(0, slots - 1))];
      }
    }
    const visibleKeys = new Set(visible.map((item) => item.key));
    const overflow = workspaces.filter((item) => !visibleKeys.has(item.key));
    return { visible, overflow, overflowAttention: overflow.some((item) => item.attention) };
  }

  // Everything fits cleanly without a "+N" button.
  const totalWithoutMore = allWidth + workspaces.reduce((sum, item) => sum + gap + widthOf(item), 0);
  if (totalWithoutMore <= availableWidth) {
    return { visible: [...workspaces], overflow: [], overflowAttention: false };
  }

  const budget = availableWidth - allWidth - moreWidth;
  const packPrefix = (ordered: readonly WorkspaceFilterItem[]): WorkspaceFilterItem[] => {
    const picked: WorkspaceFilterItem[] = [];
    // Total overhead for k visible items is (k + 1) gaps: [All] gap [w0] ... [wk-1] gap [+N].
    let used = gap;
    for (const item of ordered) {
      const next = used + gap + widthOf(item);
      if (next <= budget) {
        picked.push(item);
        used = next;
      } else {
        break;
      }
    }
    // Keep at least one visible chip when there is room for a truncated label so the strip
    // still shows the most recent (or active) directory rather than only "All" + "+N".
    if (picked.length === 0 && budget - gap * 2 >= 48) {
      picked.push(ordered[0]);
    }
    return picked;
  };

  let visible = packPrefix(workspaces);
  if (activeKey && !visible.some((item) => item.key === activeKey)) {
    const active = workspaces.find((item) => item.key === activeKey);
    if (active) {
      const reordered = [active, ...workspaces.filter((item) => item.key !== activeKey)];
      visible = packPrefix(reordered);
      if (!visible.some((item) => item.key === activeKey) && budget - gap * 2 >= 48) {
        visible = [active];
      }
    }
  }

  const visibleKeys = new Set(visible.map((item) => item.key));
  const overflow = workspaces.filter((item) => !visibleKeys.has(item.key));
  return { visible, overflow, overflowAttention: overflow.some((item) => item.attention) };
}
