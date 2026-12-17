import { test, before, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentAdapter, AgentSession, TurnHooks, TurnInput } from '../src/adapters/types.js';
import { AttachmentStore } from '../src/attachments.js';
import { HttpError } from '../src/errors.js';
import { Scheduler } from '../src/scheduler.js';
import { Store } from '../src/store.js';
import { ThreadManager } from '../src/threads.js';

// Stale-conversation settling: time windows, attention protections and family roots.

const stubSession = (): AgentSession => ({
  agentSessionId: 'stub-session',
  async prompt(input: TurnInput, hooks: TurnHooks) {
    hooks.emit({ type: 'message.delta', data: { text: `echo: ${input.text}` } });
    return { stopReason: 'end_turn' };
  },
  async cancel() {},
  async close() {},
});

const stubAdapter: AgentAdapter = {
  label: 'Stub',
  available: async () => true,
  capabilities: {
    resume: false,
    approvals: false,
    permissionModes: ['ask', 'auto_edit', 'full_access'],
    defaultPermissionMode: 'auto_edit',
    effortLevels: [],
    images: false,
    deleteSession: false,
    history: false,
    fork: false,
  },
  async commands() { return []; },
  resumeCommand: () => 'stub --resume',
  async start() { return stubSession(); },
} as unknown as AgentAdapter;

const NOW = new Date('2026-12-17T12:00:00.000Z');
const OLD = '2026-12-10T00:00:00.000Z';
const RECENT = '2026-12-16T00:00:00.000Z';
const DAY_MS = 24 * 60 * 60 * 1000;

let dataDir: string;
let workroot: string;
let store: Store;
let manager: ThreadManager;

before(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'calli-auto-done-test-'));
  workroot = mkdtempSync(join(tmpdir(), 'calli-auto-done-work-'));
  store = new Store(dataDir);
  manager = new ThreadManager(store, new Map([['stub', stubAdapter]]), [workroot], new AttachmentStore(dataDir));
});

beforeEach(() => {
  // Threads persist for the whole suite; age only the records each test creates afterwards.
  store.db.prepare('UPDATE threads SET updated_at = ?').run(RECENT);
  manager.saveGeneralSettings({ startupPage: 'new-thread', autoArchiveDays: null, autoDoneDays: 5 });
});

after(async () => {
  await manager.shutdown();
  store.close();
  rmSync(dataDir, { recursive: true, force: true });
  rmSync(workroot, { recursive: true, force: true });
});

const make = async (title: string, updatedAt = OLD): Promise<string> => {
  const thread = await manager.createThread({ agent: 'stub', cwd: workroot, title });
  store.db.prepare('UPDATE threads SET updated_at = ? WHERE id = ?').run(updatedAt, thread.id);
  return thread.id;
};

const setDone = (id: string, at = NOW.toISOString()) => store.setThreadProgress(id, { doneAt: at });

const waitUntilIdle = async (id: string) => {
  for (let i = 0; i < 250; i++) {
    if (!manager.activeTurnId(id) && store.getThread(id)?.status !== 'running') return;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  throw new Error(`thread ${id} did not finish`);
};

test('auto done: missing setting defaults to five days, explicit null survives omitted patches and invalid values fail', () => {
  store.saveHubSetting('general.settings', { startupPage: 'new-thread', autoArchiveDays: null });
  assert.equal(manager.generalSettings().autoDoneDays, 5, 'an old settings object has no autoDoneDays');

  const preservedDefault = manager.saveGeneralSettings({ startupPage: 'new-thread', autoArchiveDays: null });
  assert.equal(preservedDefault.autoDoneDays, 5);
  assert.equal(store.hubSetting<{ autoDoneDays: unknown }>('general.settings', null)?.autoDoneDays, 5);

  const off = manager.saveGeneralSettings({ startupPage: 'new-thread', autoArchiveDays: null, autoDoneDays: null });
  assert.equal(off.autoDoneDays, null);
  assert.equal(manager.generalSettings().autoDoneDays, null);

  // An older client that only knows startupPage/autoArchive must not turn the setting back on.
  const omitted = manager.saveGeneralSettings({ startupPage: 'new-thread', autoArchiveDays: 7 });
  assert.equal(omitted.autoDoneDays, null);
  assert.equal(store.hubSetting<{ autoDoneDays: unknown }>('general.settings', null)?.autoDoneDays, null);

  for (const bad of [0, 2, 31, '5', true]) {
    assert.throws(
      () => manager.saveGeneralSettings({ startupPage: 'new-thread', autoArchiveDays: null, autoDoneDays: bad } as never),
      (error: unknown) => error instanceof HttpError && error.status === 400,
      String(bad),
    );
  }
  for (const days of [1, 3, 5, 7, 14, 30] as const) {
    assert.equal(manager.saveGeneralSettings({ startupPage: 'new-thread', autoArchiveDays: null, autoDoneDays: days }).autoDoneDays, days);
  }
});

test('auto done: stale read and unread threads settle without touching updatedAt or recent threads', async () => {
  const read = await make('old-read');
  const unread = await make('old-unread');
  store.updateThread(unread, { unread: true });
  const recent = await make('recent', RECENT);
  const boundary = await make('boundary', new Date(NOW.getTime() - 5 * DAY_MS).toISOString());
  const before = new Map([read, unread, recent, boundary].map(id => [id, store.getThread(id)!]));
  const updated: string[] = [];
  const unsubscribe = manager.subscribe(event => {
    if (event.type === 'thread.updated') updated.push(event.threadId);
  });

  let marked = 0;
  try {
    marked = await manager.autoDoneOldThreads(NOW);
  } finally {
    unsubscribe();
  }

  assert.equal(marked, 2);
  for (const id of [read, unread]) {
    const thread = store.getThread(id)!;
    assert.equal(thread.doneAt, NOW.toISOString());
    assert.equal(thread.unread, false);
    assert.equal(thread.updatedAt, before.get(id)!.updatedAt, 'settling is not new activity');
    assert.equal(thread.archivedAt, null, 'done is not archive');
  }
  assert.equal(store.getThread(recent)?.doneAt, null);
  assert.equal(store.getThread(boundary)?.doneAt, null, 'only ages strictly above the cutoff');
  assert.deepEqual(updated.sort(), [read, unread].sort(), 'pages are told to refresh');
  assert.equal(await manager.autoDoneOldThreads(NOW), 0, 'already-done threads are skipped');
});

test('auto done: pinned, running, queued, waiting, snoozed, assistant and watched threads are protected', async () => {
  const pinned = await make('pinned');
  store.updateThread(pinned, { pinned: true });
  const runningStatus = await make('running-status');
  store.updateThread(runningStatus, { status: 'running' });
  const runningMap = await make('running-map');
  (manager as unknown as { running: Map<string, unknown> }).running.set(runningMap, { turnId: 'turn' });
  const queued = await make('queued');
  (manager as unknown as { queues: Map<string, unknown[]> }).queues.set(queued, [{ text: 'waiting' }]);
  const waiting = await make('waiting');
  const approvals = (manager as unknown as { approvals: Map<string, unknown> }).approvals;
  approvals.set('auto-done-waiting', { threadId: waiting, optionIds: ['allow'], resolve: () => {} });
  const snoozed = await make('snoozed');
  store.updateThread(snoozed, { snoozedUntil: new Date(NOW.getTime() + 3600_000).toISOString() });
  const assistant = await make('assistant');
  store.saveHubSetting('personalRouter', { threadId: assistant, introduced: true, lastReply: null, lastReplyAt: null });
  const watched = await make('watched');
  store.saveHubSetting('topicSupervision.watches', { [watched]: { ownerId: watched, exhausted: false } });

  try {
    assert.equal(await manager.autoDoneOldThreads(NOW), 0);
    for (const id of [pinned, runningStatus, runningMap, queued, waiting, snoozed, assistant, watched]) {
      assert.equal(store.getThread(id)?.doneAt, null, id);
    }
  } finally {
    approvals.delete('auto-done-waiting');
    (manager as unknown as { running: Map<string, unknown> }).running.delete(runningMap);
    (manager as unknown as { queues: Map<string, unknown[]> }).queues.delete(queued);
    store.updateThread(runningStatus, { status: 'idle' });
    store.saveHubSetting('personalRouter', { threadId: null, introduced: false, lastReply: null, lastReplyAt: null });
    store.saveHubSetting('topicSupervision.watches', {});
  }
});

test('auto done: roots wait for unfinished grouped children and collaboration members', async () => {
  const parent = await make('topic-parent');
  const child = await manager.createThread({ agent: 'stub', cwd: workroot, title: 'topic-child', forkGroup: parent });
  store.db.prepare('UPDATE threads SET updated_at = ? WHERE id = ?').run(RECENT, child.id);
  const teamLead = await make('team-lead');
  const teamMember = 'remote-member-still-active';
  const coordination = {
    familyMembers: (id: string) => id === teamLead
      ? { rootId: teamLead, members: [{ id: teamMember, name: 'member', retired: false }] }
      : null,
    metadata: () => undefined,
    autoHandover: () => undefined,
  };
  (manager as unknown as { coordination: unknown }).coordination = coordination;

  try {
    assert.equal(await manager.autoDoneOldThreads(NOW), 0);
    assert.equal(store.getThread(parent)?.doneAt, null, 'a recent unfinished child protects its parent');
    assert.equal(store.getThread(teamLead)?.doneAt, null, 'an unfinished collaboration member protects the lead');

    setDone(child.id);
    coordination.familyMembers = (id: string) => id === teamLead
      ? { rootId: teamLead, members: [{ id: teamMember, name: 'member', retired: true }] }
      : null;

    assert.equal(await manager.autoDoneOldThreads(NOW), 2);
    assert.ok(store.getThread(parent)?.doneAt, 'a finished child no longer blocks the parent');
    assert.ok(store.getThread(teamLead)?.doneAt, 'a retired member no longer blocks the lead');
  } finally {
    (manager as unknown as { coordination: unknown }).coordination = undefined;
  }
});

test('auto done: a new message clears doneAt and reopens the conversation', async () => {
  const id = await make('revive');
  assert.equal(await manager.autoDoneOldThreads(NOW), 1);
  assert.ok(store.getThread(id)?.doneAt);

  const started = await manager.startTurn(id, { text: 'new work', fromUser: true });
  assert.ok('turnId' in started);
  assert.equal(store.getThread(id)?.doneAt, null);
  await waitUntilIdle(id);
});

test('auto done: scheduler runs the sweep while auto-archive is off and honors null', async () => {
  manager.saveGeneralSettings({ startupPage: 'new-thread', autoArchiveDays: null, autoDoneDays: 5 });
  const id = await make('scheduled');
  const scheduler = new Scheduler(store, manager, new Map([['stub', stubAdapter]]));
  try {
    await scheduler.tick(NOW);
    assert.ok(store.getThread(id)?.doneAt, 'autoDone must not be short-circuited by autoArchiveDays=null');
  } finally {
    scheduler.dispose();
  }

  manager.saveGeneralSettings({ startupPage: 'new-thread', autoArchiveDays: null, autoDoneDays: null });
  const disabled = await make('scheduled-disabled');
  const offScheduler = new Scheduler(store, manager, new Map([['stub', stubAdapter]]));
  try {
    await offScheduler.tick(NOW);
    assert.equal(store.getThread(disabled)?.doneAt, null);
  } finally {
    offScheduler.dispose();
  }
});
