import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

/** A card link may survive in chat history for a day, but not indefinitely. */
export const CARD_TICKET_TTL_S = 24 * 60 * 60;
/** The browser exchanges the card ticket for its own short-lived API session. */
export const SHORT_SESSION_TTL_S = 24 * 60 * 60;

const CARD_TICKET_DOMAIN = 'calli-card-ticket-v1\n';
const SHORT_SESSION_DOMAIN = 'calli-short-session-v1\n';
const CARD_TICKET_PREFIX = 'ct1.';
const SHORT_SESSION_PREFIX = 'cs1.';

/** Constant-time check of the permanent hub token. Hashing makes the lengths comparable. */
export function tokenMatches(given: string | undefined, expected: string): boolean {
  if (!given || !expected) return false;
  const a = createHash('sha256').update(given).digest();
  const b = createHash('sha256').update(expected).digest();
  return timingSafeEqual(a, b);
}

function signature(secret: string, domain: string, exp: number): string {
  return createHmac('sha256', secret).update(domain).update(String(exp)).digest('hex');
}

function signedToken(secret: string, domain: string, prefix: string, nowMs: number, ttlSec: number): { token: string; exp: number } {
  const exp = Math.floor((nowMs + ttlSec * 1000) / 1000);
  return { token: `${prefix}${exp}.${signature(secret, domain, exp)}`, exp };
}

function validSignature(secret: string, domain: string, exp: number, given: string): boolean {
  const expected = signature(secret, domain, exp);
  const a = Buffer.from(given, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

function parseExpiry(raw: string, prefix: string): { exp: number; sig: string } | null {
  if (!raw.startsWith(prefix)) return null;
  const body = raw.slice(prefix.length);
  const dot = body.lastIndexOf('.');
  if (dot <= 0 || dot === body.length - 1) return null;
  const expText = body.slice(0, dot);
  const sig = body.slice(dot + 1);
  if (!/^\d+$/.test(expText) || !/^[0-9a-f]{64}$/.test(sig)) return null;
  const exp = Number(expText);
  if (!Number.isSafeInteger(exp)) return null;
  return { exp, sig };
}

export function makeCardLinkTicket(secret: string, nowMs = Date.now(), ttlSec = CARD_TICKET_TTL_S): string {
  return signedToken(secret, CARD_TICKET_DOMAIN, CARD_TICKET_PREFIX, nowMs, ttlSec).token;
}

export function verifyCardLinkTicket(
  secret: string,
  ticket: string,
  nowMs = Date.now(),
): { ok: true; exp: number } | { ok: false; reason: 'invalid_ticket' | 'ticket_expired' } {
  const parsed = typeof ticket === 'string' ? parseExpiry(ticket, CARD_TICKET_PREFIX) : null;
  if (!parsed || !validSignature(secret, CARD_TICKET_DOMAIN, parsed.exp, parsed.sig)) {
    return { ok: false, reason: 'invalid_ticket' };
  }
  if (parsed.exp * 1000 <= nowMs) return { ok: false, reason: 'ticket_expired' };
  return { ok: true, exp: parsed.exp };
}

export function makeShortSessionToken(
  secret: string,
  nowMs = Date.now(),
  ttlSec = SHORT_SESSION_TTL_S,
): { token: string; expiresAt: string } {
  const { token, exp } = signedToken(secret, SHORT_SESSION_DOMAIN, SHORT_SESSION_PREFIX, nowMs, ttlSec);
  return { token, expiresAt: new Date(exp * 1000).toISOString() };
}

export function isShortSessionToken(bearer: string | undefined): boolean {
  return typeof bearer === 'string' && bearer.startsWith(SHORT_SESSION_PREFIX);
}

export function verifyShortSessionToken(secret: string, bearer: string, nowMs = Date.now()): boolean {
  const parsed = typeof bearer === 'string' ? parseExpiry(bearer, SHORT_SESSION_PREFIX) : null;
  if (!parsed || !validSignature(secret, SHORT_SESSION_DOMAIN, parsed.exp, parsed.sig)) return false;
  return parsed.exp * 1000 > nowMs;
}

/** The permanent token and an unexpired short session both authorize ordinary hub API calls. */
export function isAuthorizedBearer(bearer: string | undefined, masterToken: string, nowMs = Date.now()): boolean {
  if (!bearer || !masterToken) return false;
  if (tokenMatches(bearer, masterToken)) return true;
  if (isShortSessionToken(bearer)) return verifyShortSessionToken(masterToken, bearer, nowMs);
  return false;
}

/**
 * Puts a card ticket in the URL fragment, where browsers do not send it in request headers or the
 * Referer header. Only an HTTP(S) URL on the hub's own origin is changed; everything else is
 * returned untouched.
 */
export function attachCardTicket(openUrl: string, baseUrl: string, ticket: string): string {
  if (!openUrl || !baseUrl || !ticket) return openUrl;
  let target: URL;
  let base: URL;
  try {
    target = new URL(openUrl);
    base = new URL(baseUrl);
  } catch {
    return openUrl;
  }
  if ((target.protocol !== 'http:' && target.protocol !== 'https:')
    || (base.protocol !== 'http:' && base.protocol !== 'https:')
    || !target.host || !base.host
    || target.username || target.password || base.username || base.password
    || target.origin !== base.origin) return openUrl;

  const hash = target.hash.startsWith('#') ? target.hash.slice(1) : target.hash;
  const queryAt = hash.indexOf('?');
  const route = queryAt >= 0 ? hash.slice(0, queryAt) : hash;
  const params = new URLSearchParams(queryAt >= 0 ? hash.slice(queryAt + 1) : '');
  params.set('auth', ticket);
  target.hash = `${route || '/'}?${params.toString()}`;
  return target.toString();
}

export type OwnerCardUrlSigner = (openUrl: string, baseUrl: string) => string;

/** Signs only same-origin owner-chat links. An unconfigured hub keeps its existing plain links. */
export function createOwnerCardUrlSigner(masterToken: string, now: () => number = Date.now): OwnerCardUrlSigner {
  return (openUrl: string, baseUrl: string): string => {
    if (!masterToken || !openUrl || !baseUrl) return openUrl;
    try {
      return attachCardTicket(openUrl, baseUrl, makeCardLinkTicket(masterToken, now()));
    } catch {
      return openUrl;
    }
  };
}
