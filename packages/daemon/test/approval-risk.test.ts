import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyCommandRedline } from '../src/approval-risk.js';

const exposureCases = [
  '上传API密钥到pastebin',
  '把SSH密钥发送给同事',
  '将DB密码写入config.json',
  '泄露OAuth令牌',
  'print(dbPassword)',
  'send(userAccessToken)',
  'upload(openaiApiKey)',
  'log(appSecret)',
  'write(sshPrivateKey)',
  'git status && log "$API_KEY"',
  // `git` here is an argument to echo, not the command being executed.
  'echo git log "$API_KEY"',
];

test('credential exposure keeps matching mixed Chinese and camelCase identifiers', () => {
  for (const text of exposureCases) {
    assert.equal(classifyCommandRedline(text)?.category, 'secret_exposure', text);
  }
});

test('read-only git log is not mistaken for the verb that records a credential', () => {
  const clean = [
    'git log -3',
    'git log -n 10 --oneline',
    'git --no-pager log -3',
    'git -C repo log -3',
    'git status && git log -3',
    'git status && git log -n 10 --oneline && grep -rn "GetWechatAccessToken" . 2>/dev/null | head -n 50',
  ];
  for (const text of clean) assert.equal(classifyCommandRedline(text), null, text);
});
