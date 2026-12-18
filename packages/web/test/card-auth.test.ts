import test from 'node:test';
import assert from 'node:assert/strict';
import {
  cardTicketFailureMessageKey,
  exchangeCardTicket,
  extractCardTicketFromLocation,
  isShortSessionToken,
  nextTokenAfterTicket,
  shouldExchangeCardTicket,
} from '../src/card-auth.js';

const ticket = 'ct1.1800000000.signature';

test('extractCardTicketFromLocation handles the hash route and preserves machine context', () => {
  const single = extractCardTicketFromLocation({ pathname: '/', search: '', hash: `#/thread/abc?auth=${ticket}` });
  assert.equal(single.ticket, ticket);
  assert.equal(single.hadAuth, true);
  assert.equal(single.cleanUrl, '/#/thread/abc');

  const multiple = extractCardTicketFromLocation({
    pathname: '/index.html', search: '', hash: `#/thread/abc?machine=devbox&auth=${ticket}`,
  });
  assert.equal(multiple.ticket, ticket);
  assert.equal(multiple.cleanUrl, '/index.html#/thread/abc?machine=devbox');

  const replaced = extractCardTicketFromLocation({
    pathname: '/', search: '', hash: `#/desk?auth=${ticket}&auth=ct1.second.sig`,
  });
  assert.equal(replaced.ticket, ticket);
  assert.equal(replaced.cleanUrl, '/#/desk');
});

test('extractCardTicketFromLocation also supports an ordinary query and removes both copies', () => {
  const search = extractCardTicketFromLocation({ pathname: '/', search: `?auth=${ticket}`, hash: '#/thread/abc' });
  assert.equal(search.ticket, ticket);
  assert.equal(search.cleanUrl, '/#/thread/abc');

  const both = extractCardTicketFromLocation({
    pathname: '/', search: `?auth=ct1.search.sig&x=1`, hash: `#/desk?auth=${ticket}`,
  });
  assert.equal(both.ticket, 'ct1.search.sig', 'hash or search both work; search wins as the first source');
  assert.equal(both.cleanUrl, '/?x=1#/desk');

  const none = extractCardTicketFromLocation({ pathname: '/', search: '?x=1', hash: '#/thread/abc?machine=devbox' });
  assert.equal(none.ticket, '');
  assert.equal(none.hadAuth, false);
  assert.equal(none.cleanUrl, '/?x=1#/thread/abc?machine=devbox');
});

test('permanent tokens are preserved; only empty or short-session storage is exchanged', () => {
  assert.equal(shouldExchangeCardTicket(''), true);
  assert.equal(shouldExchangeCardTicket('cs1.old.sig'), true);
  assert.equal(shouldExchangeCardTicket('permanent-master-token'), false);

  assert.equal(nextTokenAfterTicket('permanent-master-token', 'cs1.new.sig'), 'permanent-master-token');
  assert.equal(nextTokenAfterTicket('cs1.old.sig', 'cs1.new.sig'), 'cs1.new.sig');
  assert.equal(nextTokenAfterTicket('', 'cs1.new.sig'), 'cs1.new.sig');
  assert.equal(isShortSessionToken('cs1.new.sig'), true);
  assert.equal(isShortSessionToken('permanent-master-token'), false);
});

test('ticket exchange accepts only a cs1 session and never stores another token shape', async () => {
  const calls: Array<{ url: unknown; body: unknown }> = [];
  const fetchImpl = (async (url: unknown, init?: RequestInit) => {
    calls.push({ url, body: JSON.parse(String(init?.body ?? '{}')) });
    return new Response(JSON.stringify({ token: 'cs1.1800000001.sig', expiresAt: '2026-12-19T08:00:00.000Z' }), {
      status: 200, headers: { 'Content-Type': 'application/json' },
    });
  }) as typeof fetch;
  const result = await exchangeCardTicket(ticket, { fetchImpl });
  assert.equal(result.ok, true);
  if (result.ok) assert.equal(result.token, 'cs1.1800000001.sig');
  assert.equal(calls[0]?.url, '/api/auth/ticket');
  assert.deepEqual(calls[0]?.body, { ticket });

  const wrongShape = await exchangeCardTicket(ticket, {
    fetchImpl: (async () => new Response(JSON.stringify({ token: 'permanent-master-token' }), { status: 200 })) as typeof fetch,
  });
  assert.deepEqual(wrongShape, { ok: false, reason: 'unavailable' });
});

test('expired and invalid tickets map to the clear connection reason', async () => {
  for (const error of ['ticket_expired', 'invalid_ticket']) {
    const result = await exchangeCardTicket(ticket, {
      fetchImpl: (async () => new Response(JSON.stringify({ error }), { status: 401 })) as typeof fetch,
    });
    assert.equal(result.ok, false);
    if (!result.ok) assert.equal(cardTicketFailureMessageKey(result.reason), 'auth.cardTicketExpired');
  }
  const limited = await exchangeCardTicket(ticket, {
    fetchImpl: (async () => new Response('{}', { status: 429 })) as typeof fetch,
  });
  if (!limited.ok) assert.equal(cardTicketFailureMessageKey(limited.reason), 'auth.cardTicketUnavailable');
});
