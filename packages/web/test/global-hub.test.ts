import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { join } from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

registerHooks({
  load(url, context, nextLoad) {
    if (url.endsWith('.css')) return { format: 'module', source: '', shortCircuit: true };
    return nextLoad(url, context);
  },
});

import {
  isManagedByHub,
  isThreadHash,
  normalizeTargetHostId,
  parseHostThreadHash,
  resolveCrossHostJump,
  threadHostHash,
  todoThreadHostLabel,
  viewForHash,
} from '../src/global-hub.js';
import { parseThreadLink } from '../src/extensions/project.js';
import { LarkHubNotice } from '../src/components/LarkHubNotice.js';
const { TodosPage } = await import('../src/components/TodosPage.js');
import type { Api, HostInfo, Todo } from '../src/api.js';

const HOSTS: HostInfo[] = [
  { id: 'devbox', label: 'devbox', target: 'devbox-node', status: 'online', version: '1.0.0' },
  { id: 'calli-mac', label: 'calli-mac', target: 'mac-node', status: 'online', version: '1.0.0' },
];

test('normalizeTargetHostId treats null, empty and local as hub', () => {
  assert.equal(normalizeTargetHostId(undefined), null);
  assert.equal(normalizeTargetHostId(null), null);
  assert.equal(normalizeTargetHostId(''), null);
  assert.equal(normalizeTargetHostId('local'), null);
  assert.equal(normalizeTargetHostId('devbox'), 'devbox');
});

test('resolveCrossHostJump triggers switch between hub and remote hosts', () => {
  // Staying on the same machine needs no jump.
  assert.equal(resolveCrossHostJump(null, undefined), null);
  assert.equal(resolveCrossHostJump(null, null), null);
  assert.equal(resolveCrossHostJump(null, 'local'), null);
  assert.equal(resolveCrossHostJump('devbox', 'devbox'), null);
  assert.equal(resolveCrossHostJump('devbox', undefined), null);

  // Remote thread from hub -> switch to remote host.
  assert.deepEqual(resolveCrossHostJump(null, 'devbox'), { switchTo: 'devbox' });
  // Different remote host -> switch to target host.
  assert.deepEqual(resolveCrossHostJump('calli-mac', 'devbox'), { switchTo: 'devbox' });
  // Hub/local thread from remote host -> switch back to hub.
  assert.deepEqual(resolveCrossHostJump('devbox', null), { switchTo: null });
  assert.deepEqual(resolveCrossHostJump('devbox', 'local'), { switchTo: null });
});

test('threadHostHash and parseHostThreadHash support #/host/<hostId>/thread/<id> and legacy links', () => {
  assert.equal(threadHostHash('t-123', 'devbox'), '#/host/devbox/thread/t-123');
  assert.equal(threadHostHash('t-123', null), '#/thread/t-123');
  assert.equal(threadHostHash('t-123', 'local'), '#/thread/t-123');
  assert.equal(threadHostHash('a/b', 'my host'), '#/host/my%20host/thread/a%2Fb');

  assert.equal(isThreadHash('#/host/devbox/thread/t-123'), true);
  assert.equal(isThreadHash('#/thread/t-123'), true);
  assert.equal(isThreadHash('#/desk'), false);
  assert.equal(viewForHash('#/host/devbox/thread/t-123', true), null);

  assert.deepEqual(parseHostThreadHash('#/host/devbox/thread/t-123'), { machine: 'devbox', id: 't-123' });
  assert.deepEqual(parseHostThreadHash('#/host/local/thread/t-123'), { machine: null, id: 't-123' });
  assert.deepEqual(parseHostThreadHash('#/thread/t-123?machine=calli-mac'), { machine: 'calli-mac', id: 't-123' });
  assert.deepEqual(parseHostThreadHash('#/thread/t-123'), { machine: null, id: 't-123' });
  assert.deepEqual(parseThreadLink('#/host/devbox/thread/t-123'), { machine: 'devbox', id: 't-123' });
  assert.equal(parseHostThreadHash('#/host/devbox'), null);
});

test('todoThreadHostLabel omits hub/local threads and resolves remote labels', () => {
  assert.equal(todoThreadHostLabel({ hostId: null }, HOSTS), null);
  assert.equal(todoThreadHostLabel({ hostId: 'local' }, HOSTS), null);
  assert.equal(todoThreadHostLabel({ hostId: undefined }, HOSTS), null);
  assert.equal(todoThreadHostLabel({ hostId: 'devbox' }, HOSTS), 'devbox');
  assert.equal(todoThreadHostLabel({ hostId: 'unknown-node' }, HOSTS), 'unknown-node');
  assert.equal(todoThreadHostLabel({ hostId: 'devbox', hostLabel: '开发机' }, HOSTS), '开发机');
});

test('isManagedByHub detects node takeover from connection, legacy or push status', () => {
  assert.equal(isManagedByHub(null, null, null), false);
  assert.equal(isManagedByHub({ managedByHub: false }, { managedByHub: false }, { managedByHub: false }), false);
  assert.equal(isManagedByHub({ managedByHub: true }, null, null), true);
  assert.equal(isManagedByHub(null, { managedByHub: true }, null), true);
  assert.equal(isManagedByHub(null, null, { managedByHub: true }), true);
});

test('LarkHubNotice renders managedByHub takeover notice and remote hub banner', () => {
  const managedHtml = renderToStaticMarkup(React.createElement(LarkHubNotice, { managedByHub: true, remoteHostLabel: 'devbox' }));
  assert.match(managedHtml, /data-testid="lark-managed-by-hub"/);
  assert.match(managedHtml, /主控 Hub 统一接管/);
  assert.doesNotMatch(managedHtml, /data-testid="lark-hub-banner"/);

  const remoteHtml = renderToStaticMarkup(React.createElement(LarkHubNotice, { managedByHub: false, remoteHostLabel: 'devbox' }));
  assert.match(remoteHtml, /data-testid="lark-hub-banner"/);
  assert.match(remoteHtml, /主控统一管理/);

  const localHtml = renderToStaticMarkup(React.createElement(LarkHubNotice, { managedByHub: false, remoteHostLabel: null }));
  assert.equal(localHtml, '');
});

test('TodosPage renders neutral short host badge only for remote linked threads', () => {
  const todos: Todo[] = [{
    id: 'todo-1',
    text: '跨机跟进联调',
    done: false,
    parentId: null,
    position: 0,
    createdAt: '2026-12-20T00:00:00Z',
    doneAt: null,
    threads: [
      {
        id: 't-hub',
        agent: 'claude',
        cwd: '/tmp/hub',
        title: '主控分析线程',
        agentSessionId: null,
        status: 'idle',
        pinned: false,
        permissionMode: 'default',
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
        cwdReal: '/tmp/hub',
        createdAt: '2026-12-20T00:00:00Z',
        updatedAt: '2026-12-20T00:00:00Z',
      },
      {
        id: 't-remote',
        hostId: 'devbox',
        agent: 'codex',
        cwd: '/tmp/dev',
        title: '远端修复线程',
        agentSessionId: null,
        status: 'running',
        pinned: false,
        permissionMode: 'default',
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
        cwdReal: '/tmp/dev',
        createdAt: '2026-12-20T00:00:00Z',
        updatedAt: '2026-12-20T00:00:00Z',
      },
    ],
  }];
  const fakeApi = { demo: true, host: null } as unknown as Api;
  const html = renderToStaticMarkup(React.createElement(TodosPage, {
    agents: [],
    hosts: HOSTS,
    personal: null,
    personalError: '',
    onPersonalChange: () => undefined,
    onPersonalRetry: () => undefined,
    api: fakeApi,
    todos,
    threads: [],
    refreshKey: 0,
    onReload: () => undefined,
    onChange: () => undefined,
    onOpenThread: () => undefined,
    onError: () => undefined,
  }));
  assert.match(html, /主控分析线程/);
  assert.match(html, /远端修复线程/);
  assert.equal((html.match(/data-testid="todo-chip-host"/g) ?? []).length, 1);
  assert.match(html, /<span class="todo-chip-host" data-testid="todo-chip-host">devbox<\/span>/);
  assert.match(html, /title="打开「远端修复线程」（devbox）"/);
});

test('App binds LarkUnifiedSettings, AssistantHome, TodosPage, routerThreadId and todos to hubApi', () => {
  const appSrc = readFileSync(join(import.meta.dirname, '..', 'src', 'App.tsx'), 'utf8');
  // hubApi is pinned to host null (reusing api when already on hub or in demo/showcase).
  assert.match(appSrc, /const hubApi = useMemo<Api>\(\(\) => \(hostId === null \|\| demo \|\| showcase\?\.api \? api : new Api\(token\)\)/);
  // Feishu settings, Assistant settings, AssistantHome, TodosPage, ExploreDialog and Pet use hubApi & hubAgents.
  assert.match(appSrc, /<LarkUnifiedSettings api=\{hubApi\} agents=\{hubAgents\} remoteHostLabel=\{hostId \? \(host\?\.label \?\? hostId\) : null\}/);
  assert.match(appSrc, /<AssistantSettingsPage api=\{hubApi\} agents=\{hubAgents\}/);
  assert.match(appSrc, /<AssistantHome[^>]*api=\{hubApi\}[^>]*threads=\{hubThreads\}\s+agents=\{hubAgents\}\s+hosts=\{hosts\}/);
  assert.match(appSrc, /<TodosPage[\s\S]*?api=\{hubApi\}[\s\S]*?threads=\{hubThreads\}[\s\S]*?onOpenThread=\{openThreadById\}/);
  assert.match(appSrc, /<ExploreDialog api=\{hubApi\}/);
  assert.match(appSrc, /<Pet\s+api=\{hubApi\}/);
  assert.match(appSrc, /<PendingDecisionBar api=\{hubApi\}/);
  // routerThreadId, personalSettings and todos fetch via hubApi.
  assert.match(appSrc, /hubApi\.petRouter\(\)/);
  assert.match(appSrc, /hubApi\.personalSettings\(\)/);
  assert.match(appSrc, /hubApi\.todos\(\)/);
  // openThreadById performs cross-host jumps using threadHostHash (#/host/<hostId>/thread/<id>).
  assert.match(appSrc, /const jump = resolveCrossHostJump\(hostId, targetHostId\);/);
  assert.match(appSrc, /threadHostHash\(id, targetHostId\)/);
  assert.match(appSrc, /onHost\?\.\(jump\.switchTo, \{ thread: id \}\);/);
});
