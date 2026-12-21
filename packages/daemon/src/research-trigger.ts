/** What started a research thread, used by the sidebar to fold repeated triggers together. */
export type ResearchTriggerKind = 'self_trigger' | 'mention_draft';

export interface ResearchTrigger {
  phrase: string;
  kind?: ResearchTriggerKind;
  /** Only mention-draft background turns may use the thread's read-only approval gate. */
  readonlyAuto?: boolean;
}

/** Normalize a trigger phrase into one clean line without enforcing the 40-char storage cap. */
function normalizeResearchPhrase(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const phrase = value
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/[​-‏‪-‮⁠-⁯﻿]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return phrase || null;
}

/** A stored trigger phrase is one short line. Returns null when the text cannot be one. */
export function researchPhrase(value: unknown): string | null {
  const phrase = normalizeResearchPhrase(value);
  if (!phrase || [...phrase].length > 40) return null;
  return phrase;
}

/** Normalize and truncate a trigger phrase to at most 40 Unicode code points. */
export function clipResearchPhrase(value: unknown): string | null {
  const phrase = normalizeResearchPhrase(value);
  if (!phrase) return null;
  return [...phrase].slice(0, 40).join('').trim() || null;
}

/**
 * Validate the optional metadata accepted by POST /api/threads. Null clears it; undefined means
 * the caller did not supply it. Malformed input is rejected instead of silently dropping the
 * grouping key, so a newer client can tell that its request was not stored as intended.
 */
export function parseResearchTrigger(value: unknown): ResearchTrigger | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('researchTrigger must be an object or null');
  }
  const raw = value as { phrase?: unknown; kind?: unknown; readonlyAuto?: unknown };
  const phrase = researchPhrase(raw.phrase);
  if (!phrase) throw new Error('researchTrigger.phrase must be 1..40 characters');
  if (raw.readonlyAuto !== undefined && typeof raw.readonlyAuto !== 'boolean') {
    throw new Error('researchTrigger.readonlyAuto must be a boolean');
  }
  if (raw.readonlyAuto === true && raw.kind !== 'mention_draft') {
    throw new Error('researchTrigger.readonlyAuto is only valid for mention_draft');
  }
  if (raw.kind === undefined) return { phrase };
  if (raw.kind !== 'self_trigger' && raw.kind !== 'mention_draft') {
    throw new Error('researchTrigger.kind must be self_trigger or mention_draft');
  }
  return {
    phrase,
    kind: raw.kind,
    ...(raw.readonlyAuto === true ? { readonlyAuto: true } : {}),
  };
}
