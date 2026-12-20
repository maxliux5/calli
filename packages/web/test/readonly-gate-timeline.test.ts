import test from 'node:test';
import assert from 'node:assert/strict';
import { buildTimeline, type ApprovalItem, type Item } from '../src/timeline';

function collectApprovals(items: readonly Item[], out: ApprovalItem[] = []): ApprovalItem[] {
  for (const item of items) {
    if (item.kind === 'approval') out.push(item);
    else if (item.kind === 'work') collectApprovals(item.entries as Item[], out);
  }
  return out;
}

function timelineWithAttribution(answeredBy: unknown, decision: Record<string, unknown> = { optionId: 'allow-once' }) {
  const rows = [
    { type: 'turn.started', data: { text: '调研' } },
    {
      type: 'approval.request',
      data: {
        approvalId: 'ap-1', title: 'Run command',
        options: [{ optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' }],
        toolCall: { rawInput: { command: 'git status' } },
      },
    },
    { type: 'approval.resolved', data: { approvalId: 'ap-1', decision, answeredBy } },
    { type: 'turn.done', data: { stopReason: 'end_turn' } },
  ];
  const events = rows.map((row, index) => ({
    threadId: 'th', seq: index + 1, turnId: 't1', ts: '', ...row,
  })) as any;
  return collectApprovals(buildTimeline(events).items);
}

test('readonly_gate attribution survives timeline parsing for allow and reject decisions', () => {
  const allowed = timelineWithAttribution({ kind: 'readonly_gate', reason: '只读 git status' });
  assert.equal(allowed.length, 1);
  assert.equal(allowed[0]!.answeredBy?.kind, 'readonly_gate');
  assert.equal(allowed[0]!.answeredBy?.reason, '只读 git status');

  const rejected = timelineWithAttribution(
    { kind: 'readonly_gate', reason: 'rm 会修改文件' },
    { optionId: 'reject-once' },
  );
  assert.equal(rejected[0]!.answeredBy?.kind, 'readonly_gate');
  assert.equal(rejected[0]!.answeredBy?.reason, 'rm 会修改文件');
});

test('readonly_gate reason is trimmed and malformed attribution is ignored', () => {
  const trimmed = timelineWithAttribution({ kind: 'readonly_gate', reason: '  只读命令  ' });
  assert.equal(trimmed[0]!.answeredBy?.reason, '只读命令');

  const malformed = timelineWithAttribution({ kind: 'readonly_gate', reason: 42 });
  assert.deepEqual(malformed[0]!.answeredBy, { kind: 'readonly_gate' });

  const unknown = timelineWithAttribution({ kind: 'someone_else', reason: 'x' });
  assert.equal(unknown[0]!.answeredBy, undefined);
});

test('supervisor attribution remains backward compatible', () => {
  const rows = timelineWithAttribution({ kind: 'supervisor', threadId: 'root', title: '主线', reason: '代批' });
  assert.deepEqual(rows[0]!.answeredBy, { kind: 'supervisor', threadId: 'root', title: '主线', reason: '代批' });
});
