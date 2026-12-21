/**
 * Outbound URL query guard.
 *
 * The index is built from full URLs already present in the current turn (user input, tool output,
 * event text). An outbound URL on the same origin + path may have lost substantive query parameters
 * while being copied or shortened. It is restored only when exactly one compatible full URL exists.
 * Tracking/share parameters never count as business context.
 */

export const URL_TRACKING_PARAMS = new Set([
  'spm', 'from', 'share_token', 'fbclid', 'gclid', 'dclid', 'msclkid', 'yclid', 'igshid',
  'mc_cid', 'mc_eid', 'si', '_hsenc', '_hsmi', 'mkt_tok', 'ref', 'referrer',
]);

export interface UrlSpan {
  url: string;
  start: number;
  end: number;
}

interface QueryPair {
  key: string;
  lower: string;
  raw: string;
}

interface ParsedUrl {
  base: string;
  params: Map<string, string[]>;
  displayKeys: Map<string, string>;
  pairs: QueryPair[];
  fingerprint: string;
}

export interface UrlGuardResult {
  text: string;
  /** Valid HTTP(S) URLs inspected in the outbound text. */
  inspected: number;
  /** URLs restored from one unambiguous authoritative match. */
  restored: number;
  /** URLs left untouched because several different full URLs matched. */
  ambiguous: number;
  /** Missing business parameter names, never their values. */
  missingKeys: string[];
}

export type UrlSource = string | Iterable<unknown> | Record<string, unknown> | unknown;

const CJK_TERMINATORS = new Set([
  '。', '，', '、', '；', '：', '！', '？', '（', '）', '【', '】', '《', '》',
  '「', '」', '『', '』', '“', '”', '‘', '’', '—', '…', '·',
]);

/** Parameter names that only describe distribution, not the referenced business object. */
export function isTrackingQueryParam(key: string): boolean {
  const normalized = key.trim().toLowerCase();
  return normalized === '' || normalized.startsWith('utm_') || URL_TRACKING_PARAMS.has(normalized);
}

function isAsciiAlnum(code: number): boolean {
  return (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function isTerminator(char: string, code: number): boolean {
  if (code <= 0x20 || code === 0x7f || /\s/u.test(char)) return true;
  if (char === '<' || char === '>' || char === '"' || char === "'" || char === '`' || char === '|' || char === '\\') return true;
  return CJK_TERMINATORS.has(char);
}

function trimTrailingPunctuation(raw: string): string {
  let end = raw.length;
  while (end > 0) {
    const char = raw[end - 1]!;
    if (/[.,;:!?'">*~]/.test(char)) {
      end--;
      continue;
    }
    break;
  }
  return raw.slice(0, end);
}

/**
 * Finds HTTP(S) URLs and their exact source ranges. Balanced ASCII parentheses/brackets/braces are
 * kept inside a URL; a closing delimiter at depth zero belongs to surrounding Markdown/prose.
 */
export function scanHttpUrlSpans(text: string): UrlSpan[] {
  if (typeof text !== 'string' || !text || !/https?:\/\//i.test(text)) return [];
  const spans: UrlSpan[] = [];
  let i = 0;
  while (i < text.length) {
    const lower = text.slice(i, i + 8).toLowerCase();
    const scheme = lower.startsWith('https://') ? 'https://' : lower.startsWith('http://') ? 'http://' : null;
    if (!scheme || (i > 0 && isAsciiAlnum(text.charCodeAt(i - 1)))) {
      i++;
      continue;
    }
    const start = i;
    i += scheme.length;
    let parens = 0, brackets = 0, braces = 0;
    while (i < text.length) {
      const codePoint = text.codePointAt(i)!;
      const char = String.fromCodePoint(codePoint);
      if (isTerminator(char, codePoint)) break;
      if (char === '(') parens++;
      else if (char === ')') {
        if (parens === 0) break;
        parens--;
      } else if (char === '[') brackets++;
      else if (char === ']') {
        if (brackets === 0) break;
        brackets--;
      } else if (char === '{') braces++;
      else if (char === '}') {
        if (braces === 0) break;
        braces--;
      }
      i += char.length;
    }
    const raw = trimTrailingPunctuation(text.slice(start, i));
    if (raw.length > scheme.length) {
      try {
        const url = new URL(raw);
        if ((url.protocol === 'http:' || url.protocol === 'https:') && url.hostname) {
          spans.push({ url: raw, start, end: start + raw.length });
        }
      } catch {
        // Invalid URL text is not touched.
      }
    }
    i = Math.max(i, start + scheme.length);
  }
  return spans;
}

/** Extracted URLs in first-appearance order, deduplicated. */
export function extractHttpUrls(text: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const span of scanHttpUrlSpans(text)) {
    if (!seen.has(span.url)) {
      seen.add(span.url);
      out.push(span.url);
    }
  }
  return out;
}

function canonicalBase(url: URL): string {
  const scheme = url.protocol.toLowerCase();
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  const port = url.port;
  const normalizedPort = (scheme === 'http:' && port === '80') || (scheme === 'https:' && port === '443') ? '' : port;
  const authority = normalizedPort
    ? (host.includes(':') ? `[${host}]:${normalizedPort}` : `${host}:${normalizedPort}`)
    : host.includes(':') ? `[${host}]` : host;
  let path = url.pathname || '/';
  if (path.length > 1) path = path.replace(/\/+$/, '');
  return `${scheme}//${authority}${path}`;
}

function parseQueryPairs(rawQuery: string): QueryPair[] {
  if (!rawQuery) return [];
  return rawQuery.split('&').filter(Boolean).map(raw => {
    const equals = raw.indexOf('=');
    const rawKey = equals < 0 ? raw : raw.slice(0, equals);
    try {
      return { key: decodeURIComponent(rawKey.replace(/\+/g, ' ')), lower: '', raw };
    } catch {
      return { key: rawKey, lower: '', raw };
    }
  }).map(pair => ({ ...pair, lower: pair.key.trim().toLowerCase() }));
}

function parseUrl(raw: string): ParsedUrl | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  if (!url.hostname) return null;
  const pairs = parseQueryPairs(url.search.replace(/^\?/, ''));
  const values = new Map<string, string[]>();
  const displayKeys = new Map<string, string>();
  for (const pair of pairs) {
    if (!pair.lower || isTrackingQueryParam(pair.lower)) continue;
    let value = '';
    const equals = pair.raw.indexOf('=');
    const rawValue = equals < 0 ? '' : pair.raw.slice(equals + 1);
    try {
      value = decodeURIComponent(rawValue.replace(/\+/g, ' '));
    } catch {
      value = rawValue;
    }
    if (!value.trim()) continue;
    if (!displayKeys.has(pair.lower)) displayKeys.set(pair.lower, pair.key.trim() || pair.lower);
    const list = values.get(pair.lower) ?? [];
    list.push(value);
    values.set(pair.lower, list);
  }
  for (const [key, list] of values) values.set(key, [...new Set(list)].sort());
  const fingerprint = [...values.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, list]) => `${key}=${list.join('\u001f')}`)
    .join('&');
  return {
    base: canonicalBase(url),
    params: values,
    displayKeys,
    pairs,
    fingerprint,
  };
}

function sameValues(a: string[] | undefined, b: string[] | undefined): boolean {
  return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((value, i) => value === b[i]);
}

/** Returns missing keys only when outbound is a strict substantive subset of candidate. */
function missingSubstantiveKeys(outbound: ParsedUrl, candidate: ParsedUrl): string[] {
  if (candidate.params.size === 0 || outbound.params.size >= candidate.params.size) return [];
  for (const [key, values] of outbound.params) {
    if (!sameValues(values, candidate.params.get(key))) return [];
  }
  return [...candidate.params.keys()].filter(key => !outbound.params.has(key)).sort();
}

function appendRawQueryPairs(raw: string, additions: QueryPair[]): string {
  if (!additions.length) return raw;
  const hashAt = raw.indexOf('#');
  const hash = hashAt >= 0 ? raw.slice(hashAt) : '';
  const main = hashAt >= 0 ? raw.slice(0, hashAt) : raw;
  let separator = '&';
  if (!main.includes('?')) separator = '?';
  else if (main.endsWith('?') || main.endsWith('&')) separator = '';
  return `${main}${separator}${additions.map(pair => pair.raw).join('&')}${hash}`;
}

/** Bounded, thread-scoped URL index. It stores strings only; no event/database object is retained. */
export class AuthoritativeUrlIndex {
  private readonly byBase = new Map<string, Map<string, ParsedUrl>>();
  private readonly maxUrls: number;

  constructor(maxUrls = 2000) {
    this.maxUrls = Math.max(1, maxUrls);
  }

  get size(): number {
    let total = 0;
    for (const map of this.byBase.values()) total += map.size;
    return total;
  }

  add(source: UrlSource): this {
    const budget = { nodes: 0 };
    this.collect(source, 0, budget);
    return this;
  }

  candidates(base: string): ParsedUrl[] {
    return [...(this.byBase.get(base)?.values() ?? [])];
  }

  private collect(value: unknown, depth: number, budget: { nodes: number }): void {
    if (value == null || depth > 6 || budget.nodes++ > 5000) return;
    if (typeof value === 'string') {
      for (const raw of extractHttpUrls(value)) {
        const parsed = parseUrl(raw);
        if (!parsed || parsed.params.size === 0) continue;
        let byFingerprint = this.byBase.get(parsed.base);
        if (!byFingerprint) {
          byFingerprint = new Map();
          this.byBase.set(parsed.base, byFingerprint);
        }
        if (!byFingerprint.has(parsed.fingerprint)) byFingerprint.set(parsed.fingerprint, parsed);
        let total = 0;
        for (const map of this.byBase.values()) total += map.size;
        if (total > this.maxUrls) {
          const oldestBase = this.byBase.keys().next().value;
          if (oldestBase !== undefined) this.byBase.delete(oldestBase);
        }
      }
      return;
    }
    if (typeof value !== 'object') return;
    if (Array.isArray(value)) {
      for (const item of value) this.collect(item, depth + 1, budget);
      return;
    }
    // StoredEvent/EmittedEvent wrappers: data carries the URL text. Walking a small event object is
    // still safe, but skipping scalar metadata keeps the work bounded.
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      if (key === 'threadId' || key === 'turnId' || key === 'seq' || key === 'ts') continue;
      this.collect(child, depth + 1, budget);
    }
  }
}

export function buildAuthoritativeUrlIndex(...sources: UrlSource[]): AuthoritativeUrlIndex {
  const index = new AuthoritativeUrlIndex();
  for (const source of sources) index.add(source);
  return index;
}

/**
 * Restores truncated URLs without throwing. Ambiguous or distinct-item URLs are left byte-for-byte
 * unchanged so this guard can never block or alter a send because of its own parsing.
 */
export function guardOutboundUrls(text: string, sources: UrlSource | AuthoritativeUrlIndex): UrlGuardResult {
  const empty: UrlGuardResult = {
    text, inspected: 0, restored: 0, ambiguous: 0, missingKeys: [],
  };
  if (typeof text !== 'string' || !text.includes('http')) return empty;
  try {
    const index = sources instanceof AuthoritativeUrlIndex ? sources : buildAuthoritativeUrlIndex(sources);
    const spans = scanHttpUrlSpans(text);
    const replacements: Array<{ start: number; end: number; value: string }> = [];
    const missing = new Set<string>();
    let inspected = 0, restored = 0, ambiguous = 0;

    for (const span of spans) {
      const outbound = parseUrl(span.url);
      if (!outbound) continue;
      inspected++;
      const matches = new Map<string, { candidate: ParsedUrl; missingKeys: string[] }>();
      for (const candidate of index.candidates(outbound.base)) {
        const keys = missingSubstantiveKeys(outbound, candidate);
        if (keys.length) matches.set(candidate.fingerprint, { candidate, missingKeys: keys });
      }
      if (matches.size === 0) continue;
      if (matches.size > 1) {
        ambiguous++;
        continue;
      }
      const match = [...matches.values()][0]!;
      const missingSet = new Set(match.missingKeys);
      const additions = match.candidate.pairs.filter(pair => missingSet.has(pair.lower));
      if (!additions.length) continue;
      const value = appendRawQueryPairs(span.url, additions);
      replacements.push({ start: span.start, end: span.end, value });
      restored++;
      for (const key of match.missingKeys) {
        missing.add(match.candidate.displayKeys.get(key) ?? key);
      }
    }

    let next = text;
    for (const replacement of replacements.sort((a, b) => b.start - a.start)) {
      next = next.slice(0, replacement.start) + replacement.value + next.slice(replacement.end);
    }
    return {
      text: next,
      inspected,
      restored,
      ambiguous,
      missingKeys: [...missing],
    };
  } catch {
    return empty;
  }
}

/** Convenience for callers that only need the corrected text. */
export function restoreTruncatedUrls(text: string, sources: UrlSource | AuthoritativeUrlIndex): string {
  return guardOutboundUrls(text, sources).text;
}
