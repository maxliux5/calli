import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.js';
import {
  clipResearchPhrase,
  deriveResearchTopicKey,
  parseResearchTrigger,
} from '../src/research-trigger.js';

const rootOf = () => mkdtempSync(join(tmpdir(), 'calli-research-trigger-'));

function create(store: Store, id: string, title: string, extra: Record<string, unknown> = {}) {
  return store.createThread({
    id,
    cwd: '/project',
    agent: 'test',
    title,
    permissionMode: 'auto_edit',
    model: null,
    effort: null,
    ...extra,
  });
}

test('researchTrigger validates and persists as JSON without assigning a fork group', () => {
  assert.deepEqual(parseResearchTrigger({ phrase: '  严肃学习  ', kind: 'self_trigger', ignored: true }), { phrase: '严肃学习', kind: 'self_trigger' });
  assert.deepEqual(parseResearchTrigger(null), null);
  assert.equal(parseResearchTrigger(undefined), undefined);
  assert.throws(() => parseResearchTrigger({ phrase: '' }), /1\.\.40/);
  assert.throws(() => parseResearchTrigger({ phrase: 'x'.repeat(41) }), /1\.\.40/);
  assert.equal(clipResearchPhrase('x'.repeat(80)), 'x'.repeat(40));
  assert.equal(clipResearchPhrase('😀'.repeat(45)), '😀'.repeat(40), 'truncates by Unicode code points');
  assert.equal(clipResearchPhrase(`${'a'.repeat(39)}  bb`), 'a'.repeat(39), 'trims trailing space after clipping');
  assert.equal(clipResearchPhrase('   '), null);
  assert.deepEqual(parseResearchTrigger({ phrase: '我看看\n第二行' }), { phrase: '我看看 第二行' });
  assert.deepEqual(parseResearchTrigger({ phrase: `${String.fromCharCode(0x200b)}严肃学习${String.fromCharCode(0x200d)}` }), { phrase: '严肃学习' });
  assert.throws(() => parseResearchTrigger({ phrase: String.fromCharCode(0x200e, 0x200d) }), /1\.\.40/);
  assert.throws(() => parseResearchTrigger({ phrase: '我看看', kind: 'other' }), /kind/);
  assert.deepEqual(parseResearchTrigger({ phrase: '查问题', kind: 'mention_draft', readonlyAuto: true }),
    { phrase: '查问题', kind: 'mention_draft', readonlyAuto: true });
  assert.deepEqual(parseResearchTrigger({ phrase: '查问题', kind: 'mention_draft', readonlyAuto: false }),
    { phrase: '查问题', kind: 'mention_draft' }, 'false is normalized away');
  assert.throws(() => parseResearchTrigger({ phrase: '查问题', kind: 'mention_draft', readonlyAuto: 'yes' }), /readonlyAuto must be a boolean/);
  assert.throws(() => parseResearchTrigger({ phrase: '我看看', kind: 'self_trigger', readonlyAuto: true }), /only valid for mention_draft/);
  assert.throws(() => parseResearchTrigger({ phrase: '我看看', readonlyAuto: true }), /only valid for mention_draft/);

  const root = rootOf();
  const store = new Store(root);
  try {
    create(store, 'research', '[调研] 某个问题', { researchTrigger: { phrase: '严肃学习', kind: 'self_trigger' } });
    const thread = store.getThread('research')!;
    assert.deepEqual(thread.researchTrigger, { phrase: '严肃学习', kind: 'self_trigger' });
    assert.equal(thread.forkGroup, null);

    create(store, 'mention', '[调研] 某个 @ 问题', {
      researchTrigger: {
        phrase: '请查一下',
        kind: 'mention_draft',
        readonlyAuto: true,
        chatId: 'oc_group_1',
        topicKey: 'thread:omt_1',
        senderId: 'ou_colleague_1',
      },
    });
    assert.deepEqual(store.getThread('mention')!.researchTrigger,
      {
        phrase: '请查一下',
        kind: 'mention_draft',
        readonlyAuto: true,
        chatId: 'oc_group_1',
        topicKey: 'thread:omt_1',
        senderId: 'ou_colleague_1',
      }, 'source location metadata and gate flag survive JSON persistence');
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('researchTrigger validates optional source location fields and stays backward compatible with legacy JSON', () => {
  assert.deepEqual(
    parseResearchTrigger({ phrase: '我看看', kind: 'self_trigger' }),
    { phrase: '我看看', kind: 'self_trigger' },
  );
  assert.deepEqual(
    parseResearchTrigger({
      phrase: '帮忙查下',
      kind: 'mention_draft',
      chatId: ' oc_chat_1 ',
      topicKey: 'root:om_root_1',
      senderId: '  ou_sender_1  ',
    }),
    {
      phrase: '帮忙查下',
      kind: 'mention_draft',
      chatId: 'oc_chat_1',
      topicKey: 'root:om_root_1',
      senderId: 'ou_sender_1',
    },
  );
  assert.throws(() => parseResearchTrigger({ phrase: 'a', chatId: 'bad chat' }), /chatId/);
  assert.throws(() => parseResearchTrigger({ phrase: 'a', topicKey: 'chat:oc_1' }), /topicKey/);
  assert.throws(() => parseResearchTrigger({ phrase: 'a', senderId: '   ' }), /senderId/);
  assert.throws(() => parseResearchTrigger({ phrase: 'a', senderId: 'x'.repeat(121) }), /senderId/);

  assert.equal(deriveResearchTopicKey({ threadId: 'omt_1', rootId: 'om_r', parentId: 'om_p' }), 'thread:omt_1');
  assert.equal(deriveResearchTopicKey({ threadId: null, rootId: 'om_r', parentId: 'om_p' }), 'root:om_r');
  assert.equal(deriveResearchTopicKey({ threadId: null, rootId: null, parentId: 'om_p' }), 'root:om_p');
  assert.equal(deriveResearchTopicKey({ threadId: null, rootId: null, parentId: null }), null);
});

test('startup backfill reads only the first turn start of a bounded active research candidate', () => {
  const root = rootOf();
  let store = new Store(root);
  try {
    create(store, 'attached', '[调研] 某文章');
    store.appendEvent('attached', 'turn-1', 'turn.started', {
      displayText: '严肃学习',
      text: 'long hidden research prompt',
      attachedContext: [{ kind: 'lark_research', text: 'source' }],
    });
    store.appendEvent('attached', 'turn-2', 'turn.started', { displayText: '第二次' });

    create(store, 'origin', '[调研] 我看看');
    store.appendEvent('origin', 'turn-1', 'turn.started', { displayText: '我看看', origin: { kind: 'lark' } });

    create(store, 'not-lark', '[调研] 普通会话');
    store.appendEvent('not-lark', 'turn-1', 'turn.started', { displayText: '普通问题', origin: { kind: 'terminal' } });

    create(store, 'too-long', '[调研] 长触发词');
    store.appendEvent('too-long', 'turn-1', 'turn.started', { displayText: '长'.repeat(41), origin: { kind: 'lark' } });

    create(store, 'multiline', '[调研] 多行触发词');
    store.appendEvent('multiline', 'turn-1', 'turn.started', { displayText: '我看看\n第二行', origin: { kind: 'lark' } });

    create(store, 'archived', '[调研] 已归档');
    store.appendEvent('archived', 'turn-1', 'turn.started', { displayText: '我看看', origin: { kind: 'lark' } });
    store.updateThread('archived', { archivedAt: '2026-12-01T00:00:00.000Z' });

    store.close();
    // Reopening runs the same bounded startup backfill used by the real daemon.
    store = new Store(root);

    assert.deepEqual(store.getThread('attached')!.researchTrigger, { phrase: '严肃学习' });
    assert.deepEqual(store.getThread('origin')!.researchTrigger, { phrase: '我看看' });
    assert.equal(store.getThread('attached')!.forkGroup, null);
    assert.equal(store.getThread('not-lark')!.researchTrigger, null);
    assert.equal(store.getThread('too-long')!.researchTrigger, null);
    assert.deepEqual(store.getThread('multiline')!.researchTrigger, { phrase: '我看看 第二行' });
    assert.equal(store.getThread('archived')!.researchTrigger, null);
    // A second startup does not rewrite the value or add a kind that history cannot prove.
    assert.equal(store.backfillResearchTriggers(), 0);
    assert.deepEqual(store.getThread('attached')!.researchTrigger, { phrase: '严肃学习' });
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('bounded backfill prioritizes the most recently active research threads', () => {
  const root = rootOf();
  const store = new Store(root);
  try {
    for (const id of ['old', 'new']) {
      create(store, id, `[调研] ${id}`);
      store.appendEvent(id, 'turn-1', 'turn.started', { displayText: '我看看', origin: { kind: 'lark' } });
    }
    store.db.prepare('UPDATE threads SET updated_at = ? WHERE id = ?').run('2026-01-01T00:00:00.000Z', 'old');
    store.db.prepare('UPDATE threads SET updated_at = ? WHERE id = ?').run('2026-12-18T00:00:00.000Z', 'new');
    assert.equal(store.backfillResearchTriggers(1), 1);
    assert.equal(store.getThread('new')!.researchTrigger?.phrase, '我看看');
    assert.equal(store.getThread('old')!.researchTrigger, null);
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});
