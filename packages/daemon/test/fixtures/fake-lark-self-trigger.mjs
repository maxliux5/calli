#!/usr/bin/env node
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';

const args = process.argv.slice(2);
if (Object.keys(process.env).some(key => key.startsWith('CALLI_'))) {
  console.error('hub credentials must not reach Lark');
  process.exit(1);
}
const config = process.env.FAKE_SELF_TRIGGER_DATA ? JSON.parse(readFileSync(process.env.FAKE_SELF_TRIGGER_DATA, 'utf8')) : {};
if (process.env.FAKE_SELF_TRIGGER_LOG) appendFileSync(process.env.FAKE_SELF_TRIGGER_LOG, `${JSON.stringify(args)}\n`);
const arg = name => args.includes(name) ? args[args.indexOf(name) + 1] : undefined;
const key = args.slice(0, 2).join(' ');
const fail = message => { console.error(`sensitive stderr: ${message}`); process.exit(1); };

if (args[0] === '--help') { console.log('fake readonly lark'); process.exit(0); }
if (key === 'auth status') {
  console.log(JSON.stringify({ ok: true, identities: { user: { available: true, verified: true, openId: config.identity ?? 'ou_test_self' } } }));
  process.exit(0);
}
if (config.fail === key) fail(key);
if (arg('--as') !== 'user') fail('missing user identity');

let data;
if (key === 'im +messages-search') {
  if (arg('--sender') !== (config.identity ?? 'ou_test_self')) fail('wrong sender');
  if (!arg('--start') || arg('--page-size') !== '20' || !args.includes('--no-reactions')) fail('invalid search');
  const identity = config.identity ?? 'ou_test_self';
  const source = args.includes('--page-token') ? config.searchPage2 ?? [] : config.searchMessages ?? [];
  const messages = source.map(message => ({
    ...message,
    sender: { id: identity, ...(message.sender && typeof message.sender === 'object' ? message.sender : {}) },
  }));
  data = { messages, has_more: !args.includes('--page-token') && config.searchHasMore === true, page_token: config.searchPageToken };
} else if (key === 'api GET') {
  const path = args[2] ?? '';
  const match = /^\/open-apis\/im\/v1\/messages\/([^/]+)$/.exec(path);
  if (!match) fail(`unsupported api path: ${path}`);
  const row = config.rawMessagesById?.[match[1]] ?? config.messagesById?.[match[1]];
  data = { items: row ? [row] : [] };
} else if (key === 'im +messages-mget') {
  const ids = (arg('--message-ids') ?? '').split(',').filter(Boolean);
  if (!ids.length) fail('missing message ids');
  const rows = ids.flatMap(id => {
    const row = config.messagesById?.[id] ?? config.messages?.find(message => message.message_id === id);
    return row ? [row] : [];
  });
  data = { messages: rows };
} else if (key === 'im +threads-messages-list') {
  if (config.threadFlag && !args.includes(config.threadFlag)) fail('this CLI version requires another thread flag');
  const id = arg('--thread-id') ?? arg('--thread');
  if (!id || arg('--order') !== 'asc' || !args.includes('--no-reactions')) fail('invalid thread list');
  data = { messages: config.topics?.[id] ?? [] };
} else if (key === 'im +chat-messages-list') {
  const id = arg('--chat-id');
  if (!id || arg('--page-size') !== '10' || arg('--order') !== 'desc' || !args.includes('--no-reactions')) fail('invalid chat list');
  data = { messages: config.recent?.[id] ?? [] };
} else if (key === 'im +messages-resources-download') {
  const messageId = arg('--message-id');
  const fileKey = arg('--file-key');
  const output = arg('--output');
  if (!messageId || !fileKey || arg('--type') !== 'image' || !output) fail('invalid image download');
  const kind = config.images?.[fileKey] ?? 'png';
  if (kind === 'fail') fail('image failed');
  const bytes = kind === 'png' ? Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3])
    : kind === 'jpeg' ? Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3])
      : kind === 'gif' ? Buffer.from('GIF89a-test')
        : kind === 'webp' ? Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBP'), Buffer.from('test')])
          : kind === 'large' ? Buffer.alloc(5 * 1024 * 1024 + 1, 1)
            : Buffer.from('not an image');
  writeFileSync(output, bytes);
  console.log(JSON.stringify({ ok: true }));
  process.exit(0);
} else {
  fail(`unexpected write or unsupported command: ${key}`);
}
console.log(JSON.stringify({ ok: true, data }));
