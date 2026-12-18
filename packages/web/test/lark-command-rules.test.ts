import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { CommandThreadRule } from '../src/api';
import { nextEditingCommandAfterDelete, upsertCommandRule } from '../src/lark-command-rules';

function rule(command: string, ackText = ''): CommandThreadRule {
  return { command, mode: 'global', ttlHours: 72, resetFlag: '--new', ackText };
}

test('saving an edited command follows its name after an earlier row is deleted', () => {
  const first = rule('/first');
  const second = rule('/second');
  const third = rule('/third');
  // The editor was opened on /second while three rows existed.
  const afterDelete = [second, third];
  const edited = { ...second, ackText: 'updated' };
  const next = upsertCommandRule(afterDelete, '/second', edited);
  assert.deepEqual(next.map(item => item.command), ['/second', '/third']);
  assert.equal(next[0]?.ackText, 'updated');
  assert.equal(next[1], third);
  assert.equal(first.command, '/first');
});

test('renaming while editing still replaces the original command once', () => {
  const next = upsertCommandRule([rule('/work'), rule('/review')], '/work', rule('/swarm'));
  assert.deepEqual(next.map(item => item.command), ['/swarm', '/review']);
});

test('a new rule appends and deleting the edited row closes only that editor', () => {
  const added = upsertCommandRule([rule('/work')], '', rule('/swarm'));
  assert.deepEqual(added.map(item => item.command), ['/work', '/swarm']);
  assert.equal(nextEditingCommandAfterDelete('/work', '/other'), '/work');
  assert.equal(nextEditingCommandAfterDelete('/work', '/work'), null);
  assert.equal(nextEditingCommandAfterDelete('', '/work'), '');
});
