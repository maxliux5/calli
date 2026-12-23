import brandIcon from '../assets/calli.svg';
import { Fragment, useEffect, useLayoutEffect, useRef, useState, type MouseEvent, type ReactNode, type TouchEvent } from 'react';
import { AuthError, type ExternalSession, type HostInfo, type LocalSessionPage, type SearchHit, type Section, type Thread } from '../api';
import type { AgentMarkInfo } from '../thread-cache';
import { clockLabel } from '../timeline';
import { useInTitlebar, useLongPress, useStoredFlag, useStoredSet } from '../hooks';
import { threadMark, waitingLabel, type ThreadMark } from '../notices';
import { folderName } from '../paths';
import { buildActivity, buildMerged, buildSidebar, compareBranches, externalThreadRow, focusChildThreads, focusThreadTree, focusVisibleThreads, forkGroupsByRoot, isHotFork, isHotTeamMember, locateThreadInSidebar, markTerms, navOverflow, partitionWorkspaceStrip, projectDir, researchRowTitle, resolveWorkspaceRows, SEARCH_MIN, sidebarAttentionCount, sliceParallelBranches, sliceResearchGroup, snoozed, snoozeTimeLabel, taggedAgents, teamMembersByRoot, threadNeedsFocus, type ForkSubchatItem, type HostSource, type ResearchGroup, type SidebarRow, type WorkspaceFilterItem } from '../sidebar';
import { timeAgo } from '../sessions';
import { deliveredPreview } from '../timeline';
import { HostSwitcher } from './Hosts';
import { Menu } from './Menu';
import { Popover } from './Popover';
import { ReviewBadge } from './ReviewBadge';
import { PetBustImage, type PetBust } from './Pet';
import type { HostIconName } from '@calli/extension-api';
import { HostIcon } from '../extensions/ui';
import { AgentMark, IconAgents, IconBell, IconCheck, IconCheckCircle, IconChevron, IconClock, IconClose, IconDesktop, IconEdit, IconFork, IconHandover, IconFolder, IconList, IconMore, IconPin, IconPlus, IconSearch, IconSettings, IconSidebar, IconSideChat, IconSparkle, IconServer, IconTarget } from './icons';
import { t } from '../i18n';
import './fork-subchat.css';
import './research-group.css';
import './done-fold.css';

export { folderName } from '../paths';

/** A sidebar row an extension view pinned: its name, its icon, and whether it is on screen. */
export interface ExtensionNavEntry {
  key: string;
  label: string;
  icon: HostIconName;
  active: boolean;
  onOpen: () => void;
}

/** A page the nav lists behind its "more" button: what it is called, and a state worth a glance, like a desktop still connected while minimized. */
interface NavPage {
  key: string;
  label: string;
  icon: (p: { size?: number }) => JSX.Element;
  active: boolean;
  /** A state to keep visible at a glance; such a page stays a row instead of hiding behind the button. */
  live?: boolean;
  /** What the live state says, shown on the dot and on hover. */
  liveLabel?: string;
  onOpen: () => void;
}

interface Props {
  personalDirectory?: string | null;
  /** Keeps a standalone walkthrough's preferences separate from the workspace. */
  storagePrefix?: string;
  showEmptySections?: boolean;
  /** Puts the list away on a wide screen; the top bar then has the button to bring it back. */
  onHide?: () => void;
  threads: Thread[];
  /** Each lead thread's team members, by the lead's id: rows under the lead instead of threads of their own. */
  members?: Map<string, Thread[]>;
  /** Grouped forked sub-conversations by their root thread id: merged into the parallel drawer under the lead. */
  forks?: Map<string, ForkSubchatItem[]>;
  /** Opens the one-step grouped sub-conversation fork dialog for a thread. */
  onForkSubchat?: (thread: Thread) => void;
  /** Toggles a thread's done state immediately from a row. */
  onToggleDone?: (thread: Thread) => void;
  sections: Section[];
  /** For the mark each row shows in place of its agent's name; null while not known, so no name stands in. */
  agents: AgentMarkInfo[] | null;
  selectedId: string | null;
  onSelect: (id: string) => void;
  onNew: () => void;
  /** Starts a new thread with a directory or section pre-filled, from a group's "+". */
  onNewIn: (opts: { cwd?: string; sectionId?: string; scratch?: boolean }) => void;
  onThreadMenu: (thread: Thread, x: number, y: number) => void;
  onSectionMenu: (section: Section, x: number, y: number) => void;
  onNewSection: () => void;
  onOpenTodos?: () => void;
  onOpenDesk?: () => void;
  deskActive?: boolean;
  petBust?: PetBust | null;
  /** The plan page is what the main area shows. */
  todosActive?: boolean;
  /** Opens the machines page, listed behind the nav's "more" button unless it is on screen. */
  onOpenMachines?: () => void;
  machinesActive?: boolean;
  onOpenSchedules?: () => void;
  /** Opens the machine's desktop; absent when the machine shows none. */
  onOpenDesktop?: () => void;
  /** The desktop is minimized, still connected: its row says so. */
  desktopRunning?: boolean;
  /** The scheduled-task page is what the main area shows. */
  schedulesActive?: boolean;
  /** Entries enabled extensions pin to the sidebar: rows of their own after the plans link. */
  extensionNav?: ExtensionNavEntry[];
  /** The phone layout: the list is a page of its own under the conversation, laid out for thumbs. */
  compact?: boolean;
  /** Opens the settings menu, where the look, the archive, importing and signing out are. It grows up and to the left from the point given. */
  onOpenSettings: (x: number, y: number) => void;
  /** Other machines the hub shows, and the one this list is of (null: the hub's own). */
  hosts?: HostInfo[];
  hostId?: string | null;
  onHost?: (id: string | null) => void;
  /** The machine this list is of cannot be reached: its threads are over there, so there is no list. */
  hostDown?: boolean;
  /** No list has been read from this machine yet, live or remembered: empty means "not read", not "none". */
  loading?: boolean;
  /** Every machine's list, the one on screen among them: the sidebar shows them merged. Absent: just this machine's. */
  merged?: HostSource[] | null;
  /** Shows every machine's threads in one list; offered as a tab before the machines. */
  onAll?: () => void;
  /** Opens a thread of another machine, which means switching to that machine. */
  onOpenElsewhere?: (hostId: string | null, threadId: string) => void;
  /** Looks through what was said in every thread; without it the search is of titles and folders only. */
  onSearch?: (query: string) => Promise<SearchHit[]>;
  /** Opens the thread a found turn is in, at that turn. */
  onOpenHit?: (hit: SearchHit) => void;
  /** Searches this machine's agent sessions that are not threads yet; absent in demo and merged view. */
  onSearchExternal?: (query: string, cursor?: string | null) => Promise<LocalSessionPage>;
  /** Opens one of them: import it and continue it as a thread. Rejects to show the failure in place. */
  onImportExternal?: (session: ExternalSession) => Promise<void> | void;
  /** Composer draft keys that currently hold unsent content, for the quiet grey draft dot. */
  draftKeys?: ReadonlySet<string>;
  /** Low-priority prefetch hook fired on hover/press of completed thread rows. */
  onPrefetch?: (thread: Thread, hostId: string | null | undefined, mode: 'hover' | 'down' | 'leave') => void;
  /** A line over the list, such as the demo's way to connect. */
  notice?: ReactNode;
}

/** In the merged list, the machine a row's thread is on when that is not the hub's own, and how to open it if it is not the one on screen. */
/** `agents`: that machine's, by id, when the row is another machine's; null while not known. */
interface Elsewhere { hostId?: string | null; label?: string; offline?: string; open?: (threadId: string) => void; agents?: Map<string, AgentMarkInfo> | null }

/** Manual expand/collapse choice for one trigger group inside one sidebar list. */
const researchStateKey = (scope: string, identity: string) => `${scope}\u0000${identity}`;

/** Where a menu opened from a "more" button should appear: just under the button. */
function below(e: MouseEvent<HTMLElement>): [number, number] {
  const rect = e.currentTarget.getBoundingClientRect();
  return [rect.left, rect.bottom + 4];
}

/** A small "+" on a group header that starts a thread right in that group. */
function GroupAdd({ label, onClick }: { label: string; onClick: () => void }) {
  return (
    <button className="group-add" aria-label={label} title={label} onClick={(e) => {
      e.stopPropagation();
      onClick();
    }}>
      <IconPlus size={14} />
    </button>
  );
}

/** The key that shows and hides the list, as Codex has it. */
export const SIDEBAR_SHORTCUT = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform) ? '⇧⌘S' : 'Ctrl+Shift+S';

export function Sidebar({
  personalDirectory,
  storagePrefix = 'calli.sidebar',
  showEmptySections = true,
  threads,
  members: allMembers,
  forks: allForks,
  onForkSubchat,
  onToggleDone,
  sections,
  agents,
  selectedId,
  onSelect,
  onNew,
  onNewIn,
  onThreadMenu,
  onSectionMenu,
  onNewSection,
  onOpenTodos,
  onOpenDesk,
  deskActive = false,
  petBust,
  todosActive = false,
  onOpenMachines,
  machinesActive = false,
  onOpenSchedules,
  onOpenDesktop,
  desktopRunning = false,
  schedulesActive = false,
  extensionNav = [],
  compact = false,
  onOpenSettings,
  notice,
  onHide,
  hosts = [],
  hostId = null,
  onHost,
  hostDown = false,
  loading = false,
  merged = null,
  onAll,
  onOpenElsewhere,
  onSearch,
  onOpenHit,
  onSearchExternal,
  onImportExternal,
  draftKeys,
  onPrefetch,
}: Props) {
  const [search, setSearch] = useState('');
  // What was said, looked up a moment after the typing stops. `for` is the search the hits answer.
  const [found, setFound] = useState<{ for: string; hits: SearchHit[] } | null>(null);
  const query = search.trim();
  useEffect(() => {
    if (!onSearch || query.length < SEARCH_MIN) { setFound(null); return; }
    let stale = false;
    const timer = setTimeout(() => {
      onSearch(query).then((hits) => { if (!stale) setFound({ for: query, hits }); }).catch(() => { if (!stale) setFound({ for: query, hits: [] }); });
    }, 220);
    return () => { stale = true; clearTimeout(timer); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [query]);
  // Unimported agent sessions are searched only on demand, never mixed into the default list.
  // The scope goes into the result identity so a machine/merged-view switch cannot show stale rows.
  const mergedView = merged !== null;
  const externalScope = `${hostId ?? ''}\0${mergedView ? 'all' : 'one'}`;
  const [externalResults, setExternalResults] = useState<{ for: string; scope: string; sessions: ExternalSession[]; cursor: string | null } | null>(null);
  const [externalStatus, setExternalStatus] = useState<'idle' | 'loading' | 'ready' | 'failed'>('idle');
  const [externalMore, setExternalMore] = useState<'idle' | 'loading' | 'failed'>('idle');
  const [externalAttempt, setExternalAttempt] = useState(0);
  const [externalImporting, setExternalImporting] = useState<string | null>(null);
  const [externalImportError, setExternalImportError] = useState<ExternalSession | null>(null);
  const externalSeq = useRef(0);
  const searchExternalRef = useRef(onSearchExternal);
  searchExternalRef.current = onSearchExternal;
  const canSearchExternal = Boolean(onSearchExternal);
  useEffect(() => {
    const seq = ++externalSeq.current;
    setExternalResults(null);
    setExternalMore('idle');
    setExternalImporting(null);
    setExternalImportError(null);
    if (!canSearchExternal || mergedView || query.length < 1) { setExternalStatus('idle'); return; }
    let stale = false;
    setExternalStatus('loading');
    const timer = setTimeout(() => {
      searchExternalRef.current?.(query, null).then((page) => {
        if (stale || seq !== externalSeq.current) return;
        setExternalResults({ for: query, scope: externalScope, sessions: page.sessions, cursor: page.nextCursor });
        setExternalStatus('ready');
      }).catch((error: unknown) => {
        if (stale || seq !== externalSeq.current) return;
        // App reports an expired token and signs out; there is no retry to offer here.
        if (error instanceof AuthError) { setExternalStatus('idle'); return; }
        setExternalStatus('failed');
      });
    }, 220);
    return () => { stale = true; clearTimeout(timer); };
    // The callback identity changes with App renders; the ref above always calls the latest one.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [query, externalScope, mergedView, externalAttempt, canSearchExternal]);
  // A team is open on its own while a member works or waits, or is the one on screen; a click overrides that.
  const [teamOpen, setTeamOpen] = useState<Map<string, boolean>>(new Map());
  // Research trigger groups: an explicit click overrides the default "peek only hot rows" state.
  const [researchOpen, setResearchOpen] = useState<Map<string, boolean>>(new Map());
  // Topics whose auto-peeked activity drawer was explicitly expanded to show all quiet branches.
  const [peekOpen, setPeekOpen] = useState<Set<string>>(() => new Set());
  // The search field is put away behind a button until it is asked for.
  const [searching, setSearching] = useState(false);
  // Where the nav's "more" pages menu opened from; null when closed.
  const [pagesMenu, setPagesMenu] = useState<[number, number] | null>(null);
  const closeSearch = () => {
    setSearch('');
    setSearching(false);
  };
  // A long press on a row is the phone's right click.
  const longPress = useLongPress<Thread>(onThreadMenu);
  // Touch right-swipe on a thread row toggles done (Apple Mail / Things 3 pattern), leaving left-swipe to close the drawer.
  const [swipe, setSwipe] = useState<{ id: string; dx: number; ready: boolean } | null>(null);
  const swipeRef = useRef<{
    id: string;
    thread: Thread;
    startX: number;
    startY: number;
    dx: number;
    mode: 'idle' | 'swipe' | 'other';
  } | null>(null);
  const swipeSwallowClick = useRef(false);
  const SWIPE_EDGE_PX = 20;
  const SWIPE_LOCK_PX = 10;
  const SWIPE_TRIGGER_PX = 68;
  const SWIPE_MAX_PX = 104;

  const rowTouchHandlers = (thread: Thread, canSwipeDone: boolean) => {
    const lp = longPress(thread);
    if (!canSwipeDone) return lp;
    return {
      onTouchStart: (e: TouchEvent) => {
        lp.onTouchStart(e);
        swipeRef.current = null;
        if (e.touches.length !== 1) return;
        const t0 = e.touches[0];
        if (t0.clientX <= SWIPE_EDGE_PX) return;
        swipeRef.current = { id: thread.id, thread, startX: t0.clientX, startY: t0.clientY, dx: 0, mode: 'idle' };
      },
      onTouchMove: (e: TouchEvent) => {
        lp.onTouchMove(e);
        const cur = swipeRef.current;
        const t0 = e.touches[0];
        if (!cur || !t0 || cur.id !== thread.id || cur.mode === 'other') return;
        const dx = t0.clientX - cur.startX;
        const dy = t0.clientY - cur.startY;
        if (cur.mode === 'idle') {
          if (Math.abs(dy) > SWIPE_LOCK_PX && Math.abs(dy) >= Math.abs(dx)) {
            cur.mode = 'other';
            return;
          }
          if (dx < -SWIPE_LOCK_PX) {
            cur.mode = 'other';
            return;
          }
          if (dx > SWIPE_LOCK_PX && dx > Math.abs(dy) * 1.3) {
            cur.mode = 'swipe';
          } else {
            return;
          }
        }
        const clamped = Math.max(0, dx);
        cur.dx = clamped;
        const visualDx = Math.min(SWIPE_MAX_PX, clamped <= 76 ? clamped : 76 + (clamped - 76) * 0.35);
        const ready = clamped >= SWIPE_TRIGGER_PX;
        setSwipe((prev) => {
          if (ready && !prev?.ready) navigator.vibrate?.(10);
          return { id: thread.id, dx: Math.round(visualDx), ready };
        });
      },
      onTouchEnd: (e: TouchEvent) => {
        lp.onTouchEnd(e);
        const cur = swipeRef.current;
        swipeRef.current = null;
        if (!cur || cur.id !== thread.id || cur.mode !== 'swipe') return;
        const shouldToggle = cur.dx >= SWIPE_TRIGGER_PX;
        setSwipe(null);
        swipeSwallowClick.current = true;
        window.setTimeout(() => { swipeSwallowClick.current = false; }, 320);
        if (shouldToggle) onToggleDone?.(cur.thread);
      },
      onTouchCancel: () => {
        lp.onTouchCancel();
        if (swipeRef.current?.id === thread.id) {
          swipeRef.current = null;
          setSwipe(null);
        }
      },
      onClickCapture: (e: MouseEvent) => {
        lp.onClickCapture(e);
        if (swipeSwallowClick.current) {
          swipeSwallowClick.current = false;
          e.preventDefault();
          e.stopPropagation();
        }
      },
    };
  };
  const inTitlebar = useInTitlebar() && !compact;
  const [collapsed, toggle] = useStoredSet(`${storagePrefix}.collapsed`);
  // The other way to read the list: by what is going on, not by where a thread is filed. Like Codex's activity view.
  const [byActivity, setByActivity] = useStoredFlag(`${storagePrefix}.activity`);
  // Focus hides quiet threads; searching always searches the whole list, whatever the saved switch says.
  const [focusOnly, setFocusOnly] = useStoredFlag(`${storagePrefix}.focus`);
  // Finished work opens as a floating glass drawer anchored above the bottom pill — starts closed
  // on arrival so it never obscures the list, and closes on Escape or outside click.
  const [doneOpen, setDoneOpen] = useState(false);
  const scrollRef = useRef<HTMLDivElement>(null);
  const doneRowsRef = useRef<HTMLDivElement>(null);
  const pendingRevealRef = useRef<{ threadId: string; inDone: boolean } | null>(null);
  const donePopoverRef = useRef<HTMLDivElement>(null);
  const donePillRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!doneOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.isComposing && !document.querySelector('.menu-float, .pop-panel, [role=dialog][aria-modal=true]')) {
        e.preventDefault();
        setDoneOpen(false);
        donePillRef.current?.focus();
      }
    };
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target instanceof Element ? e.target : null;
      if (!target) return;
      if (donePopoverRef.current?.contains(target) || donePillRef.current?.contains(target) || target.closest('.menu-float')) return;
      setDoneOpen(false);
    };
    document.addEventListener('keydown', onKey);
    document.addEventListener('pointerdown', onPointerDown, true);
    return () => {
      document.removeEventListener('keydown', onKey);
      document.removeEventListener('pointerdown', onPointerDown, true);
    };
  }, [doneOpen]);
  // This machine's sessions that are not threads yet mix into the list by their time; every
  // machine's own list (the merged view) shows threads only.
  const [workspace, setWorkspace] = useState<string | null>(null);
  const focusing = focusOnly && !query;
  const focusNow = Date.now();
  // Only rows that need attention survive Focus. Keeping quiet siblings here would leak them
  // through a workspace filter and inflate the parent's count and latest-subtitle.
  const focusedThreads = focusing ? focusVisibleThreads(threads, { members: allMembers, forks: allForks }, focusNow) : threads;
  // Drawers inherit the same filter, so a kept parent never reveals a list of quiet children.
  const members = (() => {
    if (!focusing) return allMembers;
    const next = new Map<string, Thread[]>();
    for (const [id, list] of allMembers ?? []) {
      const kept = focusChildThreads(list, focusNow);
      if (kept.length) next.set(id, kept);
    }
    return next;
  })();
  const forks = (() => {
    if (!focusing) return allForks;
    const next = new Map<string, ForkSubchatItem[]>();
    for (const [id, list] of allForks ?? []) {
      const kept = list.filter((item) => threadNeedsFocus(item.thread, focusNow));
      if (kept.length) next.set(id, kept);
    }
    return next;
  })();
  // Every default view is Calli's own threads. Unimported local sessions appear only as their
  // own search group below the list, so automation directories cannot flood the first screen.
  // Extract distinct project workspaces for single-row quick filtering with a "+N" overflow menu.
  // This list always starts from the full set: focus filters rows inside the picked project, never
  // removes the project itself and silently jumps back to All.
  const workspaces: WorkspaceFilterItem[] = (() => {
    const map = new Map<string, WorkspaceFilterItem>();
    for (const thread of threads) {
      if (thread.doneAt || thread.scratch || thread.archivedAt) continue;
      const dir = projectDir(thread);
      const key = dir.real;
      const name = key === personalDirectory ? t('personal.private') : folderName(dir.cwd);
      const attn = Boolean(thread.waiting || thread.status === 'error');
      const prev = map.get(key);
      if (!prev) map.set(key, { key, name, attention: attn, updatedAt: thread.updatedAt, count: 1 });
      else {
        prev.count += 1;
        if (attn) prev.attention = true;
        if (thread.updatedAt > prev.updatedAt) prev.updatedAt = thread.updatedAt;
      }
    }
    return [...map.values()].sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1));
  })();
  const workspaceView = resolveWorkspaceRows(threads, focusedThreads, workspace, search);
  const activeWorkspace = workspaceView.active;
  const wsStripRef = useRef<HTMLDivElement>(null);
  const wsMeasureRef = useRef<HTMLDivElement>(null);
  const [wsQuery, setWsQuery] = useState('');
  const [wsMetrics, setWsMetrics] = useState<{ availableWidth: number; allWidth: number; moreWidth: number; itemWidths: Map<string, number> }>({
    availableWidth: 0,
    allWidth: 44,
    moreWidth: 52,
    itemWidths: new Map(),
  });
  const wsMeasureSig = workspaces.map((w) => `${w.key}\0${w.name}\0${w.attention ? 1 : 0}`).join('\n');
  useLayoutEffect(() => {
    const strip = wsStripRef.current;
    const ruler = wsMeasureRef.current;
    if (!strip || !ruler) return;
    const measure = () => {
      const availableWidth = Math.floor(strip.clientWidth);
      const allEl = ruler.querySelector<HTMLElement>('[data-ws-measure="all"]');
      const moreEl = ruler.querySelector<HTMLElement>('[data-ws-measure="more"]');
      const allWidth = Math.ceil(allEl?.getBoundingClientRect().width ?? 44);
      const moreWidth = Math.ceil(moreEl?.getBoundingClientRect().width ?? 52);
      const itemWidths = new Map<string, number>();
      for (const el of ruler.querySelectorAll<HTMLElement>('[data-ws-key]')) {
        const key = el.dataset.wsKey;
        if (key) itemWidths.set(key, Math.ceil(el.getBoundingClientRect().width));
      }
      setWsMetrics((prev) => {
        if (
          prev.availableWidth === availableWidth
          && prev.allWidth === allWidth
          && prev.moreWidth === moreWidth
          && prev.itemWidths.size === itemWidths.size
          && [...itemWidths.entries()].every(([k, v]) => prev.itemWidths.get(k) === v)
        ) return prev;
        return { availableWidth, allWidth, moreWidth, itemWidths };
      });
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(strip);
    return () => observer.disconnect();
  }, [wsMeasureSig, compact]);
  const wsStrip = partitionWorkspaceStrip(workspaces, activeWorkspace, {
    ...wsMetrics,
    gap: 2,
    fallbackSlots: compact ? 3 : 2,
  });
  const visibleThreads = workspaceView.rows;
  const model = buildSidebar(visibleThreads, sections, search, selectedId, { forks: allForks, members: allMembers });
  const focusedMerged = focusing && merged ? merged.map((source) => ({ ...source, threads: focusThreadTree(source.threads, focusNow) })) : merged;
  const mergedModel = focusedMerged ? buildMerged(focusedMerged, search, new Date(), selectedId, merged ?? undefined) : null;
  const activity = byActivity && !mergedModel ? buildActivity(visibleThreads, search, new Date(), selectedId, { forks, members }, () => '', { forks: allForks, members: allMembers }) : null;
  const externalActive = canSearchExternal && !mergedView && query.length >= 1;
  const externalForQuery = externalResults?.for === query && externalResults.scope === externalScope ? externalResults : null;
  const externalSessions = externalForQuery?.sessions ?? [];
  // No match is silence: the group appears only with rows, while loading, or with a failure to retry.
  const showExternalSearch = externalActive
    && (externalStatus === 'loading' || externalStatus === 'failed' || externalSessions.length > 0);
  // Out of their project groups, rows say where they are and what was asked last.
  const flat = byActivity || Boolean(mergedModel);
  // The machine on screen being down hides its list, unless every machine is listed.
  const down = hostDown && !mergedModel;
  const wanted = sidebarAttentionCount(threads, selectedId, { members: allMembers, forks: allForks });
  const mergedForksByHost = focusedMerged ? new Map(focusedMerged.map((s) => [s.hostId, forkGroupsByRoot(s.threads)])) : null;
  const mergedMembersByHost = focusedMerged ? new Map(focusedMerged.map((s) => [s.hostId, teamMembersByRoot(s.threads)])) : null;
  const focusHasRows = mergedModel ? (merged ?? []).some((source) => source.threads.length > 0) : threads.length > 0;
  const focusEmpty = focusing
    && focusHasRows
    && !loading
    && !(merged ?? []).some((source) => source.state === 'loading')
    && (mergedModel ? mergedModel.groups.length === 0 : visibleThreads.length === 0);
  // While searching, everything is expanded so matches are never hidden inside a closed group.
  const isOpen = (key: string) => Boolean(search.trim()) || !collapsed.has(key);

  // Leaving activity view reveals the currently viewed thread in its project/section group, like Codex.
  const toggleActivity = () => {
    const next = !byActivity;
    if (!next && !mergedModel && selectedId) {
      const loc = locateThreadInSidebar(model, selectedId, members, forks);
      if (loc) {
        if (loc.groupKey && collapsed.has(loc.groupKey)) toggle(loc.groupKey);
        if (loc.parallelParentId && teamOpen.get(loc.parallelParentId) === false) {
          setTeamOpen((old) => new Map(old).set(loc.parallelParentId!, true));
        }
        if (loc.researchGroupKey) {
          setResearchOpen((old) => new Map(old).set(researchStateKey(loc.groupKey ?? '', loc.researchGroupKey!), true));
        }
        if (loc.inDone) setDoneOpen(true);
        pendingRevealRef.current = { threadId: selectedId, inDone: loc.inDone };
      }
    }
    setByActivity(next);
  };

  useLayoutEffect(() => {
    const pending = pendingRevealRef.current;
    if (!pending || byActivity) return;
    pendingRevealRef.current = null;
    const container = pending.inDone ? doneRowsRef.current : scrollRef.current;
    if (!container) return;
    const target = [...container.querySelectorAll<HTMLElement>('[data-thread-id]')].find(
      (el) => el.dataset.threadId === pending.threadId,
    );
    if (!target) return;
    const cRect = container.getBoundingClientRect();
    const tRect = target.getBoundingClientRect();
    const top = container.scrollTop + (tRect.top - cRect.top) - (cRect.height - tRect.height) / 2;
    container.scrollTop = Math.max(0, Math.min(container.scrollHeight - container.clientHeight, top));
  }, [byActivity, doneOpen, collapsed, teamOpen, researchOpen]);

  const MARK_LABELS = { waiting: t('notices.unknown.label'), running: t('status.running'), error: t('status.error'), unread: t('sidebar.unread'), draft: t('sidebar.draft') } as const;
  const hasDraft = (threadId: string, onHost: string | null = hostId) => Boolean(draftKeys?.has(onHost ? `host:${onHost}:${threadId}` : threadId));
  const agentById = new Map((agents ?? []).map((a) => [a.id, a]));
  const tagged = taggedAgents(agents ?? []);

  /**
   * `on`: in the merged list, the other machine the thread is on (named on the row), and how to open
   * it there. The host routes menu actions to that same machine.
   */
  const row = (thread: Thread, title = thread.title, preview = thread.preview, on?: Elsewhere, inDone = false, researchChild = false) => {
    const open = on?.open;
    const mark = threadMark(thread, thread.id === selectedId, hasDraft(thread.id, on ? (on.hostId ?? null) : hostId));
    const offline = on?.offline ?? (!on && hostDown ? t('sidebar.hostDown') : undefined);
    // A row of another machine is marked by that machine's agents, not by the ones on screen.
    const theirs = on && on.agents !== undefined;
    const known = theirs ? on.agents !== null : agents !== null;
    const byId = theirs ? on.agents ?? new Map<string, AgentMarkInfo>() : agentById;
    const tags = theirs ? taggedAgents([...byId.values()]) : tagged;
    const agent = byId.get(thread.agent);
    const hint = [agent && tags.has(agent.id) ? agent.label : null, thread.worktree ? t('sidebar.inWorktree', thread.worktree.branch) : null, thread.forkedFrom ? t('sidebar.fork') : null, thread.schedule ? t('sidebar.scheduleRun', thread.schedule.name) : null].filter(Boolean).join(' · ');
    // Filed by project, the list is for scanning: a title per row, as in Codex. The latest ask
    // shows where it helps finding something, by activity and in a search. A thread that needs a
    // hand says so in every view; one told to come back later says when.
    const detail = flat || query ? preview : null;
    const back = snoozed(thread);
    const note = mark === 'waiting' ? waitingLabel(thread) : mark === 'error' ? t('sidebar.failed') : back ? t('sidebar.snoozedNote', snoozeTimeLabel(back)) : null;
    const parentDone = flat && Boolean(thread.doneAt) && !inDone;
    const canToggleDone = !thread.archivedAt && Boolean(onToggleDone);
    const activeSwipe = swipe?.id === thread.id ? swipe : null;
    return (
    <div
      key={thread.id}
      data-thread-id={thread.id}
      className={`thread-row${thread.id === selectedId ? ' active' : ''}${mark === 'unread' || mark === 'waiting' ? ' attention' : ''}${activeSwipe ? ' swiping' : ''}${researchChild ? ' research-child' : ''}`}
      onContextMenu={(e) => {
        e.preventDefault();
        onThreadMenu(thread, e.clientX, e.clientY);
      }}
      {...rowTouchHandlers(thread, canToggleDone)}
    >
      {activeSwipe && (
        <span
          className={`row-swipe-reveal${activeSwipe.ready ? ' ready' : ''}${thread.doneAt ? ' is-undo' : ''}`}
          style={{ width: activeSwipe.dx }}
          aria-hidden="true"
        >
          <span className="row-swipe-reveal-inner">
            <IconCheckCircle size={15} filled={activeSwipe.ready} />
            <span>{thread.doneAt ? t('actions.reopenShort') : t('actions.doneShort')}</span>
          </span>
        </span>
      )}
      {/* Two accounts of one agent share a mark; which one runs the thread shows on hover and in the
          open thread's top bar, not as text on every row. */}
      <button
        className="thread-item"
        style={activeSwipe ? { transform: `translateX(${activeSwipe.dx}px)` } : undefined}
        onClick={() => (open ? open(thread.id) : onSelect(thread.id))}
        onPointerEnter={() => onPrefetch?.(thread, on ? (on.hostId ?? null) : hostId, 'hover')}
        onPointerLeave={() => onPrefetch?.(thread, on ? (on.hostId ?? null) : hostId, 'leave')}
        onPointerDown={() => onPrefetch?.(thread, on ? (on.hostId ?? null) : hostId, 'down')}
        title={[on?.label && open ? t('sidebar.merged.openOn', on.label) : null, hint].filter(Boolean).join(' · ') || undefined}
      >
        <span className="thread-text">
          <span className="thread-head">
            <span className="thread-title">{title}</span>
            {/* Beside the title, so the row stays one line like the rest. The class follows the note's own kind, not the row's dot. */}
            {note && <span className={`thread-note ${mark === 'waiting' || mark === 'error' ? mark : 'snoozed'}`}>{note}</span>}
            {parentDone && <span className="thread-note parent-done">{t('sidebar.parentDone')}</span>}
            {/* Out of its project group, a thread says where it is. */}
            {flat && on?.label && <span className="thread-host" title={on.label}>{on.label}</span>}
            {flat && <span className="thread-dir">{folderName(projectDir(thread).cwd)}</span>}
          </span>
          {detail && <span className="thread-preview">{detail}</span>}
        </span>
        <span className="thread-meta">
          {researchChild && <time className="research-row-time" dateTime={thread.updatedAt}>{timeAgo(thread.updatedAt, now)}</time>}
          {agent?.icon ? (
            <span className="agent-mark" role="img" aria-label={agent.label} title={agent.label}>
              <AgentMark path={agent.icon} size={compact ? 13 : 12} />
            </span>
          ) : known ? (
            // An agent without a mark, or one this machine no longer has: its name, as before.
            <span className="agent-tag">{thread.agent}</span>
          ) : null}
          {offline ? <span className="dot offline" role="img" aria-label={offline} title={offline} /> : mark && <span className={`dot ${mark}`} role="img" aria-label={mark === 'waiting' ? waitingLabel(thread) : MARK_LABELS[mark]} title={mark === 'waiting' ? waitingLabel(thread) : MARK_LABELS[mark]} />}
        </span>
      </button>
      <div className="row-actions">
        {canToggleDone && (
          <button
            type="button"
            className={`row-quick${thread.doneAt ? ' is-done' : ''}`}
            aria-label={thread.doneAt ? t('actions.unmarkDone') : t('actions.markDone')}
            title={thread.doneAt ? t('actions.unmarkDone') : t('actions.markDone')}
            onClick={(e) => { e.stopPropagation(); onToggleDone?.(thread); }}
          >
            <IconCheckCircle size={15} filled={Boolean(thread.doneAt)} />
          </button>
        )}
        <button className="row-more" aria-label={t('sidebar.more', thread.title)} onClick={(e) => onThreadMenu(thread, ...below(e))}>
          <IconMore size={16} />
        </button>
      </div>
    </div>
    );
  };

  const now = Date.now();
  /** Who in a team comes first: whoever is at work or waiting, then whoever was last heard from. */
  const busy = (thread: Thread) => (thread.waiting ? 2 : thread.status === 'running' ? 1 : 0);

  // One run of overlapping agent marks, the frontmost carrying the most urgency; the words stay in
  // the button's label. Like Orca's crew stack. Null when any agent has no mark, so text takes over.
  const stackLine = (list: Thread[], dimQuiet = true, on?: Elsewhere, onOf?: (thread: Thread) => Elsewhere | undefined) => {
    const chips = list.map((m) => {
      const target = onOf ? onOf(m) : on;
      const byId = target && target.agents !== undefined ? target.agents ?? new Map<string, AgentMarkInfo>() : agentById;
      return { id: m.id, mark: byId.get(m.agent)?.icon, quiet: busy(m) === 0 && !threadMark(m, m.id === selectedId) };
    });
    if (chips.some((c) => !c.mark)) return null;
    const shown = chips.slice(0, 3);
    return <span className="stack-line">
      {shown.map((c, i) => <span key={c.id} className={`stack-chip${dimQuiet && c.quiet ? ' dim' : ''}`} style={{ zIndex: shown.length - i }}><AgentMark path={c.mark as string} size={compact ? 14 : 13} /></span>)}
      {chips.length > shown.length && <span className="stack-more" aria-hidden="true">+{chips.length - shown.length}</span>}
    </span>;
  };
  // One dot stands for the whole run: waiting, then error, unread, running, draft; none when all is quiet.
  const runDot = (list: Thread[], on?: Elsewhere, onOf?: (thread: Thread) => Elsewhere | undefined) => {
    const marks = [...new Set(list.map((m) => {
      const target = onOf ? onOf(m) : on;
      const draftHost = target ? (target.hostId ?? null) : hostId;
      return threadMark(m, m.id === selectedId, hasDraft(m.id, draftHost));
    }).filter(Boolean))] as ThreadMark[];
    const mark = (['waiting', 'error', 'unread', 'running', 'draft'] as const).find((m) => marks.includes(m));
    return mark ? <span className={`dot ${mark}`} role="img" aria-label={MARK_LABELS[mark]} title={MARK_LABELS[mark]} /> : null;
  };

  /**
   * Compact folder for Lark research threads. Quiet unread results stay folded into the parent dot;
   * only the selected, running or waiting conversations peek out by themselves.
   */
  const researchGroupRow = (group: ResearchGroup, scope: string, on?: Elsewhere, onOf?: (thread: Thread) => Elsewhere | undefined) => {
    const stateKey = researchStateKey(scope, group.identity);
    const manual = researchOpen.get(stateKey);
    const searching = query.length > 0;
    const sliced = sliceResearchGroup(group, selectedId, { search: searching, manualOpen: manual, focusing });
    const { allOpen, closed, hiddenCount } = sliced;
    const children = sliced.threads;
    const summaryThreads = sliced.effectiveThreads;
    if (focusing && summaryThreads.length === 0) return null;
    const latest = summaryThreads.reduce((newest, thread) => thread.updatedAt > newest.updatedAt ? thread : newest, summaryThreads[0]);
    const label = group.fallback ? t('sidebar.research.fallback') : group.key;
    const unread = summaryThreads.filter((thread) => thread.unread && thread.id !== selectedId && !snoozed(thread)).length;
    const hasSelected = summaryThreads.some((thread) => thread.id === selectedId);
    const groupLabel = t('sidebar.research.group', label, summaryThreads.length);
    const action = allOpen ? t('sidebar.research.collapse', label) : t('sidebar.research.expand', label);
    const setOpen = (open: boolean) => setResearchOpen((old) => new Map(old).set(stateKey, open));
    return (
      <div
        key={`research:${group.scope}:${group.identity}`}
        className={`research-group${hasSelected ? ' has-selected' : ''}${allOpen ? ' open' : ''}`}
        data-research-group={group.identity}
      >
        <div className="thread-row research-group-row">
          <button
            type="button"
            className="thread-item research-group-item"
            aria-expanded={allOpen}
            aria-label={`${groupLabel} · ${action}`}
            title={action}
            onClick={() => setOpen(!allOpen)}
          >
            <span className="thread-text">
              <span className="thread-head">
                <span className="thread-title">{label}</span>
                {!group.fallback && <span className="research-kind">{t('sidebar.research.badge')}</span>}
                <span className="research-count">{summaryThreads.length}</span>
                {on?.label && <span className="thread-host" title={on.label}>{on.label}</span>}
              </span>
              {flat && <span className="thread-preview research-latest">{researchRowTitle(latest.title)}</span>}
            </span>
            <span className="thread-meta research-group-meta">
              {unread > 0 && (
                <span className="research-unread-count" title={t('sidebar.research.unread', unread)} aria-label={t('sidebar.research.unread', unread)}>
                  {unread}
                </span>
              )}
              {runDot(summaryThreads, on, onOf)}
              {stackLine(summaryThreads, true, on, onOf)}
              <IconChevron size={13} open={allOpen} />
            </span>
          </button>
        </div>
        {!closed && children.length > 0 && (
          <div className="research-children">
            {children.map((thread) => {
              const title = researchRowTitle(thread.title);
              const trimmedPreview = thread.preview?.trim() ?? '';
              const preview = trimmedPreview && trimmedPreview !== title.trim() ? trimmedPreview : null;
              const childOn = onOf ? onOf(thread) : on;
              return row(thread, title, preview, childOn, false, true);
            })}
            {hiddenCount > 0 && children.length > 0 && (
              <button type="button" className="research-more" onClick={() => setOpen(true)}>
                <span>{t('sidebar.research.expandMore', hiddenCount)}</span>
                <IconChevron size={12} open={false} />
              </button>
            )}
          </div>
        )}
      </div>
    );
  };

  const loadMoreExternal = () => {
    const current = externalResults;
    const search = searchExternalRef.current;
    if (!current?.cursor || !search || externalMore === 'loading') return;
    const seq = externalSeq.current;
    setExternalMore('loading');
    search(current.for, current.cursor).then((page) => {
      if (seq !== externalSeq.current) return;
      setExternalResults((prev) => {
        if (!prev || prev.for !== current.for || prev.scope !== current.scope) return prev;
        const seen = new Set(prev.sessions.map((s) => `${s.agent}:${s.sessionId}`));
        const added = page.sessions.filter((s) => !seen.has(`${s.agent}:${s.sessionId}`));
        return { ...prev, sessions: [...prev.sessions, ...added], cursor: page.nextCursor };
      });
      setExternalMore('idle');
    }).catch((error: unknown) => {
      if (seq !== externalSeq.current) return;
      if (error instanceof AuthError) { setExternalMore('idle'); return; }
      setExternalMore('failed');
    });
  };

  const importExternalSession = async (session: ExternalSession) => {
    if (!onImportExternal || externalImporting !== null) return;
    const key = `${session.agent}:${session.sessionId}`;
    const seq = externalSeq.current;
    setExternalImporting(key);
    setExternalImportError(null);
    try {
      await onImportExternal(session);
      if (seq === externalSeq.current) {
        setExternalResults((prev) => prev ? {
          ...prev,
          sessions: prev.sessions.filter((s) => `${s.agent}:${s.sessionId}` !== key),
        } : prev);
      }
    } catch (error) {
      if (seq === externalSeq.current && !(error instanceof AuthError)) setExternalImportError(session);
    } finally {
      // A query/scope switch already cleared the busy state; do not clear a newer import's row.
      if (seq === externalSeq.current) setExternalImporting(null);
    }
  };

  /**
   * A conversation found through local-session search. It looks quieter than a thread: opening
   * it imports it, which takes a moment and can fail — both said in place.
   */
  const externalRow = (thread: Thread) => {
    const session = thread.external!;
    const key = `${session.agent}:${session.sessionId}`;
    const busy = externalImporting === key;
    const agent = agentById.get(session.agent);
    return (
      <div key={thread.id} className="thread-row external">
        <button
          className="thread-item"
          disabled={externalImporting !== null || !onImportExternal}
          onClick={() => void importExternalSession(session)}
          title={t('sidebar.externalHint')}
        >
          <span className="thread-text">
            <span className="thread-head">
              <span className="thread-title">{thread.title}</span>
              {busy && <span className="thread-note external">{t('sidebar.externalImporting')}</span>}
              {session.title.trim() && <span className="thread-dir">{folderName(session.cwd)}</span>}
            </span>
          </span>
          <span className="thread-meta">
            {agent?.icon ? (
              <span className="agent-mark" role="img" aria-label={agent.label} title={agent.label}>
                <AgentMark path={agent.icon} size={compact ? 13 : 12} />
              </span>
            ) : agents !== null ? (
              <span className="agent-tag">{session.agent}</span>
            ) : null}
            {/* The one quiet mark that this is a conversation on disk, not a thread yet; the row's
                tooltip says it in words. */}
            <i className="external-dot" aria-hidden="true" />
          </span>
        </button>
      </div>
    );
  };

  const teamOf = (thread: Thread) => members?.get(thread.id);
  const forksOf = (list: Thread[], team: Thread[] = []): ForkSubchatItem[] => {
    if (!forks?.size) return [];
    const teamIds = new Set(team.map((m) => m.id));
    const seen = new Set<string>();
    const out: ForkSubchatItem[] = [];
    for (const seg of list) {
      for (const item of forks.get(seg.id) ?? []) {
        if (seen.has(item.thread.id) || teamIds.has(item.thread.id)) continue;
        seen.add(item.thread.id);
        out.push(item);
      }
    }
    return out;
  };
  const parallelOpenFor = (keyId: string, forkItems: ForkSubchatItem[], team: Thread[], inDone = false) => {
    if (search.trim()) return true;
    const manual = teamOpen.get(keyId);
    if (manual !== undefined) return manual;
    if (flat && !inDone) {
      return forkItems.some((f) => isHotFork(f.thread, selectedId)) || team.some((m) => isHotTeamMember(m, selectedId));
    }
    return [...forkItems.map((f) => f.thread), ...team].some((m) => busy(m) > 0 || m.id === selectedId);
  };
  /** Horizontal axis under a card: forked sub-conversations + team members in one drawer (orthogonal to vertical handover chain). */
  const parallelToggle = (keyThread: Thread, forkItems: ForkSubchatItem[], team: Thread[], on?: Elsewhere, inDone = false, inline = false, onOpen?: () => void) => {
    const allThreads = [...forkItems.map((f) => f.thread), ...team];
    const sorted = [...allThreads].sort((a, b) => compareBranches(a, b, selectedId));
    const open = parallelOpenFor(keyThread.id, forkItems, team, inDone);
    const working = sorted.filter((m) => m.status === 'running').length;
    const waiting = sorted.filter((m) => m.waiting).length;
    const stack = stackLine(sorted, true, on);
    const label = forkItems.length > 0 ? t('sidebar.parallel', sorted.length) : t('sidebar.agents', sorted.length);
    return <button className={`handover-toggle${inline ? ' inline' : ''}`} aria-expanded={open} onClick={() => {
      if (!open) onOpen?.();
      else setPeekOpen((old) => { if (!old.has(keyThread.id)) return old; const next = new Set(old); next.delete(keyThread.id); return next; });
      setTeamOpen((old) => new Map(old).set(keyThread.id, !open));
    }}
      aria-label={[label, waiting ? t('sidebar.waitingCount', waiting) : working ? t('team.running', working) : null, open ? t('sidebar.collapseTeam', keyThread.title) : t('sidebar.expandTeam', keyThread.title)].filter(Boolean).join(' · ')}>
      {inline && <span className="handover-toggle-kind">{forkItems.length > 0 ? <IconFork size={13} /> : <IconAgents size={13} />}</span>}
      {stack ? <>
        {runDot(sorted, on)}
        {stack}
      </> : <>
        {runDot(sorted, on)}
        {!inline && forkItems.length > 0 && <span className="fork-toggle-ico"><IconFork size={12} /></span>}
        <span>{label}</span>
        {(waiting || working) > 0 && <span className="team-note">{waiting ? t('sidebar.waitingCount', waiting) : t('team.running', working)}</span>}
      </>}
      {!inline && <IconChevron size={13} open={open} />}
    </button>;
  };
  const parallelList = (keyThread: Thread, forkItems: ForkSubchatItem[], team: Thread[], on?: Elsewhere, inDone = false) => {
    if (!parallelOpenFor(keyThread.id, forkItems, team, inDone)) return null;
    const peek = flat && !inDone && !search.trim() && !peekOpen.has(keyThread.id) && teamOpen.get(keyThread.id) !== true;
    const { forks: sortedForks, team: sortedTeam, hiddenCount } = sliceParallelBranches(forkItems, team, selectedId, peek);
    const askPrefix = t('sideChat.threadTitle', '');
    const theirs = Boolean(on && on.agents !== undefined);
    const known = theirs ? on!.agents !== null : agents !== null;
    const byId = theirs ? on!.agents ?? new Map<string, AgentMarkInfo>() : agentById;
    const draftHost = on ? (on.hostId ?? null) : hostId;
    const pickChild = (id: string) => (on?.open ? onOpenElsewhere?.(on.hostId ?? null, id) : onSelect(id));
    const memberBadge = (
      thread: Thread,
      kindIcon: React.ReactNode,
      kindLabel: string,
      mark: ThreadMark | null,
      done = false,
    ) => {
      const agent = byId.get(thread.agent);
      const hasStatus = done || Boolean(mark);
      const statusLabel = mark === 'waiting' ? waitingLabel(thread) : mark ? MARK_LABELS[mark] : t('status.idle');
      return (
        <span className={`handover-member-badge${hasStatus ? ' has-status' : ''}`}>
          <span className="handover-member-tile">
            {agent?.icon
              ? <span className="agent-mark" role="img" aria-label={agent.label} title={agent.label}><AgentMark path={agent.icon} size={compact ? 14.5 : 13.5} /></span>
              : known ? <span className="agent-tag" title={thread.agent}>{thread.agent.slice(0, 2)}</span> : null}
          </span>
          {done
            ? <span className="fork-done-mark" role="img" aria-label={t('sidebar.done')} title={t('sidebar.done')}><IconCheck size={8} /></span>
            : mark
              ? <span className={`dot ${mark}`} role="img" aria-label={statusLabel} title={statusLabel} />
              : null}
          <span className="fork-kind-ico" role="img" aria-label={kindLabel} title={kindLabel}>{kindIcon}</span>
        </span>
      );
    };
    const kindSize = compact ? 10.5 : 9.5;
    return <div className="handover-members">
      {sortedForks.map(({ thread: f }) => {
        const agent = byId.get(f.agent);
        const mark = threadMark(f, f.id === selectedId, hasDraft(f.id, draftHost));
        const kind = f.forkKind ?? (f.agentSessionId && f.forkedFrom ? 'fork' : 'handoff');
        const kindLabel = kind === 'handoff' ? t('sidebar.kind.handoff') : kind === 'ask' ? t('sidebar.kind.ask') : t('sidebar.kind.fork');
        const kindIcon = kind === 'handoff' ? <IconHandover size={kindSize} /> : kind === 'ask' ? <IconSideChat size={kindSize} /> : <IconFork size={kindSize} />;
        const displayTitle = kind === 'ask' && askPrefix && f.title.startsWith(askPrefix)
          ? f.title.slice(askPrefix.length) || f.title
          : f.title;
        return <div key={f.id} className={`handover-member-row${f.id === selectedId ? ' active' : ''}`}>
          <button
            data-thread-id={f.id}
            className={`handover-member${f.id === selectedId ? ' active' : ''}${f.doneAt ? ' is-done' : ''}`}
            aria-current={f.id === selectedId ? 'true' : undefined}
            title={[kindLabel, agent?.label ?? f.agent, f.forkTag, f.title].filter(Boolean).join(' · ')}
            onClick={() => pickChild(f.id)}
            onPointerEnter={() => onPrefetch?.(f, draftHost, 'hover')}
            onPointerLeave={() => onPrefetch?.(f, draftHost, 'leave')}
            onPointerDown={() => onPrefetch?.(f, draftHost, 'down')}
            onContextMenu={on?.open ? undefined : (e) => { e.preventDefault(); onThreadMenu(f, e.clientX, e.clientY); }}
            {...(on?.open ? {} : longPress(f))}
          >
            {memberBadge(f, kindIcon, kindLabel, mark, Boolean(f.doneAt))}
            {f.forkTag ? <span className="fork-tag-pill">{f.forkTag}</span> : null}
            {(!f.forkTag || displayTitle !== f.forkTag) ? <span className="handover-member-name">{displayTitle}</span> : <span className="handover-member-name" />}
          </button>
          {f.review ? <ReviewBadge review={f.review} onOpen={(id) => pickChild(id)} /> : null}
          <time className="handover-member-time" dateTime={f.updatedAt}>{timeAgo(f.updatedAt, now)}</time>
          {!on?.open ? (
            <button
              type="button"
              className="fork-row-more"
              aria-label={t('sidebar.more', f.title)}
              title={t('sidebar.more', f.title)}
              onClick={(e) => onThreadMenu(f, ...below(e))}
            >
              <IconMore size={14} />
            </button>
          ) : null}
        </div>;
      })}
      {sortedTeam.map((m) => {
        const mark = threadMark(m, m.id === selectedId, hasDraft(m.id, draftHost));
        return <button
          key={m.id}
          data-thread-id={m.id}
          className={`handover-member${m.id === selectedId ? ' active' : ''}`}
          aria-current={m.id === selectedId ? 'true' : undefined}
          title={m.title}
          onClick={() => pickChild(m.id)}
          onPointerEnter={() => onPrefetch?.(m, draftHost, 'hover')}
          onPointerLeave={() => onPrefetch?.(m, draftHost, 'leave')}
          onPointerDown={() => onPrefetch?.(m, draftHost, 'down')}
          onContextMenu={on?.open ? undefined : (e) => { e.preventDefault(); onThreadMenu(m, e.clientX, e.clientY); }}
          {...(on?.open ? {} : longPress(m))}
        >
          {memberBadge(m, <IconAgents size={kindSize} />, t('sidebar.kind.team'), mark)}
          <span className="handover-member-name team-member-text">{deliveredPreview(m.coordination?.doing ?? '') || m.title}</span>
          <time className="handover-member-time" dateTime={m.updatedAt}>{timeAgo(m.updatedAt, now)}</time>
        </button>;
      })}
      {hiddenCount > 0 && (
        <button
          type="button"
          className="fork-peek-more"
          onClick={() => setPeekOpen((old) => new Set(old).add(keyThread.id))}
        >
          <span>{t('sidebar.expandMoreBranches', hiddenCount)}</span>
          <IconChevron size={12} open={false} />
        </button>
      )}
      {!on?.open && onForkSubchat && forkItems.length > 0 && hiddenCount === 0 && (
        <button type="button" className="fork-add-row" onClick={() => onForkSubchat(keyThread)}>
          <IconPlus size={12} />
          <span>{t('sidebar.addForkSubchat')}</span>
        </button>
      )}
    </div>;
  };
  // Like Orca's agents under a task: the topic's row, then one line per forked conversation or member.
  const entry = (thread: Thread, on?: Elsewhere, inDone = false) => {
    const team = on?.open
      ? (mergedMembersByHost?.get(on.hostId ?? null)?.get(thread.id) ?? [])
      : (teamOf(thread) ?? []);
    const forkItems = on?.open
      ? (mergedForksByHost?.get(on.hostId ?? null)?.get(thread.id) ?? []).filter((f) => !team.some((m) => m.id === f.thread.id))
      : forksOf([thread], team);
    const allParallel = [...forkItems.map((f) => f.thread), ...team];
    if (!allParallel.length) return row(thread, thread.title, thread.preview, on, inDone);
    const current = thread.id === selectedId || allParallel.some((m) => m.id === selectedId);
    return <div key={thread.id} className={`handover-group team-group${parallelOpenFor(thread.id, forkItems, team, inDone) ? ' open' : ''}${current ? ' selected' : ''}`}>
      {row(thread, thread.title, thread.preview, on, inDone)}
      {parallelToggle(thread, forkItems, team, on, inDone)}
      {parallelList(thread, forkItems, team, on, inDone)}
    </div>;
  };

  const groupedRows = (list: Thread[], inDone = false) => list.map((thread) => entry(thread, undefined, inDone));

  const sidebarRows = (rows: SidebarRow[], scope: string, on?: Elsewhere) => rows.map((item) => item.kind === 'thread'
    ? entry(item.thread, on)
    : researchGroupRow(item.group, scope, on));

  const group = (key: string, head: React.ReactNode, list: Thread[], extra?: React.ReactNode, emptyHint?: string, rows?: SidebarRow[]) => (
    <section key={key} className="thread-group">
      <div className="group-head-row">
        <button className="group-head" aria-expanded={isOpen(key)} onClick={() => toggle(key)}>
          <span className="group-chevron">
            <IconChevron size={13} open={isOpen(key)} />
          </span>
          {head}
        </button>
        {extra}
      </div>
      {isOpen(key) && (list.length ? (rows ? sidebarRows(rows, key) : groupedRows(list)) : emptyHint ? <p className="group-empty">{emptyHint}</p> : null)}
    </section>
  );

  const empty = (
    <p className="group-empty top" role={loading ? 'status' : undefined}>
      {loading ? t('sidebar.loading') : search.trim() ? t('sidebar.noMatch') : compact ? t('sidebar.emptyPhone') : t('sidebar.empty')}
    </p>
  );

  const showAllThreads = () => {
    setFocusOnly(false);
    setWorkspace(null);
  };
  const focusEmptyState = (
    <div className="sidebar-focus-empty">
      <span className="sidebar-focus-empty-title"><IconCheckCircle size={16} />{t('sidebar.focusEmpty')}</span>
      <button type="button" className="ghost sidebar-focus-reset" onClick={showAllThreads}>
        {t('sidebar.focusShowAll')}
      </button>
    </div>
  );

  const clock = (at: string | null) => {
    if (!at) return null;
    const d = new Date(at);
    const sameDay = d.toDateString() === new Date().toDateString();
    const hm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
    return sameDay ? hm : `${d.getMonth() + 1}/${d.getDate()} ${hm}`;
  };
  const labelOf = new Map((merged ?? []).map((s) => [s.hostId, s.label]));
  const unavailableOf = new Map((merged ?? []).filter(s => s.state === 'offline' || s.state === 'failed')
    .map(s => [s.hostId, s.state === 'offline' ? t('sidebar.merged.offline', s.label, clock(s.at)) : t('sidebar.merged.failed', s.label, clock(s.at))]));
  const agentsOf = new Map((merged ?? []).map((s) => [s.hostId, s.agents ? new Map(s.agents.map((a) => [a.id, a])) : null]));
  const groups = mergedModel ? (
    <nav className="thread-groups activity merged" aria-label={t('sidebar.merged.label')}>
      {mergedModel.notes.filter(n => n.state === 'loading').map((n) => (
        <p key={n.hostId ?? ''} className={`merged-note ${n.state}`} role={n.state === 'loading' ? 'status' : undefined}>
          {t('sidebar.merged.loading', n.label)}
        </p>
      ))}
      {focusEmpty && focusEmptyState}
      {!focusEmpty && mergedModel.count === 0 && !mergedModel.notes.some((n) => n.state === 'loading') && (unavailableOf.size ? [...unavailableOf].map(([id, message]) => <p key={id ?? ''} className="group-empty">{message}</p>) : empty)}
      {mergedModel.groups.map((g) => (
        <section key={g.key} className="thread-group" aria-label={g.label}>
          <div className="group-label">{g.label}</div>
          {g.rowItems.map((item) => {
            const elsewhereFor = (on: string | null): Elsewhere => ({
              hostId: on,
              // The hub's own machine is the usual one; only threads elsewhere are named.
              label: on === null ? undefined : labelOf.get(on),
              offline: unavailableOf.get(on),
              open: on === hostId ? undefined : (threadId) => onOpenElsewhere?.(on, threadId),
              agents: on === hostId ? undefined : agentsOf.get(on) ?? null,
            });
            if (item.kind === 'thread') {
              const on = item.hostId;
              return (
                <Fragment key={`${on ?? ''}:${item.thread.id}`}>
                  {entry(item.thread, elsewhereFor(on))}
                </Fragment>
              );
            }
            const distinctHosts = [...new Set([...item.group.hosts.values()])];
            const singleHost = distinctHosts.length === 1 ? distinctHosts[0] : undefined;
            const parentOn = singleHost !== undefined ? elsewhereFor(singleHost) : undefined;
            const onForThread = (thread: Thread) => elsewhereFor(item.group.hosts.get(thread.id) ?? null);
            return (
              <Fragment key={`research:${item.group.identity}`}>
                {researchGroupRow(item.group, 'merged:all', parentOn, onForThread)}
              </Fragment>
            );
          })}
        </section>
      ))}
    </nav>
  ) : focusEmpty ? (
    <nav className="thread-groups" aria-label={t('sidebar.threads')}>
      {focusEmptyState}
    </nav>
  ) : activity ? (
    <nav className="thread-groups activity" aria-label={t('sidebar.threadsByActivity')}>
      {activity.count === 0 && empty}
      {activity.groups.map((g) => (
        <section key={g.key} className="thread-group" aria-label={g.label}>
          <div className="group-label">{g.label}</div>
          {sidebarRows(g.rows, 'activity')}
        </section>
      ))}
    </nav>
  ) : (
    <nav className="thread-groups" aria-label={t('sidebar.threads')}>
      {model.count === 0 && empty}

      {model.pinned.length > 0 &&
        group(
          'pinned',
          <>
            <IconPin size={13} />
            <span className="group-name">{t('sidebar.pinned')}</span>
          </>,
          model.pinned,
        )}

      {(model.sections.length > 0 || (showEmptySections && !search.trim())) && (
        <div className="group-label-row">
          <span className="group-label">{t('sidebar.sections')}</span>
          <button className="group-add" aria-label={t('sidebar.newSection')} title={t('sidebar.newSection')} onClick={onNewSection}>
            <IconPlus size={14} />
          </button>
        </div>
      )}
      {model.sections.map(({ section, threads: list, rows }) =>
        group(
          `section:${section.id}`,
          <span className="group-name">{section.name}</span>,
          list,
          <span className="group-head-actions">
            <GroupAdd label={t('sidebar.newInSection', section.name)} onClick={() => onNewIn({ sectionId: section.id })} />
            <button
              className="row-more"
              aria-label={t('sidebar.sectionMore', section.name)}
              onClick={(e) => onSectionMenu(section, ...below(e))}
            >
              <IconMore size={16} />
            </button>
          </span>,
          compact ? t('sidebar.sectionHintPhone') : t('sidebar.sectionHint'),
          rows,
        ),
      )}
      {showEmptySections && model.sections.length === 0 && !search.trim() && <p className="group-empty">{t('sidebar.noSections')}</p>}

      {model.projects.length > 0 && <div className="group-label">{t('sidebar.projects')}</div>}
      {model.projects.map((p) =>
        group(
          `project:${p.key}`,
          <>
            <IconFolder size={13} />
            <span className="group-name" title={p.cwd}>
              {p.key === personalDirectory ? t('personal.private') : p.name}
            </span>
          </>,
          p.threads,
          <GroupAdd label={t('sidebar.newInProject', p.name)} onClick={() => onNewIn({ cwd: p.cwd })} />,
          undefined,
          p.rows,
        ),
      )}
      {model.scratch.length > 0 &&
        group(
          'scratch',
          <span className="group-name">{t('projects.none')}</span>,
          model.scratch,
          <GroupAdd label={t('sidebar.newScratch')} onClick={() => onNewIn({ scratch: true })} />,
          undefined,
          model.scratchRows,
        )}
    </nav>
  );

  // Finished threads: shown inline during search so matches are never hidden, and otherwise opened
  // from the floating glass pill anchored on the same baseline as the settings button.
  const doneCount = mergedModel ? mergedModel.done.length : activity ? activity.done.length : model.done.length;
  const threadHasSelected = (thread: Thread, onHost?: string | null) => {
    if (thread.id === selectedId) return true;
    const tList = onHost !== undefined ? (mergedMembersByHost?.get(onHost)?.get(thread.id) ?? []) : (teamOf(thread) ?? []);
    const fList = onHost !== undefined ? (mergedForksByHost?.get(onHost)?.get(thread.id) ?? []) : forksOf([thread], tList);
    return tList.some((m) => m.id === selectedId) || fList.some((f) => f.thread.id === selectedId);
  };
  const doneSelected = Boolean(selectedId) && (mergedModel
    ? mergedModel.done.some(({ thread, hostId: on }) => threadHasSelected(thread, on))
    : (activity ? activity.done : model.done).some((thread) => threadHasSelected(thread)));
  const doneListNav = mergedModel ? (
    <nav className="thread-groups activity merged" aria-label={t('sidebar.done')}>
      {mergedModel.done.map(({ thread, hostId: on }) => (
        <Fragment key={`${on ?? ''}:${thread.id}`}>
          {entry(thread, {
            hostId: on,
            label: on === null ? undefined : labelOf.get(on),
            offline: unavailableOf.get(on),
            open: on === hostId ? undefined : (threadId) => onOpenElsewhere?.(on, threadId),
            agents: on === hostId ? undefined : agentsOf.get(on) ?? null,
          }, true)}
        </Fragment>
      ))}
    </nav>
  ) : activity ? (
    <nav className="thread-groups activity" aria-label={t('sidebar.done')}>{groupedRows(activity.done, true)}</nav>
  ) : (
    <nav className="thread-groups" aria-label={t('sidebar.done')}>{groupedRows(model.done, true)}</nav>
  );
  const doneSearchFold = search.trim() && doneCount > 0 ? (
    <section className="thread-group done-fold">
      <div className="group-label">{t('sidebar.done')} · {doneCount}</div>
      {doneListNav}
    </section>
  ) : null;
  const hasDoneFold = !down && doneCount > 0;

  // The pages after "Plans" and the pinned views: behind a "more" button, except the one on screen or one with a state to keep an eye on.
  const pages: NavPage[] = [
    ...(onOpenMachines ? [{ key: 'machines', label: t('hosts.machines'), icon: IconServer, active: machinesActive, onOpen: onOpenMachines }] : []),
    ...(onOpenSchedules ? [{ key: 'schedules', label: t('sidebar.schedules'), icon: IconClock, active: schedulesActive, onOpen: onOpenSchedules }] : []),
    ...(onOpenDesktop ? [{ key: 'desktop', label: t('desktop.title'), icon: IconDesktop, active: false, live: desktopRunning, liveLabel: t('desktop.running'), onOpen: onOpenDesktop }] : []),
  ];
  const { shown: pagesShown, hidden: pagesHidden } = navOverflow(pages);

  const searchInput = (
    <input
      type="search"
      className="sidebar-search"
      placeholder={onSearch ? t('sidebar.searchAll') : t('sidebar.search')}
      value={search}
      onChange={(e) => setSearch(e.target.value)}
      aria-label={t('sidebar.search')}
      autoFocus
      onKeyDown={(e) => {
        if (e.key === 'Escape') closeSearch();
      }}
    />
  );

  const hideButton = onHide && (
    <button className={`${inTitlebar ? 'icon-btn' : 'round-btn'} sidebar-hide`} aria-label={t('sidebar.hide')} title={t('sidebar.hideKey', SIDEBAR_SHORTCUT)} onClick={onHide}>
      <IconSidebar size={16} />
    </button>
  );

  return (
    <div className={`sidebar-inner${compact ? ' compact' : ''}`}>
      {/* In the window's title bar, as in Codex: beside the system's buttons only the list's own
          toggle; the rest of the strip drags the window, and the name and its buttons sit below. */}
      {inTitlebar && <div className="sidebar-titlebar">{hideButton}</div>}
      <div className="sidebar-top">
        {searching ? (
          <label className="sidebar-search-box">
            <IconSearch size={compact ? 18 : 15} />
            {searchInput}
            <button type="button" className="search-close" aria-label={t('sidebar.closeSearch')} onClick={closeSearch}>
              <IconClose size={compact ? 16 : 14} />
            </button>
          </label>
        ) : (
          <>
            <span className="brand"><img className="brand-icon" src={brandIcon} alt="" width="32" height="32" /><span>{t('app.name')}</span></span>
            <span className="sidebar-top-actions">
              {!inTitlebar && hideButton}
              <button
                type="button"
                className={`round-btn activity-btn sidebar-focus-btn${focusOnly ? ' on' : ''}`}
                aria-label={t('sidebar.focus')}
                aria-pressed={focusOnly}
                title={focusOnly ? t('sidebar.focusOff') : t('sidebar.focusOn')}
                onClick={() => setFocusOnly(!focusOnly)}
              >
                <IconTarget size={compact ? 19 : 15} />
              </button>
              <button
                className={`round-btn activity-btn${byActivity ? ' on' : ''}`}
                aria-label={t('sidebar.byActivity')}
                aria-pressed={byActivity}
                title={byActivity ? t('sidebar.byProject') : wanted > 0 ? t('sidebar.byActivityCount', wanted) : t('sidebar.byActivity')}
                onClick={toggleActivity}
              >
                <IconBell size={compact ? 19 : 15} />
              </button>
              <button className="round-btn" aria-label={t('sidebar.search')} title={t('sidebar.search')} onClick={() => setSearching(true)}>
                <IconSearch size={compact ? 19 : 15} />
              </button>
              {!compact && (
                <button className="round-btn new-thread" aria-label={t('sidebar.newThread')} title={t('sidebar.newThread')} onClick={onNew}>
                  <IconEdit size={15} />
                </button>
              )}
            </span>
          </>
        )}
      </div>

      {notice}
      <div ref={scrollRef} className="sidebar-scroll">
        {onHost && !search.trim() && <HostSwitcher hosts={hosts} current={hostId} onPick={onHost} all={Boolean(mergedModel)} onAll={onAll} />}
        {down && <p className="group-empty top">{t('sidebar.hostDown')}</p>}
        {!down && !search.trim() && (
          <div className="side-nav">
            {(() => {
              const navIcon = compact ? 18 : 15;
              const items = [
                ...(onOpenDesk
                  ? [
                      <button key="desk" className={`side-link${deskActive ? ' active' : ''}`} aria-current={deskActive ? 'page' : undefined} onClick={onOpenDesk}>
                        {petBust ? <PetBustImage bust={petBust} height={compact ? 22 : 18} slot={compact ? 18 : 16} /> : <IconSparkle size={navIcon} />}
                        <span>{t('pet.name')}</span>
                      </button>,
                    ]
                  : []),
                ...(onOpenTodos
                  ? [
                      <button key="todos" className={`side-link${todosActive ? ' active' : ''}`} aria-current={todosActive ? 'page' : undefined} onClick={onOpenTodos}>
                        <IconList size={navIcon} />
                        <span>{t('todos.title')}</span>
                      </button>,
                    ]
                  : []),
                ...extensionNav.map((entry) => (
                  <button key={entry.key} className={`side-link${entry.active ? ' active' : ''}`} aria-current={entry.active ? 'page' : undefined} onClick={entry.onOpen}>
                    <HostIcon name={entry.icon} size={navIcon} />
                    <span>{entry.label}</span>
                  </button>
                )),
                ...pagesShown.map((page) => (
                  <button key={page.key} className={`side-link${page.active ? ' active' : ''}`} aria-current={page.active ? 'page' : undefined} title={page.live ? page.liveLabel : undefined} onClick={page.onOpen}>
                    <page.icon size={navIcon} />
                    <span>{page.label}</span>
                    {page.live && <span className="side-desktop-live" role="img" aria-label={page.liveLabel} />}
                  </button>
                )),
              ];
              const more = pagesHidden.length > 0 ? (
                <button
                  key="more"
                  className="side-link side-more"
                  aria-label={t('sidebar.morePages')}
                  title={t('sidebar.morePages')}
                  aria-haspopup="menu"
                  aria-expanded={pagesMenu !== null}
                  onClick={(e) => setPagesMenu(below(e))}
                >
                  <IconMore size={navIcon} />
                </button>
              ) : null;
              if (!more || items.length === 0) return [...items, more];
              return [
                ...items.slice(0, -1),
                <div key="last" className="side-nav-row">{items[items.length - 1]}{more}</div>,
              ];
            })()}
            {pagesMenu && (
              <Menu
                label={t('sidebar.morePages')}
                x={pagesMenu[0]}
                y={pagesMenu[1]}
                items={pagesHidden.map((page) => ({ id: page.key, label: page.label, icon: page.icon, onSelect: page.onOpen }))}
                onClose={() => setPagesMenu(null)}
              />
            )}
          </div>
        )}
        {!down && !search.trim() && !mergedModel && (workspaces.length > 0 || loading) && (
          <div className="sidebar-ws">
            <div className="sidebar-ws-pills" ref={wsStripRef} role="group" aria-label={t('sidebar.workspaces')}>
              <div className="sidebar-ws-track">
                <button
                  type="button"
                  className={`sidebar-ws-pill is-all${activeWorkspace === null ? ' active' : ''}`}
                  aria-pressed={activeWorkspace === null}
                  onClick={() => setWorkspace(null)}
                >
                  {t('sidebar.allWorkspaces')}
                </button>
                {wsStrip.visible.map((ws) => (
                  <button
                    key={ws.key}
                    type="button"
                    className={`sidebar-ws-pill${activeWorkspace === ws.key ? ' active' : ''}`}
                    aria-pressed={activeWorkspace === ws.key}
                    title={ws.name}
                    onClick={() => setWorkspace((prev) => (prev === ws.key ? null : ws.key))}
                  >
                    {ws.attention && <span className="sidebar-ws-dot" aria-hidden="true" />}
                    <span className="sidebar-ws-label">{ws.name}</span>
                  </button>
                ))}
              </div>
              {wsStrip.overflow.length > 0 && (
                <Popover
                  label={t('sidebar.workspaces')}
                  placement="below"
                  align="end"
                  triggerClassName="sidebar-ws-pill sidebar-ws-more"
                  triggerLabel={t('sidebar.moreWorkspaces', wsStrip.overflow.length)}
                  triggerTitle={t('sidebar.moreWorkspaces', wsStrip.overflow.length)}
                  panelClassName="sidebar-ws-pop"
                  onOpen={() => setWsQuery('')}
                  trigger={(
                    <>
                      {wsStrip.overflowAttention && <span className="sidebar-ws-dot" aria-hidden="true" />}
                      <span>+{wsStrip.overflow.length}</span>
                      <IconChevron size={12} open />
                    </>
                  )}
                >
                  {(close) => {
                    const q = wsQuery.trim().toLowerCase();
                    const list = q
                      ? workspaces.filter((ws) => ws.name.toLowerCase().includes(q) || ws.key.toLowerCase().includes(q))
                      : wsStrip.overflow;
                    return (
                      <>
                        {workspaces.length >= 7 && (
                          <div className="pop-search">
                            <input
                              type="search"
                              className="sidebar-ws-search"
                              value={wsQuery}
                              onChange={(e) => setWsQuery(e.target.value)}
                              placeholder={t('sidebar.filterWorkspaces')}
                              aria-label={t('sidebar.filterWorkspaces')}
                            />
                          </div>
                        )}
                        <div className="pop-scroll">
                          {list.length === 0 ? (
                            <div className="sidebar-ws-empty">{t('sidebar.noWorkspacesMatch')}</div>
                          ) : list.map((ws) => {
                            const selected = activeWorkspace === ws.key;
                            return (
                              <button
                                key={ws.key}
                                type="button"
                                role="menuitemradio"
                                aria-checked={selected}
                                className={`pop-item compact sidebar-ws-pop-row${selected ? ' active' : ''}`}
                                title={ws.name}
                                onClick={() => {
                                  setWorkspace((prev) => (prev === ws.key ? null : ws.key));
                                  close();
                                }}
                              >
                                {ws.attention && <span className="sidebar-ws-dot" aria-hidden="true" />}
                                <span className="sidebar-ws-pop-name">{ws.name}</span>
                                <span className="sidebar-ws-pop-trail">
                                  <span className="sidebar-ws-pop-count">{ws.count}</span>
                                  {selected && <IconCheck size={14} />}
                                </span>
                              </button>
                            );
                          })}
                        </div>
                      </>
                    );
                  }}
                </Popover>
              )}
            </div>
            {/* Visually hidden exact-font metric strip used by ResizeObserver to pack whole chips without clipping. */}
            <div className="sidebar-ws-measure" ref={wsMeasureRef} aria-hidden="true">
              <span className="sidebar-ws-pill is-all" data-ws-measure="all">{t('sidebar.allWorkspaces')}</span>
              <span className="sidebar-ws-pill sidebar-ws-more" data-ws-measure="more">
                {workspaces.some((w) => w.attention) && <span className="sidebar-ws-dot" />}
                <span>+{workspaces.length}</span>
                <IconChevron size={12} open />
              </span>
              {workspaces.map((ws) => (
                <span key={ws.key} className="sidebar-ws-pill" data-ws-key={ws.key}>
                  {ws.attention && <span className="sidebar-ws-dot" />}
                  <span className="sidebar-ws-label">{ws.name}</span>
                </span>
              ))}
            </div>
          </div>
        )}
        {!down && groups}
        {!down && doneSearchFold}
        {/* Local conversations are a search result, like full-text hits, not part of the default list. */}
        {!down && !mergedModel && showExternalSearch && (
          <section className="search-hits external-search" aria-label={t('sidebar.externalSearchHeading')}>
            <div className="search-hits-head">{t('sidebar.externalSearchHeading')}</div>
            {externalStatus === 'loading' && externalSessions.length === 0 && (
              <p className="group-empty" role="status">{t('sidebar.searching')}</p>
            )}
            {externalStatus === 'failed' && (
              <p className="group-empty external-error" role="alert">
                {t('sidebar.externalSearchFailed')}{' '}
                <button type="button" className="text-btn" onClick={() => setExternalAttempt((n) => n + 1)}>
                  {t('common.retry')}
                </button>
              </p>
            )}
            {externalSessions.map((session) => externalRow(externalThreadRow(session)))}
            {externalImportError && (
              <p className="group-empty external-error" role="alert">
                {t('sidebar.externalFailed', externalImportError.title || externalImportError.cwd)}{' '}
                <button type="button" className="text-btn" onClick={() => void importExternalSession(externalImportError)}>
                  {t('common.retry')}
                </button>
              </p>
            )}
            {externalMore === 'failed' && (
              <p className="group-empty external-error" role="alert">
                {t('sidebar.externalSearchFailed')}{' '}
                <button type="button" className="text-btn" onClick={loadMoreExternal}>
                  {t('common.retry')}
                </button>
              </p>
            )}
            {externalForQuery?.cursor && (
              <button
                type="button"
                className="sidebar-more-sessions"
                onClick={loadMoreExternal}
                disabled={externalMore === 'loading'}
              >
                {externalMore === 'loading' ? t('sidebar.searching') : t('sidebar.moreExternal')}
              </button>
            )}
          </section>
        )}
        {!down && onSearch && query.length >= SEARCH_MIN && (
          <section className="search-hits" aria-label={t('sidebar.inConversations')}>
            <div className="search-hits-head">{t('sidebar.inConversations')}</div>
            {found?.for !== query ? (
              <p className="group-empty">{t('sidebar.searching')}</p>
            ) : found.hits.length === 0 ? (
              <p className="group-empty">{t('sidebar.notFound')}</p>
            ) : (
              found.hits.map((hit) => (
                <button type="button" className={`search-hit${hit.threadId === selectedId ? ' active' : ''}`} key={`${hit.threadId}:${hit.turnId}:${hit.role}`} onClick={() => onOpenHit?.(hit)}>
                  <span className="search-hit-top">
                    <span className="thread-title">{hit.title}</span>
                    {hit.archived && <span className="search-hit-tag">{t('activity.archived')}</span>}
                    <time dateTime={hit.ts}>{clockLabel(hit.ts)}</time>
                  </span>
                  <span className="search-hit-text">
                    <span className="search-hit-who">{hit.role === 'user' ? t('sidebar.me') : t('sidebar.reply')}</span>
                    {markTerms(hit.snippet, query).map((part, i) => (part.hit ? <mark key={i}>{part.text}</mark> : part.text))}
                  </span>
                </button>
              ))
            )}
          </section>
        )}
      </div>

      {hasDoneFold && !search.trim() && doneOpen && (
        <div ref={donePopoverRef} className="done-fold-popover" role="region" aria-label={t('sidebar.done')}>
          <div className="done-fold-popover-head">
            <IconCheck size={13} />
            <span>{t('sidebar.done')}</span>
            <span className="done-fold-count">{doneCount}</span>
            <button type="button" className="icon-btn done-fold-close" aria-label={t('common.close')} onClick={() => setDoneOpen(false)}>
              <IconClose size={14} />
            </button>
          </div>
          <div ref={doneRowsRef} className="done-fold-rows" onClick={(e) => { if ((e.target as Element).closest('.thread-item')) setDoneOpen(false); }}>
            {doneListNav}
          </div>
        </div>
      )}
      <div className="sidebar-float">
        {compact && !down && (
          <button className="new-thread" onClick={onNew}>
            <IconEdit size={19} /> {t('sidebar.newThread')}
          </button>
        )}
        {hasDoneFold && !search.trim() && (
          <button
            ref={donePillRef}
            type="button"
            className={`done-fold-pill${doneSelected ? ' has-active' : ''}`}
            aria-expanded={doneOpen}
            onClick={() => setDoneOpen((open) => !open)}
          >
            <IconCheck size={14} />
            <span>{t('sidebar.done')}</span>
            <span className="done-fold-count">{doneCount}</span>
            <span className="done-fold-chevron"><IconChevron size={13} /></span>
          </button>
        )}
        {/* The look, the archive, importing and signing out are not everyday things: they live behind this. */}
        <button
          className="round-btn"
          aria-label={t('sidebar.settings')}
          title={t('sidebar.settings')}
          onClick={(e) => {
            const rect = e.currentTarget.getBoundingClientRect();
            onOpenSettings(rect.right, rect.top - 8);
          }}
        >
          <IconSettings size={compact ? 20 : 17} />
        </button>
      </div>
    </div>
  );
}
