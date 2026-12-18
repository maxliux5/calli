/** What started a research thread, used by the sidebar to fold repeated triggers together. */
export type ResearchTriggerKind = 'self_trigger' | 'mention_draft';

export interface ResearchTrigger {
  phrase: string;
  kind?: ResearchTriggerKind;
}

/** A stored trigger phrase is one short line. Returns null when the text cannot be one. */
export function researchPhrase(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const phrase = value
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/[​-‏‪-‮⁠-⁯﻿]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!phrase || [...phrase].length > 40) return null;
  return phrase;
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
  const raw = value as { phrase?: unknown; kind?: unknown };
  const phrase = researchPhrase(raw.phrase);
  if (!phrase) throw new Error('researchTrigger.phrase must be 1..40 characters');
  if (raw.kind === undefined) return { phrase };
  if (raw.kind !== 'self_trigger' && raw.kind !== 'mention_draft') {
    throw new Error('researchTrigger.kind must be self_trigger or mention_draft');
  }
  return { phrase, kind: raw.kind };
}
