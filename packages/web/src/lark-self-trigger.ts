import type { LarkSelfTriggerRouteRule, LarkSelfTriggerSettings } from './api';
import { DEFAULT_SELF_TRIGGER_PHRASES } from './i18n/locales/zh';

export const SELF_TRIGGER_INTERVALS = [15, 30, 60] as const;
export const MAX_SELF_TRIGGER_PHRASES = 20;
export const MAX_SELF_TRIGGER_PHRASE_CHARS = 40;
export const MAX_RESEARCH_ROUTES = 20;
export const MAX_ROUTE_KEYWORDS = 20;

export function defaultSelfTriggers(): LarkSelfTriggerSettings {
  return {
    enabled: false,
    phrases: [...DEFAULT_SELF_TRIGGER_PHRASES],
    pollIntervalSec: 15,
    cwd: null,
    targetHost: 'auto',
    routes: [],
  };
}

export function selfTriggersOf(settings: { selfTriggers?: LarkSelfTriggerSettings }): LarkSelfTriggerSettings {
  const value = settings.selfTriggers;
  return value
    ? { ...defaultSelfTriggers(), ...value, cwd: value.cwd ?? null, targetHost: value.targetHost ?? 'auto', routes: value.routes ?? [] }
    : defaultSelfTriggers();
}

export type AddSelfTriggerResult =
  | { ok: true; phrases: string[] }
  | { ok: false; reason: 'empty' | 'duplicate' | 'long' | 'many' };

/** Validate a chip before updating the draft; the daemon repeats all validation at save time. */
export function addSelfTriggerPhrase(phrases: readonly string[], raw: string): AddSelfTriggerResult {
  const phrase = raw.trim();
  if (!phrase) return { ok: false, reason: 'empty' };
  if ([...phrase].length > MAX_SELF_TRIGGER_PHRASE_CHARS) return { ok: false, reason: 'long' };
  const fold = phrase.toLocaleLowerCase();
  if (phrases.some(existing => existing.trim().toLocaleLowerCase() === fold)) return { ok: false, reason: 'duplicate' };
  if (phrases.length >= MAX_SELF_TRIGGER_PHRASES) return { ok: false, reason: 'many' };
  return { ok: true, phrases: [...phrases, phrase] };
}

export type AddResearchRouteResult =
  | { ok: true; rule: LarkSelfTriggerRouteRule }
  | { ok: false; reason: 'empty' | 'long' | 'manyKeywords' | 'manyRoutes' | 'cwd' };

/** Parse comma-separated keywords and validate the optional remote/local directory before save. */
export function researchRouteDraft(
  existing: readonly LarkSelfTriggerRouteRule[],
  rawKeywords: string,
  hostId: string,
  rawCwd: string,
): AddResearchRouteResult {
  if (existing.length >= MAX_RESEARCH_ROUTES) return { ok: false, reason: 'manyRoutes' };
  const keywords: string[] = [];
  const seen = new Set<string>();
  for (const part of rawKeywords.split(/[,，\n]/)) {
    const keyword = part.trim();
    if (!keyword) continue;
    if ([...keyword].length > MAX_SELF_TRIGGER_PHRASE_CHARS) return { ok: false, reason: 'long' };
    const fold = keyword.toLocaleLowerCase();
    if (seen.has(fold)) continue;
    seen.add(fold);
    keywords.push(keyword);
  }
  if (!keywords.length) return { ok: false, reason: 'empty' };
  if (keywords.length > MAX_ROUTE_KEYWORDS) return { ok: false, reason: 'manyKeywords' };
  const cwd = rawCwd.trim();
  if (cwd && (!cwd.startsWith('/') || [...cwd].length > 500 || /[\u0000-\u001f\u007f]/.test(cwd))) return { ok: false, reason: 'cwd' };
  return {
    ok: true,
    rule: { keywords, hostId, ...(cwd ? { cwd } : {}) },
  };
}
