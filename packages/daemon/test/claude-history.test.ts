import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { claudeForkPoints, claudeLastDialogueTimestamp, readClaudeLastDialogueTimestamp } from '../src/adapters/claude-history.js';
import { ClaudeAcpAdapter } from '../src/adapters/claude.js';
import { AcpAdapter } from '../src/adapters/acp.js';

const lines = (...entries: Array<Record<string, unknown>>) => entries.map((entry) => JSON.stringify(entry)).join('\n') + '\n';
const user = (uuid: string, parentUuid: string | null, content: unknown, extra: Record<string, unknown> = {}) => ({ type: 'user', uuid, parentUuid, message: { role: 'user', content }, ...extra });
const said = (uuid: string, parentUuid: string, id: string, ...content: Array<Record<string, unknown>>) => ({ type: 'assistant', uuid, parentUuid, message: { id, role: 'assistant', content } });
const text = (value: string) => ({ type: 'text', text: value });

test('claudeForkPoints: a turn is a user message, and a copy stops at the last thing said in it', () => {
  const points = claudeForkPoints(lines(
    user('u1', null, 'first'),
    said('a1', 'u1', 'msg_1', { type: 'thinking', thinking: 'hm' }),
    said('a2', 'u1', 'msg_1', { type: 'tool_use', id: 't1', name: 'Read', input: {} }),
    user('r1', 'a2', [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }]),
    said('a3', 'r1', 'msg_2', text('done')),
    user('u2', 'a3', [text('second')]),
    said('a4', 'u2', 'msg_3', { type: 'tool_use', id: 't2', name: 'Read', input: {} }),
  ));
  // The second turn so far only called a tool: no place to stop yet.
  assert.deepEqual(points, [{ text: 'first', forkRef: 'msg_2' }, { text: 'second' }]);
});

test('claudeForkPoints: what the user did not say is no turn', () => {
  const points = claudeForkPoints(lines(
    user('u1', null, 'first'),
    said('a1', 'u1', 'msg_1', text('one')),
    user('m1', 'a1', [text('[Image: original 10x10]')], { isMeta: true }),
    user('n1', 'm1', '<task-notification>stopped</task-notification>', { origin: { kind: 'task-notification' } }),
    user('i1', 'n1', [text('[Request interrupted by user]')]),
    user('u2', 'i1', 'second'),
    said('a2', 'u2', 'msg_2', text('two')),
    // A scheduled prompt is delivered to the model like any other.
    user('u3', 'a2', 'third', { origin: { kind: 'task-notification', subkind: 'routine' } }),
    { type: 'user', uuid: 's1', parentUuid: 'a2', isSidechain: true, message: { role: 'user', content: 'a subagent task' } },
  ));
  assert.deepEqual(points.map((p) => p.text), ['first', 'second', 'third']);
});

test('claudeForkPoints: every turn is there after a compaction, even when its boundary names a message the file lacks', () => {
  const points = claudeForkPoints(lines(
    user('u1', null, 'before'),
    said('a1', 'u1', 'msg_1', text('answer')),
    { type: 'system', subtype: 'compact_boundary', uuid: 'b1', parentUuid: null, logicalParentUuid: 'never-written' },
    user('s1', 'b1', 'This session is being continued from a previous conversation', { isCompactSummary: true }),
    user('u2', 's1', 'after'),
    said('a2', 'u2', 'msg_2', text('answer')),
  ));
  assert.deepEqual(points, [{ text: 'before', forkRef: 'msg_1' }, { text: 'after', forkRef: 'msg_2' }]);

  // When the boundary does name a message that is there, that is the one it followed.
  const named = claudeForkPoints(lines(
    user('u1', null, 'before'),
    said('a1', 'u1', 'msg_1', text('answer')),
    said('a1b', 'a1', 'msg_9', text('a branch the boundary does not follow')),
    { type: 'system', subtype: 'compact_boundary', uuid: 'b1', parentUuid: null, logicalParentUuid: 'a1' },
    user('u2', 'b1', 'after'),
  ));
  assert.deepEqual(named.map((p) => p.text), ['before', 'after']);
  assert.equal(named[0].forkRef, 'msg_1');
});

test('claudeForkPoints: a branch that was rewound away is not part of the conversation', () => {
  const points = claudeForkPoints(lines(
    user('u1', null, 'first'),
    said('a1', 'u1', 'msg_1', text('one')),
    user('x1', 'a1', 'asked, then rewound'),
    said('x2', 'x1', 'msg_x', text('discarded')),
    user('u2', 'a1', 'asked again'),
    said('a2', 'u2', 'msg_2', text('two')),
  ));
  assert.deepEqual(points.map((p) => p.text), ['first', 'asked again']);
});

test('claudeForkPoints: damaged lines are skipped, and an empty file has no turns', () => {
  assert.deepEqual(claudeForkPoints(''), []);
  assert.deepEqual(claudeForkPoints('not json\n' + lines(user('u1', null, 'only'))), [{ text: 'only' }]);
});

test('claudeLastDialogueTimestamp: trailing metadata and sidechains do not move the conversation time', () => {
  const text = lines(
    { type: 'user', timestamp: '2026-12-01T08:00:00.000Z', message: { content: 'old' } },
    { type: 'assistant', timestamp: '2026-12-02T08:00:00.000Z', isSidechain: true, message: { content: [] } },
    { type: 'assistant', timestamp: '2026-12-03T08:00:00.000Z', message: { content: [] } },
    { type: 'user', timestamp: 'not-a-date', message: { content: 'bad clock' } },
    { type: 'cost-state', cost: 1.2 },
    { type: 'last-prompt', prompt: 'old prompt' },
    { type: 'mode', mode: 'auto' },
    { type: 'custom-title', customTitle: 'renamed' },
    { type: 'api-request', timestamp: '2026-12-04T08:00:00.000Z' },
    { type: 'progress', timestamp: '2026-12-05T08:00:00.000Z' },
    { type: 'system', timestamp: '2026-12-06T08:00:00.000Z' },
  ) + 'torn-half-line';
  assert.equal(claudeLastDialogueTimestamp(text), '2026-12-03T08:00:00.000Z');
  assert.equal(claudeLastDialogueTimestamp(lines({ type: 'cost-state' }, { type: 'system', timestamp: '2026-12-06T08:00:00.000Z' })), null);
  assert.equal(claudeLastDialogueTimestamp(''), null);
});

test('claudeLastDialogueTimestamp: meta entries are skipped and timestamps normalize to UTC', () => {
  const text = lines(
    { type: 'user', timestamp: '2026-12-01T08:00:00Z', message: { content: 'old' } },
    { type: 'assistant', timestamp: '2026-12-03T16:00:00+08:00', message: { content: [] } },
    { type: 'assistant', timestamp: '2026-12-05T08:00:00.000Z', isMeta: true, message: { content: [] } },
  );
  assert.equal(claudeLastDialogueTimestamp(text), '2026-12-03T08:00:00.000Z');
});

test('readClaudeLastDialogueTimestamp expands a 64 KiB tail to 256 KiB, and never reads beyond that', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'calli-claude-tail-'));
  try {
    const path = join(dir, 'session.jsonl');
    const dialogue = JSON.stringify({ type: 'assistant', timestamp: '2026-11-20T08:00:00.000Z' }) + '\n';
    // One large metadata record also makes the first 64 KiB read begin in the middle of a line.
    await writeFile(path, dialogue + JSON.stringify({ type: 'cost-state', blob: 'x'.repeat(100_000) }) + '\n');
    assert.equal(await readClaudeLastDialogueTimestamp(path), '2026-11-20T08:00:00.000Z', 'the 256 KiB read reaches the dialogue');

    await writeFile(path, dialogue + JSON.stringify({ type: 'cost-state', blob: 'x'.repeat(300_000) }) + '\n');
    assert.equal(await readClaudeLastDialogueTimestamp(path), null, 'a log with over 256 KiB of trailing metadata is not read in full');
    assert.equal(await readClaudeLastDialogueTimestamp(join(dir, 'missing.jsonl')), null);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('ClaudeAcpAdapter.listSessions replaces fake mtimes with transcript dialogue times and re-sorts', async () => {
  const configDir = await mkdtemp(join(tmpdir(), 'calli-claude-config-'));
  const original = AcpAdapter.prototype.listSessions;
  try {
    const project = join(configDir, 'projects', '-tmp-work');
    await mkdir(project, { recursive: true });
    await writeFile(join(project, 's1.jsonl'), lines(
      { type: 'user', timestamp: '2026-12-01T08:00:00.000Z' },
      { type: 'cost-state', refreshed: true },
    ));
    await writeFile(join(project, 's2.jsonl'), lines(
      { type: 'assistant', timestamp: '2026-12-10T08:00:00.000Z' },
      { type: 'mode', mode: 'auto' },
    ));
    AcpAdapter.prototype.listSessions = async () => [
      { id: 's1', cwd: '/tmp/work', title: 'old conversation', updatedAt: '2026-12-20T08:00:00.000Z' },
      { id: 's2', cwd: '/tmp/work', title: 'newer conversation', updatedAt: '2026-12-19T08:00:00.000Z' },
      { id: 's3', cwd: '/tmp/work', title: 'no transcript yet', updatedAt: '2026-11-30T08:00:00.000Z' },
    ];
    const adapter = new ClaudeAcpAdapter(['unused'], { CLAUDE_CONFIG_DIR: configDir });
    const sessions = await adapter.listSessions();
    assert.deepEqual(sessions.map((s) => s.id), ['s2', 's1', 's3']);
    assert.equal(sessions.find((s) => s.id === 's1')?.updatedAt, '2026-12-01T08:00:00.000Z');
    assert.equal(sessions.find((s) => s.id === 's2')?.updatedAt, '2026-12-10T08:00:00.000Z');
    assert.equal(sessions.find((s) => s.id === 's3')?.updatedAt, '2026-11-30T08:00:00.000Z');
  } finally {
    AcpAdapter.prototype.listSessions = original;
    await rm(configDir, { recursive: true, force: true });
  }
});
