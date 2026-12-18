import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import {
  attachCardTicket,
  createOwnerCardUrlSigner,
  CARD_TICKET_TTL_S,
  isAuthorizedBearer,
  isShortSessionToken,
  makeCardLinkTicket,
  makeShortSessionToken,
  SHORT_SESSION_TTL_S,
  verifyCardLinkTicket,
  verifyShortSessionToken,
} from '../src/card-auth.js';
import { createHttpServer, createTicketRateLimiter, TICKET_RATE_LIMIT_MAX_KEYS } from '../src/http.js';
import { PushService } from '../src/push.js';
import { Store } from '../src/store.js';
import type { ThreadManager } from '../src/threads.js';

const SECRET = 'card-auth-master-token';
const NOW = Date.UTC(2026, 11, 18, 8, 0, 0);
const BASE = 'https://calli.example';

function hashParam(url: string, name: string): string | null {
  const hash = new URL(url).hash.slice(1);
  const at = hash.indexOf('?');
  return new URLSearchParams(at >= 0 ? hash.slice(at + 1) : '').get(name);
}

test('card tickets are domain-separated, expiring, tamper-evident and invalidated by rotation', () => {
  const ticket = makeCardLinkTicket(SECRET, NOW);
  assert.match(ticket, /^ct1\.\d+\.[0-9a-f]{64}$/);
  assert.equal(verifyCardLinkTicket(SECRET, ticket, NOW + 1000).ok, true);
  assert.equal(verifyCardLinkTicket(SECRET, ticket, NOW + CARD_TICKET_TTL_S * 1000).ok, false);
  assert.deepEqual(verifyCardLinkTicket(SECRET, ticket, NOW + CARD_TICKET_TTL_S * 1000), { ok: false, reason: 'ticket_expired' });

  const tampered = `${ticket.slice(0, -1)}${ticket.endsWith('0') ? '1' : '0'}`;
  assert.deepEqual(verifyCardLinkTicket(SECRET, tampered, NOW), { ok: false, reason: 'invalid_ticket' });
  assert.deepEqual(verifyCardLinkTicket('rotated-master-token', ticket, NOW), { ok: false, reason: 'invalid_ticket' });
  assert.deepEqual(verifyCardLinkTicket(SECRET, 'ct1.garbage', NOW), { ok: false, reason: 'invalid_ticket' });

  const session = makeShortSessionToken(SECRET, NOW);
  assert.match(session.token, /^cs1\.\d+\.[0-9a-f]{64}$/);
  assert.equal(session.expiresAt, new Date((Math.floor(NOW / 1000) + SHORT_SESSION_TTL_S) * 1000).toISOString());
  assert.equal(verifyShortSessionToken(SECRET, session.token, NOW + 1000), true);
  assert.equal(verifyShortSessionToken(SECRET, session.token, NOW + SHORT_SESSION_TTL_S * 1000), false);
  assert.equal(verifyShortSessionToken('rotated-master-token', session.token, NOW), false);
  assert.equal(isShortSessionToken(session.token), true);
  assert.equal(isShortSessionToken(SECRET), false);
});

test('bearer authorization accepts the master token or a valid short session only', () => {
  const session = makeShortSessionToken(SECRET, NOW).token;
  const expired = makeShortSessionToken(SECRET, NOW, -1).token;
  assert.equal(isAuthorizedBearer(SECRET, SECRET, NOW), true);
  assert.equal(isAuthorizedBearer(`${SECRET}-wrong`, SECRET, NOW), false);
  assert.equal(isAuthorizedBearer(undefined, SECRET, NOW), false);
  assert.equal(isAuthorizedBearer(session, SECRET, NOW + 1000), true);
  assert.equal(isAuthorizedBearer(session, SECRET, NOW + SHORT_SESSION_TTL_S * 1000), false);
  assert.equal(isAuthorizedBearer(expired, SECRET, NOW), false);
  assert.equal(isAuthorizedBearer(expired, SECRET, NOW + 2000), false);
  assert.equal(isAuthorizedBearer(session, 'rotated-master-token', NOW), false);
});

test('attachCardTicket preserves routes and machine queries, replaces auth and rejects other origins', () => {
  const ticket = makeCardLinkTicket(SECRET, NOW);
  const thread = attachCardTicket(`${BASE}/#/thread/thread-1`, BASE, ticket);
  assert.equal(hashParam(thread, 'auth'), ticket);
  assert.match(thread, /^https:\/\/calli\.example\/#\/thread\/thread-1\?auth=ct1\./);

  const machine = attachCardTicket(`${BASE}/#/thread/thread-1?machine=devbox`, BASE, ticket);
  assert.equal(hashParam(machine, 'machine'), 'devbox');
  assert.equal(hashParam(machine, 'auth'), ticket);

  const root = attachCardTicket(BASE, BASE, ticket);
  assert.match(root, /\/#\/\?auth=ct1\./);

  const replaced = attachCardTicket(thread, BASE, makeCardLinkTicket(SECRET, NOW + 1000));
  assert.equal(new URL(replaced).hash.match(/auth=/g)?.length, 1);
  assert.notEqual(hashParam(replaced, 'auth'), ticket);

  for (const external of [
    'https://evil.example/#/thread/thread-1',
    'http://calli.example/#/thread/thread-1',
    `${BASE}:8443/#/thread/thread-1`,
    'javascript:alert(1)',
    '',
  ]) {
    assert.equal(attachCardTicket(external, BASE, ticket), external, external);
  }
  assert.equal(attachCardTicket(`${BASE}/#/thread/thread-1`, 'not a base', ticket), `${BASE}/#/thread/thread-1`);

  const signer = createOwnerCardUrlSigner(SECRET, () => NOW);
  assert.match(signer(`${BASE}/#/desk`, BASE), /auth=ct1\./);
  assert.equal(signer('https://evil.example/#/desk', BASE), 'https://evil.example/#/desk');
  assert.equal(createOwnerCardUrlSigner('', () => NOW)(`${BASE}/#/desk`, BASE), `${BASE}/#/desk`);
});

async function authServer(token = SECRET, trusted = false) {
  const manager = { listThreads: () => [] as unknown[] };
  const server = createHttpServer({
    manager: manager as unknown as ThreadManager,
    token,
    trusted,
    webDir: null,
    version: 'test',
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    base,
    close: () => new Promise<void>((resolve, reject) => server.close(err => err ? reject(err) : resolve())),
  };
}

test('POST /api/auth/ticket exchanges a valid ticket for only a short session and authorizes API calls', async () => {
  const server = await authServer();
  try {
    const ticket = makeCardLinkTicket(SECRET, Date.now());
    const response = await fetch(`${server.base}/api/auth/ticket`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ticket }),
    });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    const body = await response.json() as { token: string; expiresAt: string };
    assert.match(body.token, /^cs1\./);
    assert.equal(JSON.stringify(body).includes(SECRET), false);
    assert.ok(Number.isFinite(Date.parse(body.expiresAt)));

    const threads = await fetch(`${server.base}/api/threads`, { headers: { Authorization: `Bearer ${body.token}` } });
    assert.equal(threads.status, 200);
    const expired = makeShortSessionToken(SECRET, Date.now(), -1).token;
    const denied = await fetch(`${server.base}/api/threads`, { headers: { Authorization: `Bearer ${expired}` } });
    assert.equal(denied.status, 401);
  } finally {
    await server.close();
  }
});

test('POST /api/auth/ticket distinguishes expired and invalid tickets', async () => {
  const server = await authServer();
  try {
    for (const [ticket, error] of [
      [makeCardLinkTicket(SECRET, Date.now(), -1), 'ticket_expired'],
      ['ct1.1.not-a-signature', 'invalid_ticket'],
    ] as const) {
      const response = await fetch(`${server.base}/api/auth/ticket`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ticket }),
      });
      assert.equal(response.status, 401);
      assert.equal(response.headers.get('cache-control'), 'no-store');
      assert.deepEqual(await response.json(), { error });
    }
  } finally {
    await server.close();
  }
});

test('POST /api/auth/ticket rate limits an address after 30 attempts per minute', async () => {
  const server = await authServer();
  try {
    const attempts = await Promise.all(Array.from({ length: 31 }, () => fetch(`${server.base}/api/auth/ticket`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ticket: 'invalid' }),
    })));
    assert.equal(attempts.filter(response => response.status === 401).length, 30);
    assert.equal(attempts.filter(response => response.status === 429).length, 1);
    const limited = attempts.find(response => response.status === 429)!;
    assert.equal(limited.headers.get('cache-control'), 'no-store');
  } finally {
    await server.close();
  }
});

test('ticket rate limiter sweeps expired keys and evicts oldest entries at its hard cap', () => {
  const limiter = createTicketRateLimiter();
  for (let i = 0; i < TICKET_RATE_LIMIT_MAX_KEYS + 100; i++) limiter.hit(`address-${i}`, NOW);
  assert.equal(limiter.size, TICKET_RATE_LIMIT_MAX_KEYS);

  const expiring = createTicketRateLimiter(8);
  expiring.hit('a', NOW);
  expiring.hit('b', NOW + 1000);
  assert.equal(expiring.size, 2);
  expiring.hit('c', NOW + 61_000);
  assert.equal(expiring.size, 1, 'both expired windows are swept before inserting c');
});

test('ticket exchange is unavailable on trusted local or tokenless servers', async () => {
  const trusted = await authServer(SECRET, true);
  const tokenless = await authServer('');
  try {
    for (const server of [trusted, tokenless]) {
      const response = await fetch(`${server.base}/api/auth/ticket`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ticket: makeCardLinkTicket(SECRET) }),
      });
      assert.equal(response.status, 404);
      assert.deepEqual(await response.json(), { error: 'ticket_unavailable' });
    }
  } finally {
    await trusted.close();
    await tokenless.close();
  }
});

test('PushService signs owner private cards but never group-topic cards', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'calli-card-push-'));
  const store = new Store(dir);
  const manager = {
    subscribe: () => () => undefined,
    topicSupervision: { attachPush: () => undefined, detachPush: () => undefined },
  } as unknown as ThreadManager;
  const signer = createOwnerCardUrlSigner(SECRET, () => NOW);
  const push = new PushService(store, manager, { signOwnerUrl: signer });
  store.saveHubSetting('push', { baseUrl: BASE, recipient: 'ou_owner', enabled: true, appId: 'app_test' });

  const replies: Array<{ card: string; inThread: boolean }> = [];
  const directCards: string[] = [];
  const updatedCards: string[] = [];
  const client = {
    replyMessage: async (_messageId: string, _type: string, content: string, _key: string, inThread: boolean) => {
      replies.push({ card: content, inThread });
      return { messageId: 'om_reply', chatId: 'oc_chat' };
    },
    sendMessage: async (_receiveType: string, _recipient: string, _type: string, content: string) => {
      directCards.push(content);
      return { messageId: 'om_direct', chatId: 'oc_owner' };
    },
    updateCard: async (_messageId: string, content: string) => { updatedCards.push(content); },
  };
  (push as unknown as { ensureNativeClient: () => unknown }).ensureNativeClient = () => client;
  (push as unknown as { isNativeMode: () => boolean }).isNativeMode = () => true;

  try {
    push.sendDecisionBrief('direct-key', '私有决策卡', '正文', null);
    for (let i = 0; i < 100 && directCards.length === 0; i++) {
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.equal(directCards.length, 1, 'the owner DM decision card was sent');
    assert.match(directCards[0]!, /auth=ct1\./);
    assert.equal(directCards[0]!.includes(SECRET), false);

    const msg = (chatType: 'p2p' | 'group') => ({
      messageId: `om_${chatType}`,
      chatId: `oc_${chatType}`,
      chatType,
      threadId: chatType === 'group' ? 'omt_topic' : null,
      senderOpenId: 'ou_owner',
      parentId: null,
      rootId: null,
      messageType: 'text',
      text: '',
    });
    const openUrl = `${BASE}/#/thread/thread-1`;
    await (push as unknown as { replySystemCard: Function }).replySystemCard(
      msg('p2p'), '私有卡片', '正文', { key: 'private', openUrl },
    );
    await (push as unknown as { replySystemCard: Function }).replySystemCard(
      msg('group'), '群卡片', '正文', { key: 'group', openUrl },
    );

    assert.equal(replies.length, 2);
    const privateCard = replies[0]!.card;
    const groupCard = replies[1]!.card;
    assert.match(privateCard, /auth=ct1\./);
    assert.equal(privateCard.includes(SECRET), false);
    assert.equal(groupCard.includes('auth=ct1.'), false);
    assert.equal(groupCard.includes('auth%3Dct1.'), false);
    assert.equal(replies[1]!.inThread, true);

    // A confirmation card with no stored message id can still be clicked in a group. Both the
    // inline callback response and the asynchronous update must fail closed without a ticket.
    const draft = push.confirmedReplies.create({
      appId: 'app_test',
      chatId: 'oc_source_group',
      chatName: '群聊',
      replyToMessageId: 'om_source_message',
      threadId: 'thread-1',
      sourceThreadId: 'thread-source',
      text: '确认回发正文',
    });
    assert.ok(draft);
    assert.equal(draft!.card_message_id, '');
    (push.confirmedReplies as unknown as { execute: () => Promise<void> }).execute = async () => undefined;
    const settings = (push as unknown as { settings: () => Record<string, unknown> }).settings();
    const action = await (push as unknown as { handleConfirmedReplyAction: Function }).handleConfirmedReplyAction(
      {
        operatorOpenId: 'ou_owner', messageId: 'om_group_card', chatId: 'oc_group',
        value: { a: 'cr_confirm', id: draft!.draft_id }, formValue: {}, option: '',
      },
      settings,
      'cr_confirm',
      draft!.draft_id,
    ) as { card?: { data: unknown } };
    await push.flushConfirmedReplies();
    for (let i = 0; i < 100 && updatedCards.length === 0; i++) await new Promise(resolve => setTimeout(resolve, 10));
    const inlineCard = JSON.stringify(action.card?.data ?? {});
    assert.equal(inlineCard.includes('auth=ct1.'), false);
    assert.equal(inlineCard.includes('auth%3Dct1.'), false);
    assert.equal(updatedCards.length, 1);
    assert.equal(updatedCards[0]!.includes('auth=ct1.'), false);
    assert.equal(updatedCards[0]!.includes('auth%3Dct1.'), false);

    const reloaded = new PushService(store, manager, { signOwnerUrl: signer });
    assert.equal((reloaded as unknown as { knownOwnerP2pChat: (chatId: string) => boolean })
      .knownOwnerP2pChat('oc_owner'), true, 'the owner p2p destination survives a daemon restart');
    reloaded.dispose();
  } finally {
    push.dispose();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
