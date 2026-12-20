import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DaemonExtension, Envelope, ExtensionManifest } from '@calli/extension-api';
import type { StoredEvent } from '../src/events.js';
import { ExtensionHost, type HostSource } from '../src/extension-host.js';
import { Store } from '../src/store.js';

const text = (value: string) => ({ zh: value, en: value, ja: value });
const flush = () => new Promise<void>(resolve => setImmediate(resolve));

test('readonly gate approvals raise or resolve no extension attention notifications', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'calli-extension-attention-'));
  const store = new Store(dir);
  let listener: ((event: StoredEvent) => void) | null = null;
  const source: HostSource = {
    subscribe(next) { listener = next; return () => { listener = null; }; },
    listThreads: () => [],
    threadView: () => { throw new Error('thread.changed is not subscribed'); },
  };
  const manifest: ExtensionManifest = {
    id: 'attention-probe',
    version: '1.0.0',
    apiVersion: 1,
    name: text('attention-probe'),
    description: text('attention test'),
    permissions: ['events.summary'],
    subscribes: ['attention.raised', 'attention.resolved'],
    contributes: { views: [] },
  };
  const got: Envelope[] = [];
  const impl: DaemonExtension = { manifest, notify: envelope => void got.push(envelope) };
  const host = new ExtensionHost({ store: store.extensions, source, catalog: [manifest] });
  host.register(impl);
  host.install(manifest.id, ['events.summary']);
  host.start();
  await flush();
  got.length = 0;

  let seq = 0;
  const emit = (type: StoredEvent['type'], data: Record<string, unknown>) => {
    listener?.({ threadId: 't1', seq: ++seq, turnId: 'turn-1', type, ts: new Date().toISOString(), data });
  };

  try {
    emit('approval.request', { approvalId: 'auto', autoResolved: true });
    emit('approval.resolved', {
      approvalId: 'auto', decision: { optionId: 'allow-once' }, answeredBy: { kind: 'readonly_gate' },
    });
    await flush();
    assert.deepEqual(got.map(e => e.hook), [], 'an already auto-resolved gate request is not attention');

    emit('approval.request', { approvalId: 'human' });
    emit('approval.resolved', {
      approvalId: 'human', decision: { optionId: 'reject-once' }, answeredBy: { kind: 'readonly_gate' },
    });
    await flush();
    assert.deepEqual(got.map(e => e.hook), ['attention.raised'], 'a readonly_gate resolution sends no resolved attention');

    emit('approval.request', { approvalId: 'normal' });
    emit('approval.resolved', { approvalId: 'normal', decision: { optionId: 'allow-once' } });
    await flush();
    assert.deepEqual(got.map(e => e.hook), ['attention.raised', 'attention.raised', 'attention.resolved']);
  } finally {
    host.dispose();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
