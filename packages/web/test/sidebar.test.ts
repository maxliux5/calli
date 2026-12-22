import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { ExternalSession, Section, Thread } from '../src/api.js';
import { boardStage, arrangeResearchRows, buildActivity, buildMerged, buildSidebar, clampSidebarWidth, externalThreadRow, focusChildThreads, focusRootIds, focusThreadTree, focusVisibleThreads, forkGroupsByRoot, locateThreadInSidebar, markTerms, ownRows, navOverflow, partitionWorkspaceStrip, defaultSidebarWidth, researchRowTitle, researchTriggerGroupOf, RESEARCH_FALLBACK_KEY, resolveWorkspaceRows, savedSidebarWidth, searchTerms, sidebarAttentionCount, SIDEBAR_MAX_WIDTH, SIDEBAR_MIN_WIDTH, sliceParallelBranches, sliceResearchGroup, snoozeTimeLabel, taggedAgents, teamMembersByRoot, threadAttention, threadNeedsFocus, withExternalSessions, type HostSource, type WorkspaceFilterItem } from '../src/sidebar.js';
import { threadMark } from '../src/notices.js';

let clock = 0;
function thread(id: string, over: Partial<Thread> = {}): Thread {
  clock += 1;
  return {
    id,
    agent: 'claude',
    cwd: '/work/code',
    title: id,
    agentSessionId: null,
    preview: null,
    status: 'idle',
    pinned: false,
    permissionMode: 'auto_edit',
    model: null,
    effort: null,
    archivedAt: null,
    sectionId: null,
    forkedFrom: null,
    unread: false,
    terminalActivity: false,
    waiting: false,
    queued: [],
    resumeCommand: null,
    createdAt: '2026-01-01T00:00:00Z',
    // Later calls are older, like the server's newest-first order.
    updatedAt: new Date(Date.UTC(2026, 0, 1) - clock * 1000).toISOString(),
    ...over,
    // Unless a test says otherwise, the directory is not reached through a symlink.
    cwdReal: over.cwdReal ?? over.cwd ?? '/work/code',
  };
}
const sections: Section[] = [
  { id: 's2', name: '调研', position: 2 },
  { id: 's1', name: '支付重构', position: 1 },
];
const ids = (list: Thread[]) => list.map((t) => t.id);

test('the desktop sidebar width is rounded, bounded and restored safely', () => {
  assert.equal(clampSidebarWidth(180), SIDEBAR_MIN_WIDTH);
  assert.equal(clampSidebarWidth(360.6), 361);
  assert.equal(clampSidebarWidth(900), SIDEBAR_MAX_WIDTH);
  assert.equal(savedSidebarWidth(null), null, 'nothing dragged: the width follows the window');
  assert.equal(savedSidebarWidth('not-a-width'), null);
  assert.equal(savedSidebarWidth('420'), 420);
  assert.equal(savedSidebarWidth('999'), SIDEBAR_MAX_WIDTH);
});

test('until it is dragged, the sidebar takes a quarter of the window, between 288 and 360', () => {
  assert.equal(defaultSidebarWidth(1024), 288);
  assert.equal(defaultSidebarWidth(1280), 320);
  assert.equal(defaultSidebarWidth(1440), 360);
  assert.equal(defaultSidebarWidth(2560), 360);
});

test('each thread appears once: pinned first, then its section, then its project', () => {
  const model = buildSidebar(
    [thread('a', { pinned: true, sectionId: 's1' }), thread('b', { sectionId: 's1' }), thread('c'), thread('d', { cwd: '/work/other' })],
    sections,
    '',
  );
  assert.deepEqual(ids(model.pinned), ['a']);
  assert.deepEqual(model.sections.map((s) => [s.section.name, ids(s.threads)]), [['支付重构', ['b']], ['调研', []]]);
  assert.deepEqual(model.projects.map((p) => [p.name, ids(p.threads)]), [['code', ['c']], ['other', ['d']]]);
  assert.equal(model.count, 4);
});

test('sections follow their position; empty ones stay visible so threads can be filed into them', () => {
  const model = buildSidebar([], sections, '');
  assert.deepEqual(model.sections.map((s) => s.section.id), ['s1', 's2']);
});

test('a thread whose section no longer exists goes back under its project', () => {
  const model = buildSidebar([thread('x', { sectionId: 'deleted' })], sections, '');
  assert.deepEqual(model.projects.map((p) => ids(p.threads)), [['x']]);
});

test('done threads gather at the bottom, finished first, ahead of any pin or section', () => {
  const model = buildSidebar([
    thread('fresh', { pinned: true }),
    thread('newer-done', { doneAt: '2026-01-03T10:00:00Z', pinned: true, sectionId: 's1' }),
    thread('older-done', { doneAt: '2026-01-01T10:00:00Z', cwd: '/work/other' }),
  ], sections, '');
  // Done outranks a pin and a section: finishing is where it went, un-done it returns to them.
  assert.deepEqual(ids(model.done), ['newer-done', 'older-done']);
  assert.deepEqual(ids(model.pinned), ['fresh']);
  assert.deepEqual(model.sections.map((s) => ids(s.threads)), [[], []]);
  assert.deepEqual(model.projects.map((p) => ids(p.threads)), []);
  assert.equal(model.count, 3);
  // Search still reaches a done thread, through the same group.
  const found = buildSidebar([thread('newer-done', { doneAt: '2026-01-03T10:00:00Z' }), thread('fresh')], sections, 'newer');
  assert.deepEqual(ids(found.done), ['newer-done']);
  assert.deepEqual(ids(found.pinned), []);
});

test('projects are ordered by their most recent thread', () => {
  const newest = thread('n', { cwd: '/work/b' });
  const older = thread('o', { cwd: '/work/a' });
  assert.deepEqual(buildSidebar([newest, older], [], '').projects.map((p) => p.name), ['b', 'a']);
  assert.deepEqual(buildSidebar([older, newest], [], '').projects.map((p) => p.name), ['b', 'a']);
});

test('search matches title or directory, ignores case, and hides sections with no match', () => {
  const list = [thread('Fix Login', { sectionId: 's1' }), thread('other'), thread('z', { cwd: '/work/LOGIN-service' })];
  const model = buildSidebar(list, sections, ' login ');
  assert.deepEqual(model.sections.map((s) => s.section.name), ['支付重构']);
  assert.deepEqual(model.projects.map((p) => p.name), ['LOGIN-service']);
  assert.equal(model.count, 2);
  assert.equal(buildSidebar(list, sections, 'nothing').count, 0);
});

test('one folder reached by two spellings is one project', () => {
  // The newer thread came from the agent, which reports the directory with symlinks resolved.
  const imported = thread('imported', { cwd: '/data/home/me/code', cwdReal: '/data/home/me/code' });
  const older = thread('older', { cwd: '/home/me/code', cwdReal: '/data/home/me/code' });
  const elsewhere = thread('elsewhere', { cwd: '/home/me/code-old', cwdReal: '/data/home/me/code-old' });
  const model = buildSidebar([imported, older, elsewhere], [], '');
  assert.deepEqual(model.projects.map((p) => [p.name, ids(p.threads)]), [['code', ['imported', 'older']], ['code-old', ['elsewhere']]]);
  assert.equal(model.projects[0].key, '/data/home/me/code');
  assert.equal(model.projects[0].cwd, '/data/home/me/code', 'the group shows the spelling of its most recent thread');
});

test('a mark several agents share gets the name only on the agents after its first one', () => {
  // Two accounts of one CLI, another agent, and one from a daemon that sends no marks.
  const agents = [{ id: 'claude', icon: 'M0 0h1' }, { id: 'claude-2', icon: 'M0 0h1' }, { id: 'pi', icon: 'M2 2h1' }, {}, {}];
  assert.deepEqual([...taggedAgents(agents)], ['claude-2']);
  assert.equal(taggedAgents([{ id: 'claude', icon: 'M0 0h1' }, { id: 'pi', icon: 'M2 2h1' }]).size, 0);
});

test('by activity: what wants attention or is at work comes first, the rest by the day it last moved', () => {
  // Local times, so the days fall the same in any time zone.
  const now = new Date(2026, 9, 12, 15, 0);
  const at = (daysAgo: number, hour = 12) => new Date(2026, 9, 12 - daysAgo, hour).toISOString();
  const list = [
    thread('pinned-old', { pinned: true, sectionId: 's1', updatedAt: at(40) }),
    thread('running', { status: 'running', updatedAt: at(0, 14) }),
    thread('today-late', { updatedAt: at(0, 13) }),
    thread('unread-old', { unread: true, updatedAt: at(3) }),
    thread('today-early', { updatedAt: at(0, 1) }),
    thread('yesterday', { updatedAt: at(1, 23) }),
    thread('waiting', { status: 'running', waiting: true, updatedAt: at(0, 9) }),
    thread('week', { updatedAt: at(7) }),
    thread('unread-new', { unread: true, status: 'error', updatedAt: at(0, 10) }),
    thread('month', { updatedAt: at(8) }),
    thread('failed-and-seen', { status: 'error', updatedAt: at(2) }),
  ];
  const model = buildActivity(list, '', now, null);
  assert.deepEqual(model.groups.map((g) => [g.label, ids(g.threads)]), [
    ['优先级', ['waiting', 'unread-new', 'unread-old', 'running']],
    ['今天', ['today-late', 'today-early']],
    ['昨天', ['yesterday']],
    ['过去 7 天', ['failed-and-seen', 'week']],
    ['过去 30 天', ['month']],
    ['更早', ['pinned-old']],
  ]);
  assert.equal(model.count, list.length);

  // The thread on screen is being read: its unread mark does not hold it at the top.
  const reading = buildActivity(list, '', now, 'unread-old');
  assert.deepEqual(ids(reading.groups[0].threads), ['waiting', 'unread-new', 'running']);
  assert.deepEqual(ids(reading.groups.find((g) => g.key === 'week')!.threads), ['failed-and-seen', 'unread-old', 'week']);

  const found = buildActivity(list, 'UNREAD', now, null);
  assert.deepEqual(found.groups.map((g) => [g.label, ids(g.threads)]), [['优先级', ['unread-new', 'unread-old']]]);
  assert.equal(found.count, 2);
  assert.deepEqual(buildActivity([], '', now, null), { groups: [], done: [], count: 0 });
});

test('by activity: finished threads leave the day order for the bottom fold, newest finish first', () => {
  const now = new Date(2026, 9, 12, 15, 0);
  const at = (daysAgo: number, hour = 12) => new Date(2026, 9, 12 - daysAgo, hour).toISOString();
  const list = [
    thread('busy', { updatedAt: at(0, 10) }),
    thread('newer-done', { doneAt: at(0, 9), updatedAt: at(0, 9), status: 'error' }),
    thread('older-done', { doneAt: at(3), updatedAt: at(3) }),
  ];
  const model = buildActivity(list, '', now, null);
  // Finished leaves the activity order entirely — even a failure mark on it stops counting there.
  assert.deepEqual(model.groups.map((g) => [g.label, ids(g.threads)]), [['今天', ['busy']]]);
  assert.deepEqual(ids(model.done), ['newer-done', 'older-done']);
  assert.equal(model.count, 3);
  // Search still reaches a done thread, through the same fold.
  const hit = buildActivity(list, 'NEWER', now, null);
  assert.deepEqual(ids(hit.done), ['newer-done']);
  assert.deepEqual(hit.groups.map((g) => ids(g.threads)), []);
});

test('pages beyond the first two sit behind the "more" button unless on screen or still live', () => {
  const pages = [
    { key: 'schedules', active: false },
    { key: 'desktop', active: false, live: false },
    { key: 'board', active: false },
  ];
  assert.deepEqual(navOverflow(pages), { shown: [], hidden: pages });
  // The page on screen and a desktop still connected stay rows of their own, in their order.
  assert.deepEqual(navOverflow([
    { key: 'schedules', active: true },
    { key: 'desktop', active: false, live: true },
    { key: 'board', active: false },
  ]), {
    shown: [{ key: 'schedules', active: true }, { key: 'desktop', active: false, live: true }],
    hidden: [{ key: 'board', active: false }],
  });
  assert.deepEqual(navOverflow([]), { shown: [], hidden: [] });
});

test('threads in no project sit together after the projects, unless pinned or filed in a section', () => {
  const model = buildSidebar(
    [
      thread('s1', { scratch: true, cwd: '/data/scratch/2026-10-12-aaaa' }),
      thread('p', { cwd: '/work/code' }),
      thread('s2', { scratch: true, cwd: '/data/scratch/2026-10-12-bbbb' }),
      thread('s3', { scratch: true, pinned: true, cwd: '/data/scratch/2026-10-12-cccc' }),
      thread('s4', { scratch: true, sectionId: 's1', cwd: '/data/scratch/2026-10-12-dddd' }),
    ],
    sections,
    '',
  );
  assert.deepEqual(ids(model.scratch), ['s1', 's2']);
  assert.deepEqual(model.projects.map((p) => p.name), ['code'], 'each scratch folder is not a project of its own');
  assert.deepEqual(ids(model.pinned), ['s3']);
  assert.deepEqual(ids(model.sections[0].threads), ['s4']);
});

test('the searched words are marked in a found passage, whatever their case and however they overlap', () => {
  assert.deepEqual(searchTerms('  Quota  额度 quota '), ['quota', '额度']);
  assert.deepEqual(markTerms('The Quota Board 的额度', 'quota 额度'), [
    { text: 'The ', hit: false }, { text: 'Quota', hit: true }, { text: ' Board 的', hit: false }, { text: '额度', hit: true },
  ]);
  // The longer word wins where two start at the same place.
  assert.deepEqual(markTerms('额度看板', '额度 额度看板'), [{ text: '额度看板', hit: true }]);
  assert.deepEqual(markTerms('没有命中', '别的'), [{ text: '没有命中', hit: false }]);
  assert.deepEqual(markTerms('原样', '  '), [{ text: '原样', hit: false }]);
});

test('threadAttention: waits first, in the kind asked, then results nobody has looked at', () => {
  assert.deepEqual(threadAttention(thread('a', { waiting: true, waitingReason: 'approval', unread: true, status: 'running' }), null), { kind: 'approval' });
  assert.deepEqual(threadAttention(thread('a', { waiting: true, waitingReason: 'question' }), null), { kind: 'question' });
  assert.deepEqual(threadAttention(thread('a', { waiting: true, waitingReason: 'plan' }), null), { kind: 'plan' });
  // Older daemons only say that something is awaited.
  assert.deepEqual(threadAttention(thread('a', { waiting: true }), null), { kind: 'approval' });
  // A wait stays a wait on screen: it is the thread asking, not news.
  assert.deepEqual(threadAttention(thread('a', { waiting: true, waitingReason: 'question' }), 'a'), { kind: 'question' });
  assert.deepEqual(threadAttention(thread('a', { unread: true, status: 'error' }), null), { kind: 'error' });
  assert.deepEqual(threadAttention(thread('a', { unread: true }), null), { kind: 'unread' });
  assert.equal(threadAttention(thread('a', { unread: true, status: 'error' }), 'a'), null, 'the thread on screen is being read');
  assert.equal(threadAttention(thread('a', { status: 'error' }), null), null, 'a failure already looked at wants nothing');
  assert.equal(threadAttention(thread('a', { status: 'running' }), null), null);
});

test('snooze: a quiet thread joins no attention surface until its time passes, then it is back', () => {
  const until = new Date(Date.now() + 3600_000).toISOString();
  // Held back even while waiting or unread — that is the whole point of the quiet.
  assert.equal(threadAttention(thread('a', { waiting: true, waitingReason: 'approval', snoozedUntil: until }), null), null);
  assert.equal(threadAttention(thread('a', { unread: true, snoozedUntil: until }), null), null);
  assert.equal(boardStage(thread('a', { waiting: true, waitingReason: 'approval', snoozedUntil: until })), 'review', 'the board does not count a snoozed wait as blocked');
  assert.equal(threadMark(thread('a', { unread: true, snoozedUntil: until }), false), null, 'no dot while quiet');
  // A time already past no longer quiets anything; older daemons never send the field at all.
  assert.deepEqual(threadAttention(thread('a', { unread: true, snoozedUntil: new Date(Date.now() - 1000).toISOString() }), null), { kind: 'unread' });
  assert.deepEqual(threadAttention(thread('a', { unread: true }), null), { kind: 'unread' });
  // The label says the clock time today and the date on a later day.
  assert.equal(snoozeTimeLabel(new Date('2026-01-02T09:05:00').toISOString(), new Date('2026-01-02T08:00:00')), '09:05');
  assert.equal(snoozeTimeLabel(new Date('2026-01-03T09:00:00').toISOString(), new Date('2026-01-02T08:00:00')), '1/3 09:00');
});

test('the sidebar dot, the activity order and threadAttention agree', () => {
  const cases = [
    thread('w', { waiting: true, waitingReason: 'approval', status: 'running' }),
    thread('e', { unread: true, status: 'error' }),
    thread('u', { unread: true }),
    thread('r', { status: 'running' }),
    thread('i'),
  ];
  const marks = cases.map((c) => threadMark(c, false));
  assert.deepEqual(marks, ['waiting', 'error', 'unread', 'running', null]);
  const priority = buildActivity(cases, '', new Date('2026-01-02T00:00:00Z'), null).groups.find((g) => g.key === 'priority')!;
  assert.deepEqual(priority.threads.map((x) => x.id), ['w', 'e', 'u', 'r']);
  assert.deepEqual(cases.map((c) => threadAttention(c, null)?.kind ?? null), ['approval', 'error', 'unread', null, null]);
});

test('the merged list puts every machine in one activity order, names where each thread is, and keeps team members under their lead', () => {
  const now = new Date('2026-10-21T12:00:00');
  const th = (id: string, at: string, extra: Partial<Thread> = {}) => ({ id, title: id, cwd: '/w/p', agent: 'pi', status: 'idle', updatedAt: at, ...extra }) as Thread;
  const sources: HostSource[] = [
    { hostId: null, label: '本机', state: 'live', at: '2026-10-21T11:59:00', threads: [th('here', '2026-10-21T11:00:00'), th('lead', '2026-10-20T10:00:00', { coordination: { rootId: 'lead' } as Thread['coordination'] }), th('member', '2026-10-21T11:30:00', { coordination: { rootId: 'lead' } as Thread['coordination'] })] },
    { hostId: 'devbox', label: 'devbox', state: 'live', at: '2026-10-21T11:59:00', threads: [th('there', '2026-10-21T11:40:00'), th('asks', '2026-10-19T09:00:00', { waiting: true })] },
    { hostId: 'gpu', label: 'gpu', state: 'offline', at: '2026-10-20T08:00:00', threads: [th('old', '2026-10-20T07:00:00')] },
    { hostId: 'new', label: 'new', state: 'loading', at: null, threads: [] },
    { hostId: 'warm', label: 'warm', state: 'cached', at: '2026-10-21T11:00:00', threads: [] },
  ];
  const model = buildMerged(sources, '', now, 'here');
  const flat = model.groups.flatMap((g) => g.items.map((i) => `${g.key}:${i.hostId ?? 'local'}:${i.thread.id}`));
  assert.deepEqual(flat, ['priority:devbox:asks', 'today:devbox:there', 'today:local:here', 'yesterday:local:lead', 'yesterday:gpu:old']);
  assert.equal(model.count, 5, 'the member is under its lead, not a row of its own');
  assert.deepEqual(model.notes.map((n) => `${n.hostId}:${n.state}`), ['gpu:offline', 'new:loading'], 'a remembered list being refreshed needs no note');
  assert.deepEqual(buildMerged(sources, 'there', now, null).groups.flatMap((g) => g.items.map((i) => i.thread.id)), ['there']);
  // Whatever machine finished a thread, it folds the same way at the bottom.
  const finished = buildMerged([
    { hostId: null, label: '本机', state: 'live', at: null, threads: [th('local-done', '2026-10-21T11:00:00', { doneAt: '2026-10-21T10:00:00' })] },
    { hostId: 'devbox', label: 'devbox', state: 'live', at: null, threads: [th('remote-done', '2026-10-20T11:00:00', { doneAt: '2026-10-20T11:30:00' })] },
  ], '', now, null);
  assert.deepEqual(finished.done.map((i) => `${i.hostId}:${i.thread.id}`), ['null:local-done', 'devbox:remote-done']);
  assert.deepEqual(finished.groups.flatMap((g) => g.items), []);
});

test("a machine's sessions mix into the list by their time, as threads of their directory", () => {
  const session = (sessionId: string, cwd: string, at: string | null): ExternalSession =>
    ({ agent: 'claude', sessionId, cwd, title: `terminal ${sessionId}`, updatedAt: at });
  const newest = thread('n', { cwd: '/work/code', updatedAt: '2026-03-03T10:00:00Z' });
  const oldest = thread('o', { cwd: '/work/code', updatedAt: '2026-03-01T10:00:00Z' });
  const merged = withExternalSessions([newest, oldest], [
    session('mid', '/work/code', '2026-03-02T10:00:00Z'),
    session('other-dir', '/work/other', '2026-03-04T10:00:00Z'),
    session('nodate', '/work/code', null),
  ]);
  // By time, whatever kind of row it is; undated sessions go last, as the daemon orders them.
  assert.deepEqual(ids(merged), ['ext:claude:other-dir', 'n', 'ext:claude:mid', 'o', 'ext:claude:nodate']);
  const model = buildSidebar(merged, [], '');
  assert.deepEqual(model.projects.map((p) => [p.name, ids(p.threads)]), [['other', ['ext:claude:other-dir']], ['code', ['n', 'ext:claude:mid', 'o', 'ext:claude:nodate']]]);
  // The row carries what a click needs to import it.
  assert.equal(externalThreadRow(session('mid', '/w', null)).external?.sessionId, 'mid');
  // Threads alone come through unchanged.
  const alone = [newest];
  assert.equal(withExternalSessions(alone, []), alone);
});

test('the row menu places a thread in the board column the board would', () => {
  const at = '2026-11-10T00:00:00.000Z';
  assert.equal(boardStage(thread('idle')), 'review');
  assert.equal(boardStage(thread('read', { unread: true })), 'review');
  assert.equal(boardStage(thread('reported', { report: { stage: 'doing', note: '', at } })), 'doing');
  assert.equal(boardStage(thread('running', { status: 'running', report: { stage: 'review', note: '', at } })), 'doing');
  assert.equal(boardStage(thread('waiting', { status: 'running', waiting: true })), 'blocked');
  assert.equal(boardStage(thread('failed', { status: 'error', unread: true })), 'blocked');
  assert.equal(boardStage(thread('done', { doneAt: at, waiting: true })), 'done');
  assert.equal(boardStage(thread('later', { report: { stage: 'backlog', note: '', at, by: 'user' } })), 'backlog');
  assert.equal(boardStage(thread('later-unread', { unread: true, report: { stage: 'backlog', note: '', at, by: 'user' } })), 'backlog');
  assert.equal(boardStage(thread('later-run', { status: 'running', report: { stage: 'backlog', note: '', at, by: 'user' } })), 'doing');
  assert.equal(boardStage(thread('later-wait', { waiting: true, report: { stage: 'backlog', note: '', at, by: 'user' } })), 'blocked');
  assert.equal(boardStage(thread('later-done', { doneAt: at, report: { stage: 'backlog', note: '', at, by: 'user' } })), 'done');
});

test('a collaboration keeps only its active lead as a top-level row; retired leads and members stay out', () => {
  const coord = (rootId: string, retired = false) => ({ rootId, children: 1, paused: false, ...(retired ? { retired: true } : {}) });
  const a = thread('lead-a', { coordination: coord('lead-c', true) });
  const b = thread('lead-b', { coordination: coord('lead-c', true), forkedFrom: a.id });
  const c = thread('lead-c', { coordination: coord('lead-c'), forkedFrom: b.id });
  const member = thread('member', { coordination: coord('lead-c') });
  const oldMember = thread('old-member', { coordination: coord('lead-c', true) });
  const rows = ownRows([a, b, c, member, oldMember]);
  assert.deepEqual(ids(rows), [c.id]);
  const merged = buildMerged([{ hostId: null, threads: [a, b, c, member, oldMember] } as HostSource], '', new Date('2030-01-02'), null);
  assert.deepEqual(merged.groups.flatMap((g) => g.items.map((i) => i.thread.id)), [c.id]);
});

test('grouped forks fold under their root while orphan forks stay visible at top level', () => {
  const root = thread('root-1', { createdAt: '2026-11-23T01:00:00Z', updatedAt: '2026-11-23T01:00:00Z' });
  const forkA = thread('fork-a', { forkGroup: root.id, forkKind: 'fork', forkTag: '分析 one page', updatedAt: '2026-11-23T03:00:00Z' });
  const forkB = thread('fork-b', { forkGroup: root.id, forkKind: 'handoff', forkTag: '写代码', updatedAt: '2026-11-23T04:00:00Z' });
  const orphanFork = thread('orphan', { forkGroup: 'archived-root', forkTag: '独立保留' });

  const all = [root, forkA, forkB, orphanFork];
  // Grouped forks with a visible root stay out of top-level rows; an orphan whose root is archived stays visible.
  assert.deepEqual(new Set(ids(ownRows(all))), new Set([root.id, orphanFork.id]));

  const map = forkGroupsByRoot(all);
  const items = map.get(root.id) ?? [];
  assert.equal(items.length, 2);
  assert.deepEqual(items.map((i) => i.thread.id), [forkB.id, forkA.id]);
});

test('locateThreadInSidebar finds direct threads, forked branches, team members, and done threads', () => {
  const pinned = thread('pin-1', { pinned: true });
  const inSection = thread('sec-1', { sectionId: 's1' });
  const projectLead = thread('proj-lead', { cwd: '/work/alpha', cwdReal: '/work/alpha' });
  const projectFork = thread('proj-fork', { cwd: '/work/alpha', cwdReal: '/work/alpha', forkGroup: projectLead.id, forkKind: 'handoff' });
  const projectMember = thread('proj-member', { cwd: '/work/alpha', cwdReal: '/work/alpha' });
  const scratchThread = thread('scratch-1', { scratch: true, cwd: '/data/scratch/1' });
  const doneLead = thread('done-1', { doneAt: '2026-11-30T00:00:00Z' });
  const doneFork = thread('done-fork', { forkGroup: doneLead.id, forkKind: 'fork' });

  const model = buildSidebar(
    [pinned, inSection, projectLead, scratchThread, doneLead],
    sections,
    '',
  );
  const forks = forkGroupsByRoot([projectLead, projectFork, doneLead, doneFork]);
  const members = new Map<string, Thread[]>([[projectLead.id, [projectMember]]]);

  assert.deepEqual(locateThreadInSidebar(model, pinned.id, members, forks), { groupKey: 'pinned', parallelParentId: null, inDone: false });
  assert.deepEqual(locateThreadInSidebar(model, inSection.id, members, forks), { groupKey: 'section:s1', parallelParentId: null, inDone: false });
  assert.deepEqual(locateThreadInSidebar(model, projectLead.id, members, forks), { groupKey: 'project:/work/alpha', parallelParentId: null, inDone: false });
  assert.deepEqual(locateThreadInSidebar(model, projectFork.id, members, forks), { groupKey: 'project:/work/alpha', parallelParentId: projectLead.id, inDone: false });
  assert.deepEqual(locateThreadInSidebar(model, projectMember.id, members, forks), { groupKey: 'project:/work/alpha', parallelParentId: projectLead.id, inDone: false });
  assert.deepEqual(locateThreadInSidebar(model, scratchThread.id, members, forks), { groupKey: 'scratch', parallelParentId: null, inDone: false });
  assert.deepEqual(locateThreadInSidebar(model, doneLead.id, members, forks), { groupKey: null, parallelParentId: null, inDone: true });
  assert.deepEqual(locateThreadInSidebar(model, doneFork.id, members, forks), { groupKey: null, parallelParentId: doneLead.id, inDone: true });
  assert.equal(locateThreadInSidebar(model, 'missing', members, forks), null);
  assert.equal(locateThreadInSidebar(model, null, members, forks), null);
});

test('by activity: parent topic bubbles into priority and today from undone forks, and only waiting team members', () => {
  const now = new Date(2026, 11, 3, 14, 0);
  const at = (daysAgo: number, hour = 12) => new Date(2026, 11, 3 - daysAgo, hour).toISOString();

  const oldTopic = thread('old-topic', { title: '架构迁移方案', updatedAt: at(5) });
  const unreadFork = thread('unread-fork', { title: '查看评论意见', forkGroup: oldTopic.id, forkKind: 'handoff', unread: true, updatedAt: at(0, 13) });
  const quietFork = thread('quiet-fork', { title: '历史分支', forkGroup: oldTopic.id, forkKind: 'fork', updatedAt: at(2) });
  const doneFork = thread('done-fork', { title: '已完成分支', forkGroup: oldTopic.id, forkKind: 'fork', unread: true, doneAt: at(0, 13), updatedAt: at(0, 13) });

  const doneParent = thread('done-parent', { title: '已完成父话题', doneAt: at(2), updatedAt: at(2) });
  const doneParentActiveFork = thread('done-parent-fork', { title: '已完成父话题的新分支', forkGroup: doneParent.id, forkKind: 'fork', unread: true, updatedAt: at(0, 12) });

  const teamLead = thread('team-lead', { title: '协作主控', updatedAt: at(4), coordination: { rootId: 'team-lead', children: 2, paused: false } });
  const teamFinished = thread('team-finished', { title: '跑完的子成员', unread: true, updatedAt: at(0, 13), coordination: { rootId: 'team-lead', children: 0, paused: false } });
  const teamWaitingLead = thread('team-wait-lead', { title: '等待审批主控', updatedAt: at(6), coordination: { rootId: 'team-wait-lead', children: 1, paused: false } });
  const teamWaiting = thread('team-waiting', { title: '卡审批的子成员', waiting: true, waitingReason: 'approval', status: 'running', updatedAt: at(0, 11), coordination: { rootId: 'team-wait-lead', children: 0, paused: false } });

  const todayPlain = thread('today-plain', { title: '今日普通会话', updatedAt: at(0, 10) });

  const all = [
    oldTopic, unreadFork, quietFork, doneFork,
    doneParent, doneParentActiveFork,
    teamLead, teamFinished, teamWaitingLead, teamWaiting,
    todayPlain,
  ];
  const roots = ownRows(all);
  const forks = forkGroupsByRoot(all);
  const members = teamMembersByRoot(all);

  // Unread fork bubbles old-topic and done-parent into priority; waiting team member bubbles its lead (ahead of unread); finished team member does NOT bubble team-lead.
  const model = buildActivity(roots, '', now, null, { forks, members });
  assert.deepEqual(model.groups.map((g) => [g.key, ids(g.threads)]), [
    ['priority', ['team-wait-lead', 'old-topic', 'done-parent']],
    ['today', ['today-plain']],
    ['week', ['team-lead']],
  ]);
  assert.deepEqual(ids(model.done), [], 'done-parent leaves done fold while its nested fork needs attention');

  // Viewing unread-fork clears its unread urgency: old-topic moves smoothly to top of today (from fork updatedAt), not back to week!
  const reading = buildActivity(roots, '', now, unreadFork.id, { forks, members });
  assert.deepEqual(reading.groups.map((g) => [g.key, ids(g.threads)]), [
    ['priority', ['team-wait-lead', 'done-parent']],
    ['today', ['old-topic', 'today-plain']],
    ['week', ['team-lead']],
  ]);

  // Once done-parent-fork is viewed (no longer urgent), done-parent returns cleanly to done fold.
  const settledDone = buildActivity(roots, '', now, doneParentActiveFork.id, { forks, members });
  assert.deepEqual(ids(settledDone.done), ['done-parent']);
  assert.ok(!settledDone.groups.some((g) => g.threads.some((x) => x.id === 'done-parent')));

  // Searching a fork's title finds its parent topic in activity view.
  const searched = buildActivity(roots, '评论意见', now, null, { forks, members });
  assert.deepEqual(searched.groups.map((g) => ids(g.threads)), [['old-topic']]);

  // Attention count includes undone forks and waiting team members, excluding done forks and non-waiting team members.
  assert.equal(sidebarAttentionCount(roots, null, { forks, members }), 3);
  assert.equal(sidebarAttentionCount(roots, unreadFork.id, { forks, members }), 2);
});

test('buildMerged bubbles remote host topics when a remote fork completes or a remote team member waits', () => {
  const now = new Date(2026, 11, 3, 14, 0);
  const at = (daysAgo: number, hour = 12) => new Date(2026, 11, 3 - daysAgo, hour).toISOString();
  const remoteRoot = thread('remote-root', { updatedAt: at(6) });
  const remoteUnreadFork = thread('remote-fork', { forkGroup: remoteRoot.id, forkKind: 'handoff', unread: true, updatedAt: at(0, 13) });
  const localToday = thread('local-today', { updatedAt: at(0, 12) });

  const merged = buildMerged([
    { hostId: null, label: '本机', state: 'live', at: at(0, 13), threads: [localToday] },
    { hostId: 'devbox', label: 'devbox', state: 'live', at: at(0, 13), threads: [remoteRoot, remoteUnreadFork] },
  ], '', now, null);

  assert.deepEqual(
    merged.groups.map((g) => [g.key, g.items.map((i) => `${i.hostId ?? 'local'}:${i.thread.id}`)]),
    [
      ['priority', ['devbox:remote-root']],
      ['today', ['local:local-today']],
    ],
  );
});

test('sliceParallelBranches peeks only hot or selected branches in activity mode and orders urgent branches first', () => {
  const rootId = 'r1';
  const quietNew = thread('q-new', { forkGroup: rootId, updatedAt: '2026-12-03T12:00:00Z' });
  const unreadOld = thread('u-old', { forkGroup: rootId, unread: true, updatedAt: '2026-12-01T12:00:00Z' });
  const waitingOlder = thread('w-older', { forkGroup: rootId, waiting: true, status: 'running', updatedAt: '2026-11-30T12:00:00Z' });
  const runningMid = thread('run-mid', { forkGroup: rootId, status: 'running', updatedAt: '2026-12-02T12:00:00Z' });
  const doneFork = thread('d-1', { forkGroup: rootId, doneAt: '2026-12-03T13:00:00Z', updatedAt: '2026-12-03T13:00:00Z' });
  const forks = [quietNew, unreadOld, waitingOlder, runningMid, doneFork].map((t) => ({ thread: t }));

  // Peek mode shows only waiting -> unread -> running (3 items) and hides the 2 quiet/done branches.
  const peeked = sliceParallelBranches(forks, [], null, true);
  assert.deepEqual(peeked.forks.map((f) => f.thread.id), ['w-older', 'u-old', 'run-mid']);
  assert.equal(peeked.hiddenCount, 2);

  // Full mode shows all branches with urgent first and done last.
  const full = sliceParallelBranches(forks, [], null, false);
  assert.deepEqual(full.forks.map((f) => f.thread.id), ['w-older', 'u-old', 'run-mid', 'q-new', 'd-1']);
  assert.equal(full.hiddenCount, 0);

  // When only quiet branches exist, peek does not hide everything.
  const quietOnly = sliceParallelBranches([{ thread: quietNew }, { thread: doneFork }], [], null, true);
  assert.deepEqual(quietOnly.forks.map((f) => f.thread.id), ['q-new', 'd-1']);
  assert.equal(quietOnly.hiddenCount, 0);
});

test('partitionWorkspaceStrip packs whole chips by width, promotes active overflow items, and bubbles hidden attention', () => {
  const ws = (name: string, attention = false, i = 0): WorkspaceFilterItem => ({
    key: `/work/${name}`,
    name,
    attention,
    updatedAt: `2026-12-07T0${i}:00:00Z`,
    count: i + 1,
  });
  const items = [
    ws('agent-assets', false, 4),
    ws('remote-agent-hub', false, 3),
    ws('billing-api', false, 2),
    ws('loopx', true, 1),
    ws('docs', false, 0),
  ];
  const widths = new Map<string, number>([
    ['/work/agent-assets', 96],
    ['/work/remote-agent-hub', 124],
    ['/work/billing-api', 88],
    ['/work/loopx', 58],
    ['/work/docs', 52],
  ]);

  // All items fit -> no overflow button.
  const wide = partitionWorkspaceStrip(items, null, { availableWidth: 500, allWidth: 44, moreWidth: 52, itemWidths: widths, gap: 2 });
  assert.deepEqual(wide.visible.map((w) => w.name), ['agent-assets', 'remote-agent-hub', 'billing-api', 'loopx', 'docs']);
  assert.deepEqual(wide.overflow, []);
  assert.equal(wide.overflowAttention, false);

  // Typical 240px desktop sidebar: fits All(44) + agent-assets(96) + +4(52) + 3*2=6 = 198 <= 240; adding remote-agent-hub(124) would exceed 240.
  const desk = partitionWorkspaceStrip(items, null, { availableWidth: 240, allWidth: 44, moreWidth: 52, itemWidths: widths, gap: 2 });
  assert.deepEqual(desk.visible.map((w) => w.name), ['agent-assets']);
  assert.deepEqual(desk.overflow.map((w) => w.name), ['remote-agent-hub', 'billing-api', 'loopx', 'docs']);
  assert.equal(desk.overflowAttention, true, 'hidden loopx attention propagates to +N');

  // Selecting an already-visible item keeps order stable without shifting chips.
  const activeFront = partitionWorkspaceStrip(items, '/work/agent-assets', { availableWidth: 240, allWidth: 44, moreWidth: 52, itemWidths: widths, gap: 2 });
  assert.deepEqual(activeFront.visible.map((w) => w.name), ['agent-assets']);

  // Selecting an overflow item promotes it to the front and clears overflowAttention when it was the only urgent hidden dir.
  const activeOverflow = partitionWorkspaceStrip(items, '/work/loopx', { availableWidth: 240, allWidth: 44, moreWidth: 52, itemWidths: widths, gap: 2 });
  assert.deepEqual(activeOverflow.visible.map((w) => w.name), ['loopx']);
  assert.deepEqual(activeOverflow.overflow.map((w) => w.name), ['agent-assets', 'remote-agent-hub', 'billing-api', 'docs']);
  assert.equal(activeOverflow.overflowAttention, false);

  // Before DOM measurement (availableWidth = 0), falls back to conservative slots without dumping every chip.
  const preMeasure = partitionWorkspaceStrip(items, '/work/loopx', { availableWidth: 0, allWidth: 44, moreWidth: 52, itemWidths: widths, fallbackSlots: 2 });
  assert.deepEqual(preMeasure.visible.map((w) => w.name), ['loopx', 'agent-assets']);
  assert.equal(preMeasure.overflow.length, 3);
});

test('supervised child branches stay muted in sidebarAttentionCount and activity urgency except while actively running', () => {
  const now = new Date(2026, 11, 3, 14, 0);
  const at = (daysAgo: number, hour = 12) => new Date(2026, 11, 3 - daysAgo, hour).toISOString();

  const quietRoot = thread('sup-root-quiet', { title: '静默督办主线', updatedAt: at(4) });
  const supUnread = thread('sup-unread', { forkGroup: quietRoot.id, supervised: true, unread: true, status: 'error', updatedAt: at(0, 13) });
  const supWaiting = thread('sup-waiting', { forkGroup: quietRoot.id, supervised: true, waiting: true, waitingReason: 'approval', updatedAt: at(0, 12) });

  const runningRoot = thread('sup-root-run', { title: '运行中督办主线', updatedAt: at(5) });
  const supRunning = thread('sup-running', { forkGroup: runningRoot.id, supervised: true, status: 'running', updatedAt: at(0, 13) });

  const all = [quietRoot, supUnread, supWaiting, runningRoot, supRunning];
  const roots = ownRows(all);
  const forks = forkGroupsByRoot(all);

  // Neither unread/error nor waiting supervised children inflate the sidebar attention count.
  assert.equal(sidebarAttentionCount(roots, null, { forks }), 0);

  // Running supervised child keeps its parent topic live in priority (running), while non-running muted children do not pull quietRoot out of its day group.
  const model = buildActivity(roots, '', now, null, { forks });
  assert.deepEqual(model.groups.map((g) => [g.key, ids(g.threads)]), [
    ['priority', ['sup-root-run']],
    ['week', ['sup-root-quiet']],
  ]);

  // In peek mode, unread-only supervised child is not treated as hot while running/waiting supervised children remain inspectable.
  const peeked = sliceParallelBranches(forks.get(quietRoot.id)!, [], null, true);
  assert.deepEqual(peeked.forks.map((f) => f.thread.id), ['sup-waiting']);
  assert.equal(peeked.hiddenCount, 1);
});

test('focus keeps waiting, error, unread and pinned threads, and hides quiet, snoozed and done ones', () => {
  const now = Date.parse('2026-12-17T12:00:00Z');
  const future = new Date(now + 3_600_000).toISOString();
  const rows = [
    thread('quiet'),
    thread('waiting', { waiting: true, waitingReason: 'approval' }),
    thread('question', { waiting: true, waitingReason: 'question' }),
    thread('plan', { waiting: true, waitingReason: 'plan' }),
    thread('error', { status: 'error' }),
    thread('unread', { unread: true }),
    thread('pinned', { pinned: true }),
    thread('snoozed-wait', { waiting: true, snoozedUntil: future }),
    thread('done-unread', { doneAt: '2026-12-17T11:00:00Z', unread: true, pinned: true }),
    thread('archived-error', { status: 'error', archivedAt: '2026-12-17T11:00:00Z' }),
  ];
  assert.deepEqual(ids(rows.filter((row) => threadNeedsFocus(row, now))), ['waiting', 'question', 'plan', 'error', 'unread', 'pinned']);
  const kept = focusRootIds(rows, {}, now);
  assert.deepEqual([...kept], ['waiting', 'question', 'plan', 'error', 'unread', 'pinned']);
});

test('focus keeps a quiet parent for an attention-worthy branch and filters the drawer to that branch', () => {
  const now = Date.parse('2026-12-17T12:00:00Z');
  const parent = thread('parent');
  const quietChild = thread('child-quiet', { forkGroup: parent.id, forkedFrom: parent.id });
  const waitingChild = thread('child-waiting', { forkGroup: parent.id, forkedFrom: parent.id, waiting: true });
  const members = new Map([[parent.id, [quietChild, waitingChild]]]);
  const roots = [parent];
  assert.deepEqual([...focusRootIds(roots, { members }, now)], ['parent']);
  assert.deepEqual(ids(focusChildThreads(members.get(parent.id), now)), ['child-waiting']);

  // The merged view starts from every host row, so it must retain the same parent/child tree.
  const tree = focusThreadTree([parent, quietChild, waitingChild], now);
  assert.deepEqual(ids(tree), ['parent', 'child-waiting']);
  const quietOnly = focusThreadTree([parent, quietChild], now);
  assert.deepEqual(quietOnly, []);
});

test('focus stays inside the selected workspace when that project has no attention rows', () => {
  const alpha = thread('alpha-quiet', { cwd: '/work/alpha-probe', cwdReal: '/work/alpha-probe' });
  const beta = thread('beta-pinned', { cwd: '/work/beta-probe', cwdReal: '/work/beta-probe', pinned: true });
  const all = [alpha, beta];
  const focused = all.filter((row) => focusRootIds(all).has(row.id));
  assert.deepEqual(ids(focused), ['beta-pinned']);

  // The project strip resolves against `all`, while the rows come from `focused`.
  const insideAlpha = resolveWorkspaceRows(all, focused, '/work/alpha-probe', '');
  assert.equal(insideAlpha.active, '/work/alpha-probe', 'alpha remains selected instead of resetting to All');
  assert.deepEqual(ids(insideAlpha.rows), [], 'no beta row leaks into alpha focus empty state');

  const exitFocus = resolveWorkspaceRows(all, all, '/work/alpha-probe', '');
  assert.equal(exitFocus.active, '/work/alpha-probe');
  assert.deepEqual(ids(exitFocus.rows), ['alpha-quiet'], 'leaving focus restores alpha without switching projects');

  const allProjects = resolveWorkspaceRows(all, focused, null, '');
  assert.deepEqual(ids(allProjects.rows), ['beta-pinned'], 'beta appears only when All projects is explicitly selected');
});

function research(id: string, over: Partial<Thread> = {}): Thread {
  return thread(id, { title: `[调研] 主题 ${id}`, preview: '我看看', ...over });
}

const storedPhrase = (phrase = '严肃学习') => ({ researchTrigger: { phrase, kind: 'self_trigger' as const } });

test('research group attribution unifies eligible research threads and excludes done, pinned, archived and nested threads', () => {
  assert.equal(researchTriggerGroupOf(research('a', storedPhrase())), RESEARCH_FALLBACK_KEY);
  assert.equal(researchTriggerGroupOf(research('a', { researchTrigger: { phrase: '  我看看  ', kind: 'mention_draft' } })), RESEARCH_FALLBACK_KEY);
  assert.equal(researchTriggerGroupOf(research('a', { title: '无前缀但带元数据', researchTrigger: { phrase: '我看看', kind: 'mention_draft' } })), RESEARCH_FALLBACK_KEY);
  assert.equal(researchTriggerGroupOf(research('a', { researchTrigger: null, title: '[调研] 历史旧线程' })), RESEARCH_FALLBACK_KEY);
  assert.equal(researchTriggerGroupOf(thread('ordinary', { title: '普通会话' })), null);

  for (const over of [
    { archivedAt: '2026-12-01T00:00:00Z' },
    { doneAt: '2026-12-01T00:00:00Z' },
    { pinned: true },
    { forkGroup: 'root' },
    { coordination: { rootId: 'lead', children: 1, paused: false } },
  ]) {
    assert.equal(researchTriggerGroupOf(research('a', { ...storedPhrase(), ...over })), null, JSON.stringify(over));
  }
});

test('five distinct mention_draft threads, self_trigger and legacy [调研] rows all fold into one unified group', () => {
  const drafts = [
    research('d1', { title: '[调研] @江昊东 方案评审排期', preview: '@刘化东 帮看排期', researchTrigger: { phrase: '@刘化东 帮看排期', kind: 'mention_draft' } }),
    research('d2', { title: '[调研] @江昊东 接口超时排查', preview: '@刘化东 查一下超时', researchTrigger: { phrase: '@刘化东 查一下超时', kind: 'mention_draft' } }),
    research('d3', { title: '[调研] @江昊东 灰度比例确认', preview: '@刘化东 应该可以改', researchTrigger: { phrase: '@刘化东 应该可以改', kind: 'mention_draft' } }),
    research('d4', { title: '[调研] @江昊东 数据口径核对', preview: '@刘化东 口径对齐下', researchTrigger: { phrase: '@刘化东 口径对齐下', kind: 'mention_draft' } }),
    research('d5', { title: '[调研] @江昊东 压测结论汇总', preview: '@刘化东 发我结论', researchTrigger: { phrase: '@刘化东 发我结论', kind: 'mention_draft' } }),
  ];
  const projectModel = buildSidebar(drafts, [], '');
  assert.deepEqual(projectModel.projects[0].rows.map((row) => row.kind), ['research']);
  assert.equal(projectModel.projects[0].researchGroups.length, 1);
  assert.equal(projectModel.projects[0].researchGroups[0].fallback, true);
  assert.equal(projectModel.projects[0].researchGroups[0].key, RESEARCH_FALLBACK_KEY);
  assert.equal(projectModel.projects[0].researchGroups[0].threads.length, 5);

  const mixed = [
    drafts[0],
    research('self-1', { ...storedPhrase('严肃学习'), cwd: '/work/agent-assets', cwdReal: '/work/agent-assets' }),
    research('legacy-short', { researchTrigger: null, preview: '@刘化东 应该可以改', title: '[调研] 历史短预览', cwd: '/work/2026-notes', cwdReal: '/work/2026-notes' }),
    research('legacy-url', { researchTrigger: null, preview: 'https://example.com/owner/repo', title: '[调研] 历史链接', cwd: '/work/alliance_ai_biz', cwdReal: '/work/alliance_ai_biz' }),
  ];
  const now = new Date(2026, 11, 18, 15, 0);
  const activity = buildActivity(mixed.map((t, i) => ({ ...t, updatedAt: new Date(2026, 11, 18, 14 - i, 0).toISOString() })), '', now, null);
  assert.equal(activity.groups.length, 1);
  assert.deepEqual(activity.groups[0].rows.map((row) => row.kind), ['research']);
  assert.equal(activity.groups[0].researchGroups[0].threads.length, 4, 'self_trigger, mention_draft and legacy threads across different projects collapse together');
  assert.equal(researchRowTitle('[调研] 某篇文章'), '某篇文章');
});

test('project, section and scratch lists fold two or more research rows into one unified group per list', () => {
  const a = research('a', { ...storedPhrase(), cwd: '/work/alpha', cwdReal: '/work/alpha', updatedAt: '2026-12-18T10:00:00Z' });
  const b = research('b', { ...storedPhrase('我看看'), cwd: '/work/alpha', cwdReal: '/work/alpha', updatedAt: '2026-12-18T09:00:00Z' });
  const c = research('c', { researchTrigger: { phrase: '@刘化东 看看', kind: 'mention_draft' }, cwd: '/work/alpha', cwdReal: '/work/alpha', updatedAt: '2026-12-18T08:00:00Z' });
  const model = buildSidebar([a, b, c], [], '');
  const project = model.projects[0];
  assert.equal(project.threads.length, 3, 'the original thread list remains available for counts and locate');
  assert.deepEqual(project.rows.map((row) => row.kind), ['research']);
  assert.equal(project.researchGroups.length, 1);
  assert.deepEqual(project.researchGroups[0].threads.map((t) => t.id), ['a', 'b', 'c']);
  assert.equal(project.researchGroups[0].latest.id, 'a');

  const onlyOne = buildSidebar([a], [], '');
  assert.deepEqual(onlyOne.projects[0].rows.map((row) => row.kind), ['thread']);

  const sectionA = research('sa', { ...storedPhrase(), sectionId: 's1' });
  const sectionB = research('sb', { ...storedPhrase('其他词'), sectionId: 's1' });
  const sectionModel = buildSidebar([sectionA, sectionB], sections, '');
  assert.equal(sectionModel.sections[0].researchGroups.length, 1);
  assert.equal(sectionModel.sections[0].rows[0].kind, 'research');

  const scratchA = research('ca', { ...storedPhrase(), scratch: true, cwd: '/scratch/a' });
  const scratchB = research('cb', { researchTrigger: null, title: '[调研] 历史', scratch: true, cwd: '/scratch/b' });
  const scratchModel = buildSidebar([scratchA, scratchB], [], '');
  assert.equal(scratchModel.scratchResearchGroups.length, 1);
  assert.equal(scratchModel.scratchRows[0].kind, 'research');

  // Pinned rows stay independent even when they share a research trigger.
  const pinned = buildSidebar([
    research('pa', { ...storedPhrase(), pinned: true }),
    research('pb', { ...storedPhrase(), pinned: true }),
  ], [], '');
  assert.equal(pinned.pinned.length, 2);
  assert.equal(pinned.researchGroups.length, 0);
});

test('activity treats the unified research parent as one unit with inherited urgency and latest activity', () => {
  const now = new Date(2026, 11, 18, 15, 0);
  const quiet = research('quiet', { ...storedPhrase(), cwd: '/work/a', cwdReal: '/work/a', updatedAt: '2026-12-18T10:00:00Z' });
  const unread = research('unread', { ...storedPhrase(), cwd: '/work/b', cwdReal: '/work/b', unread: true, updatedAt: '2026-12-18T11:00:00Z' });
  const running = research('running', { ...storedPhrase('我看看'), cwd: '/work/c', cwdReal: '/work/c', status: 'running', updatedAt: '2026-12-18T09:30:00Z' });
  const model = buildActivity([quiet, unread, running], '', now, null);
  const priority = model.groups.find((g) => g.key === 'priority')!;
  assert.deepEqual(priority.rows.map((row) => row.kind), ['research']);
  const group = priority.researchGroups[0];
  assert.equal(group.key, RESEARCH_FALLBACK_KEY);
  assert.equal(group.fallback, true);
  assert.equal(group.urgent, 1, 'highest urgency across all folded research threads wins');
  assert.equal(group.activityAt, unread.updatedAt);
  assert.equal(group.latest.id, 'unread');
  assert.equal(group.threads.length, 3);
  assert.equal(model.count, 3);

  // Search matches the stored trigger even when the titles describe different subjects.
  const found = buildActivity([quiet, unread, running], '严肃学习', now, null);
  assert.equal(found.groups.length, 1);
  assert.equal(found.groups[0].researchGroups[0].threads.length, 2);
});

test('research drawer peeks only selected, running or waiting rows; unread stays folded into the parent', () => {
  const quiet = research('quiet', { updatedAt: '2026-12-18T10:00:00Z' });
  const unread = research('unread', { unread: true, updatedAt: '2026-12-18T11:00:00Z' });
  const running = research('running', { status: 'running', updatedAt: '2026-12-18T09:00:00Z' });
  const waiting = research('waiting', { waiting: true, waitingReason: 'approval', status: 'running' });
  const selected = research('selected', {});
  const group = buildSidebar([quiet, unread, running, waiting, selected], [], '').researchGroups[0];

  const folded = sliceResearchGroup(group, null);
  assert.deepEqual(folded.threads.map((t) => t.id), ['waiting', 'running']);
  assert.equal(folded.hiddenCount, 3, 'quiet, unread and selected are not auto-expanded');
  assert.equal(folded.allOpen, false);

  const unreadOnly = buildSidebar([quiet, unread], [], '').researchGroups[0];
  assert.deepEqual(sliceResearchGroup(unreadOnly, null).threads, []);

  const selecting = sliceResearchGroup(group, 'selected');
  assert.ok(selecting.threads.some((t) => t.id === 'selected'));
  const opened = sliceResearchGroup(group, null, { manualOpen: true });
  assert.equal(opened.threads.length, 5);
  assert.equal(opened.hiddenCount, 0);
  assert.equal(sliceResearchGroup(group, null, { manualOpen: false }).threads.length, 0);
  const searching = sliceResearchGroup(group, null, { search: true });
  assert.equal(searching.threads.length, 5);
  assert.equal(searching.allOpen, true);

  const focused = sliceResearchGroup(group, null, { manualOpen: true, focusing: true });
  assert.deepEqual(new Set(focused.threads.map((t) => t.id)), new Set(['unread', 'waiting']), 'running-only and quiet rows stay out of focus');
  assert.equal(sidebarAttentionCount(group.threads, null), 2, 'waiting and unread both count even while their children are folded');
  assert.equal(sidebarAttentionCount(group.threads, 'unread'), 1, 'the open unread thread is being read');
});

test('merged research groups combine across hosts with per-thread host ownership and locate reveals the unified group', () => {
  const now = new Date('2026-12-18T12:00:00Z');
  const a = research('a', { ...storedPhrase(), cwd: '/work/a', updatedAt: '2026-12-18T11:00:00Z' });
  const b = research('b', { ...storedPhrase('我看看'), cwd: '/work/b', updatedAt: '2026-12-18T10:00:00Z' });
  const c = research('c', { researchTrigger: { phrase: '@刘化东 查一下', kind: 'mention_draft' }, cwd: '/work/c', updatedAt: '2026-12-18T09:00:00Z' });
  const d = research('d', { researchTrigger: null, title: '[调研] 旧线程', cwd: '/work/d', updatedAt: '2026-12-18T08:00:00Z' });
  const merged = buildMerged([
    { hostId: null, label: 'local', state: 'live', at: null, threads: [a, b] },
    { hostId: 'devbox', label: 'devbox', state: 'live', at: null, threads: [c, d] },
  ], '', now, null);
  const groups = merged.groups.flatMap((g) => g.researchGroups);
  assert.equal(groups.length, 1, 'local and remote research threads fold into one unified group');
  assert.equal(groups[0].key, RESEARCH_FALLBACK_KEY);
  assert.equal(groups[0].threads.length, 4);
  assert.equal(groups[0].hosts.get('a'), null);
  assert.equal(groups[0].hosts.get('b'), null);
  assert.equal(groups[0].hosts.get('c'), 'devbox');
  assert.equal(groups[0].hosts.get('d'), 'devbox');
  assert.ok(merged.groups.every((g) => g.rowItems.some((row) => row.kind === 'research')));

  const model = buildSidebar([a, { ...b, cwd: '/work/a', cwdReal: '/work/a' }], [], '', 'b');
  const location = locateThreadInSidebar(model, 'b');
  assert.equal(location?.groupKey, 'project:/work/a');
  assert.equal(location?.researchGroupKey, RESEARCH_FALLBACK_KEY);
});

test('external sessions and research roots with fork or team trees never fold into a research parent', () => {
  const external = research('external', { ...storedPhrase(), external: { sessionId: 'terminal-1' } as Thread['external'] });
  assert.equal(researchTriggerGroupOf(external), null);
  const externalModel = buildSidebar([external], [], '');
  assert.equal(externalModel.projects[0].rows[0].kind, 'thread', 'external rows still go through externalRow');

  const r1 = research('r1', storedPhrase());
  const r2 = research('r2', storedPhrase());
  const r3 = research('r3', storedPhrase());
  const r4 = research('r4', storedPhrase());
  const f1 = thread('f1', { forkGroup: r1.id, forkKind: 'fork' });
  const m1 = thread('m1', { coordination: { rootId: r2.id, children: 0, paused: false } });
  const forks = new Map([[r1.id, [{ thread: f1 }]]]);
  const members = new Map([[r2.id, [m1]]]);
  const presentation = arrangeResearchRows([r1, r2, r3, r4], null, '', { forks, members });
  assert.deepEqual(presentation.rows.map((row) => row.kind), ['thread', 'thread', 'research']);
  assert.equal(presentation.researchGroups.length, 1);
  assert.deepEqual(presentation.researchGroups[0].threads.map((t) => t.id), ['r3', 'r4']);

  const model = buildSidebar([r1, r2, r3, r4], [], '', null, { forks, members });
  assert.equal(locateThreadInSidebar(model, f1.id, members, forks)?.parallelParentId, r1.id);
  assert.equal(locateThreadInSidebar(model, m1.id, members, forks)?.parallelParentId, r2.id);

  const now = new Date(2026, 11, 18, 15, 0);
  const activity = buildActivity([r1, r2, r3, r4], '', now, null, { forks, members });
  const activityRows = activity.groups.flatMap((g) => g.rows);
  assert.equal(activityRows.find((row) => row.kind === 'thread' && row.thread.id === r1.id)?.kind, 'thread');
  assert.equal(activityRows.find((row) => row.kind === 'thread' && row.thread.id === r2.id)?.kind, 'thread');

  const merged = buildMerged([{ hostId: 'devbox', label: 'devbox', state: 'live', at: null, threads: [r1, r3, r4, f1] }], '', now, null);
  const mergedRows = merged.groups.flatMap((g) => g.rowItems);
  assert.ok(mergedRows.some((row) => row.kind === 'thread' && row.thread.id === r1.id), 'merged view keeps the fork root as a tree row');

  // Focus can hide a quiet child from the display maps without making its root foldable.
  const noVisibleChildren = { forks: new Map(), members: new Map() };
  const focusedActivity = buildActivity([r1, r3, r4], '', now, null, noVisibleChildren, () => '', { forks, members });
  assert.ok(focusedActivity.groups.flatMap((g) => g.rows).some((row) => row.kind === 'thread' && row.thread.id === r1.id));
  const focusedMerged = buildMerged(
    [{ hostId: 'devbox', label: 'devbox', state: 'live', at: null, threads: [r1, r3, r4] }],
    '', now, null,
    [{ hostId: 'devbox', label: 'devbox', state: 'live', at: null, threads: [r1, r3, r4, f1] }],
  );
  assert.ok(focusedMerged.groups.flatMap((g) => g.rowItems).some((row) => row.kind === 'thread' && row.thread.id === r1.id));
});

test('Focus peeks waiting rows but still offers the hidden unread rows, and never retains quiet siblings across projects', () => {
  const now = Date.parse('2026-12-18T12:00:00Z');
  const waiting = research('waiting', { waiting: true, waitingReason: 'approval', status: 'running', updatedAt: '2026-12-18T11:00:00Z' });
  const unread = research('unread', { unread: true, updatedAt: '2026-12-18T10:00:00Z' });
  const quiet = research('quiet', { updatedAt: '2026-12-18T09:00:00Z' });
  const group = buildSidebar([waiting, unread, quiet], [], '').researchGroups[0];

  const folded = sliceResearchGroup(group, null, { focusing: true, now });
  assert.deepEqual(folded.effectiveThreads.map((t) => t.id), ['waiting', 'unread']);
  assert.deepEqual(folded.threads.map((t) => t.id), ['waiting']);
  assert.equal(folded.hiddenCount, 1, 'the unread sibling remains reachable through Expand more');
  const opened = sliceResearchGroup(group, null, { focusing: true, manualOpen: true, now });
  assert.equal(opened.threads.length, 2);
  assert.equal(opened.hiddenCount, 0);

  const alpha = research('alpha', { unread: true, cwd: '/work/alpha-focus', cwdReal: '/work/alpha-focus' });
  const beta = research('beta', { cwd: '/work/beta-focus', cwdReal: '/work/beta-focus' });
  const focused = focusVisibleThreads([alpha, beta], {}, now);
  assert.deepEqual(ids(focused), ['alpha'], 'quiet beta is not retained just to make a research parent');
  assert.deepEqual(ids(resolveWorkspaceRows([alpha, beta], focused, '/work/alpha-focus', '').rows), ['alpha']);
  assert.deepEqual(ids(resolveWorkspaceRows([alpha, beta], focused, '/work/beta-focus', '').rows), [], 'no quiet beta leaks into project B');
  assert.deepEqual(ids(focusThreadTree([alpha, beta], now)), ['alpha'], 'merged Focus uses the same boundary');
});

test('search matches the trigger derived from an old thread preview, not only its title', () => {
  const old = research('old', { researchTrigger: null, preview: '我看看', title: '[调研] 很长的文章标题' });
  const project = buildSidebar([old], [], '我看看');
  assert.equal(project.count, 1);
  assert.equal(project.projects[0].threads[0].id, old.id);
  const now = new Date(2026, 11, 18, 15, 0);
  const activity = buildActivity([old], '我看看', now, null);
  assert.equal(activity.count, 1);
  assert.equal(activity.groups[0].threads[0].id, old.id);
});
