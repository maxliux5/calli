import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Thread } from '../src/api.js';
import { canRequestRelatedReview } from '../src/supervision.js';

let clock = 0;
function thread(over: Partial<Thread>): Thread {
  clock += 1;
  return {
    id: 'child',
    agent: 'claude',
    cwd: '/work/code',
    title: 'child',
    agentSessionId: 'session-1',
    preview: null,
    status: 'idle',
    pinned: false,
    permissionMode: 'auto_edit',
    model: null,
    effort: null,
    archivedAt: null,
    sectionId: null,
    forkedFrom: 'root',
    forkGroup: 'root',
    unread: false,
    terminalActivity: false,
    waiting: false,
    queued: [],
    resumeCommand: null,
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: new Date(Date.UTC(2026, 0, 1) - clock * 1000).toISOString(),
    cwdReal: '/work/code',
    ...over,
  };
}

test('canRequestRelatedReview hides unsupervised side-chat ask branches, like the daemon gate', () => {
  assert.equal(canRequestRelatedReview(thread({ forkKind: 'ask', supervised: false })), false);
  assert.equal(canRequestRelatedReview(thread({ forkKind: 'ask' })), false, 'ask branches default to unsupervised');
});

test('canRequestRelatedReview keeps supervised ask branches and ordinary forks eligible', () => {
  assert.equal(canRequestRelatedReview(thread({ forkKind: 'ask', supervised: true })), true);
  assert.equal(canRequestRelatedReview(thread({ forkKind: 'fork' })), true);
  assert.equal(canRequestRelatedReview(thread({ forkKind: 'handoff' })), true);
});

test('canRequestRelatedReview keeps the other eligibility guards: child, idle, unarchived, not a reviewer', () => {
  assert.equal(canRequestRelatedReview(thread({ forkGroup: null })), false, 'ungrouped thread');
  assert.equal(canRequestRelatedReview(thread({ forkGroup: 'child' })), false, 'the topic root itself');
  assert.equal(canRequestRelatedReview(thread({ status: 'running' })), false, 'a running worker');
  assert.equal(canRequestRelatedReview(thread({ archivedAt: '2026-12-01T00:00:00Z' })), false, 'an archived branch');
  assert.equal(canRequestRelatedReview(thread({ reviewTargetId: 'other-branch' })), false, 'a reviewer thread');
  assert.equal(canRequestRelatedReview(null), false, 'no thread at all');
});
