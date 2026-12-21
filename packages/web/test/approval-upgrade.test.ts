import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { approvalUpgradeModes } from '../src/approval';
import { Api } from '../src/api';
import { zh } from '../src/i18n/locales/zh';
import { en } from '../src/i18n/locales/en';
import { ja } from '../src/i18n/locales/ja';

const src = join(import.meta.dirname, '..', 'src');

test('approvalUpgradeModes computes valid upward transitions from thread mode and agent capabilities', () => {
  assert.deepEqual(approvalUpgradeModes('ask', ['ask', 'auto_edit', 'full_access']), ['auto_edit', 'full_access']);
  assert.deepEqual(approvalUpgradeModes('auto_edit', ['ask', 'auto_edit', 'full_access']), ['full_access']);
  assert.deepEqual(approvalUpgradeModes('full_access', ['ask', 'auto_edit', 'full_access']), []);
  assert.deepEqual(approvalUpgradeModes('ask', ['ask', 'full_access']), ['full_access']);
  assert.deepEqual(approvalUpgradeModes('ask', ['ask', 'auto_edit']), ['auto_edit']);
  assert.deepEqual(approvalUpgradeModes('auto_edit', ['ask', 'auto_edit']), []);
  assert.deepEqual(approvalUpgradeModes('ask', []), []);
  assert.deepEqual(approvalUpgradeModes(undefined, ['ask', 'auto_edit', 'full_access']), []);
});

test('Api.decide sends switchPermissionMode via either decision field or third argument and never on cancel', async context => {
  const requests: Array<{ url: string; init: RequestInit }> = [];
  context.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    requests.push({ url, init });
    return new Response(null, { status: 204 });
  });
  const api = new Api('fictional-token', 'https://hub.example.test', 'worker-1');
  await api.decide('ap-1', { optionId: 'allow-once', switchPermissionMode: 'auto_edit' });
  await api.decide('ap-2', { optionId: 'allow-once' }, 'full_access');
  await api.decide('ap-3', { cancel: true }, 'full_access');

  assert.equal(requests[0]!.url, 'https://hub.example.test/api/hosts/worker-1/proxy/approvals/ap-1');
  assert.deepEqual(JSON.parse(String(requests[0]!.init.body)), { optionId: 'allow-once', switchPermissionMode: 'auto_edit' });
  assert.deepEqual(JSON.parse(String(requests[1]!.init.body)), { optionId: 'allow-once', switchPermissionMode: 'full_access' });
  assert.deepEqual(JSON.parse(String(requests[2]!.init.body)), { cancel: true });
});

test('all ActionSheet approval entrypoints pass permissionMode, supportedPermissionModes, and switchPermissionMode', () => {
  for (const rel of ['App.tsx', 'components/ThreadPeek.tsx', 'components/AssistantPanel.tsx']) {
    const code = readFileSync(join(src, rel), 'utf8');
    assert.match(code, /permissionMode=/, `${rel} must pass permissionMode to ActionSheet`);
    assert.match(code, /supportedPermissionModes=/, `${rel} must pass supportedPermissionModes to ActionSheet`);
    assert.match(code, /switchPermissionMode/, `${rel} must forward switchPermissionMode to api.decide`);
  }

  const sheet = readFileSync(join(src, 'components/ActionSheet.tsx'), 'utf8');
  assert.match(sheet, /<Dialog[\s\S]*fullAccessConfirmTitle/, 'full_access upgrade uses in-app Dialog confirmation');
  assert.doesNotMatch(sheet, /\b(?:window\.)?(?:confirm|alert)\(/, 'no native browser confirm/alert');
});

test('approval upgrade i18n keys exist in zh, en, and ja', () => {
  const keys = [
    'sheet.approval.allowAndAutoEdit',
    'sheet.approval.allowAndAutoEditDesc',
    'sheet.approval.allowAndFullAccess',
    'sheet.approval.allowAndFullAccessDesc',
    'sheet.approval.fullAccessConfirmTitle',
    'sheet.approval.fullAccessConfirmMessage',
    'sheet.approval.fullAccessConfirmAction',
  ] as const;
  for (const key of keys) {
    assert.ok(String(zh[key] ?? '').trim().length > 0, `zh missing ${key}`);
    assert.ok(String(en[key] ?? '').trim().length > 0, `en missing ${key}`);
    assert.ok(String(ja[key] ?? '').trim().length > 0, `ja missing ${key}`);
  }
});
