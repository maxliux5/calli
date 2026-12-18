import type { MessageKey } from './i18n';

export const SHORT_SESSION_PREFIX = 'cs1.';

type LocationParts = {
  pathname: string;
  search: string;
  hash: string;
};

export interface ExtractedCardTicket {
  ticket: string;
  cleanUrl: string;
  hadAuth: boolean;
}

function readAuth(params: URLSearchParams, ticket: { found: boolean; value: string }): void {
  const auth = params.get('auth');
  if (auth === null) return;
  ticket.found = true;
  if (!ticket.value) ticket.value = auth.trim();
}

function cleanedSearch(search: string, ticket: { found: boolean; value: string }): string {
  if (!search.startsWith('?')) return search;
  const params = new URLSearchParams(search.slice(1));
  readAuth(params, ticket);
  if (!params.has('auth')) return search;
  params.delete('auth');
  const next = params.toString();
  return next ? `?${next}` : '';
}

function cleanedHash(hash: string, ticket: { found: boolean; value: string }): string {
  if (!hash.startsWith('#')) return hash;
  const body = hash.slice(1);
  const at = body.indexOf('?');
  const route = at >= 0 ? body.slice(0, at) : body;
  const params = new URLSearchParams(at >= 0 ? body.slice(at + 1) : '');
  readAuth(params, ticket);
  if (!params.has('auth')) return hash;
  params.delete('auth');
  const next = params.toString();
  return `#${route}${next ? `?${next}` : ''}`;
}

/**
 * Reads `auth` from either the hash route (`#/thread/id?auth=...`) or the ordinary query string,
 * and returns the same URL without that parameter. Other query parameters and the selected route
 * are preserved.
 */
export function extractCardTicketFromLocation(loc: LocationParts): ExtractedCardTicket {
  const ticket = { found: false, value: '' };
  const cleanSearch = cleanedSearch(loc.search || '', ticket);
  const cleanHash = cleanedHash(loc.hash || '', ticket);
  const pathname = loc.pathname || '/';
  return {
    ticket: ticket.value,
    hadAuth: ticket.found,
    cleanUrl: `${pathname}${cleanSearch}${cleanHash}`,
  };
}

export function isShortSessionToken(token: string | undefined | null): boolean {
  return typeof token === 'string' && token.startsWith(SHORT_SESSION_PREFIX);
}

/** A permanent token is never replaced; an older short session may be refreshed by a new card. */
export function shouldExchangeCardTicket(existingToken: string): boolean {
  return !existingToken || isShortSessionToken(existingToken);
}

/** Also protects against a permanent token written in another tab while the exchange was in flight. */
export function nextTokenAfterTicket(existingToken: string, exchangedToken: string): string {
  if (existingToken && !isShortSessionToken(existingToken)) return existingToken;
  return exchangedToken;
}

export type CardTicketExchangeFailure = 'ticket_expired' | 'invalid_ticket' | 'rate_limited' | 'unavailable';
export type CardTicketExchangeResult =
  | { ok: true; token: string; expiresAt: string | null }
  | { ok: false; reason: CardTicketExchangeFailure };

export async function exchangeCardTicket(
  ticket: string,
  options: { fetchImpl?: typeof fetch } = {},
): Promise<CardTicketExchangeResult> {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  if (!ticket || typeof fetchImpl !== 'function') return { ok: false, reason: 'invalid_ticket' };
  let response: Response;
  try {
    response = await fetchImpl('/api/auth/ticket', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ticket }),
      cache: 'no-store',
      credentials: 'same-origin',
    });
  } catch {
    return { ok: false, reason: 'unavailable' };
  }

  let body: unknown = null;
  try { body = await response.json(); } catch { /* handled by status below */ }
  const data = body && typeof body === 'object' ? body as Record<string, unknown> : {};
  if (response.ok && typeof data.token === 'string' && isShortSessionToken(data.token)) {
    return { ok: true, token: data.token, expiresAt: typeof data.expiresAt === 'string' ? data.expiresAt : null };
  }
  // Defense in depth: never persist an unexpected token shape, especially the master token.
  if (response.ok) return { ok: false, reason: 'unavailable' };
  if (response.status === 429) return { ok: false, reason: 'rate_limited' };
  if (response.status === 401 && data.error === 'ticket_expired') return { ok: false, reason: 'ticket_expired' };
  if (response.status === 401 && data.error === 'invalid_ticket') return { ok: false, reason: 'invalid_ticket' };
  return { ok: false, reason: 'unavailable' };
}

export function cardTicketFailureMessageKey(
  reason: CardTicketExchangeFailure,
): MessageKey {
  return reason === 'ticket_expired' || reason === 'invalid_ticket'
    ? 'auth.cardTicketExpired'
    : 'auth.cardTicketUnavailable';
}
