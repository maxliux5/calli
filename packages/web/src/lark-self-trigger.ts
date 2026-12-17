import type { LarkSelfTriggerSettings } from './api';
import { DEFAULT_SELF_TRIGGER_PHRASES } from './i18n/locales/zh';

export const SELF_TRIGGER_INTERVALS = [15, 30, 60] as const;
export const MAX_SELF_TRIGGER_PHRASES = 20;
export const MAX_SELF_TRIGGER_PHRASE_CHARS = 40;

export function defaultSelfTriggers(): LarkSelfTriggerSettings {
  return { enabled: false, phrases: [...DEFAULT_SELF_TRIGGER_PHRASES], pollIntervalSec: 15, cwd: null };
}

export function selfTriggersOf(settings: { selfTriggers?: LarkSelfTriggerSettings }): LarkSelfTriggerSettings {
  const value = settings.selfTriggers;
  return value ? { ...defaultSelfTriggers(), ...value, cwd: value.cwd ?? null } : defaultSelfTriggers();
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
