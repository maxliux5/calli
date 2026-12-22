/** What started a research thread, used by the sidebar to fold repeated triggers together. */
export type ResearchTriggerKind = 'self_trigger' | 'mention_draft';

export interface ResearchTrigger {
  phrase: string;
  kind?: ResearchTriggerKind;
  /** Only mention-draft background turns may use the thread's read-only approval gate. */
  readonlyAuto?: boolean;
  /** Source Lark chat id used to reuse the same unarchived research thread. */
  chatId?: string;
  /** Canonical Lark topic/reply-chain key: `thread:<id>` or `root:<id>`. */
  topicKey?: string;
  /** Source sender identifier (open_id when available, else normalized sender label). */
  senderId?: string;
}

const VALID_SOURCE_ID = /^[\w:-]{1,200}$/;
const VALID_TOPIC_KEY = /^(?:thread|root):[\w:-]{1,200}$/;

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

/** Validate a source Lark chat id. Returns null when absent or invalid. */
export function researchChatId(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return VALID_SOURCE_ID.test(trimmed) ? trimmed : null;
}

/** Validate a canonical Lark topic key (`thread:<id>` or `root:<id>`). */
export function researchTopicKey(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return VALID_TOPIC_KEY.test(trimmed) ? trimmed : null;
}

/** Normalize a source sender identifier (open_id or fallback sender display name). */
export function researchSenderId(value: unknown): string | null {
  const normalized = normalizeResearchPhrase(value);
  if (!normalized || [...normalized].length > 120) return null;
  return normalized;
}

/** Derive the canonical Lark topic/reply-chain key: prefer `thread:<id>`, else `root:<rootId ?? parentId>`. */
export function deriveResearchTopicKey(input: {
  threadId?: string | null;
  rootId?: string | null;
  parentId?: string | null;
}): string | null {
  if (typeof input.threadId === 'string' && VALID_SOURCE_ID.test(input.threadId.trim())) {
    return `thread:${input.threadId.trim()}`;
  }
  const root = typeof input.rootId === 'string' && input.rootId.trim()
    ? input.rootId.trim()
    : typeof input.parentId === 'string' && input.parentId.trim()
      ? input.parentId.trim()
      : null;
  if (root && VALID_SOURCE_ID.test(root)) return `root:${root}`;
  return null;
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
  const raw = value as {
    phrase?: unknown;
    kind?: unknown;
    readonlyAuto?: unknown;
    chatId?: unknown;
    topicKey?: unknown;
    senderId?: unknown;
  };
  const phrase = researchPhrase(raw.phrase);
  if (!phrase) throw new Error('researchTrigger.phrase must be 1..40 characters');
  if (raw.readonlyAuto !== undefined && typeof raw.readonlyAuto !== 'boolean') {
    throw new Error('researchTrigger.readonlyAuto must be a boolean');
  }
  if (raw.readonlyAuto === true && raw.kind !== 'mention_draft') {
    throw new Error('researchTrigger.readonlyAuto is only valid for mention_draft');
  }
  const parsed: ResearchTrigger = { phrase };
  if (raw.kind !== undefined) {
    if (raw.kind !== 'self_trigger' && raw.kind !== 'mention_draft') {
      throw new Error('researchTrigger.kind must be self_trigger or mention_draft');
    }
    parsed.kind = raw.kind;
  }
  if (raw.readonlyAuto === true) parsed.readonlyAuto = true;
  if (raw.chatId !== undefined) {
    const chatId = researchChatId(raw.chatId);
    if (!chatId) throw new Error('researchTrigger.chatId must be a valid Lark id');
    parsed.chatId = chatId;
  }
  if (raw.topicKey !== undefined) {
    const topicKey = researchTopicKey(raw.topicKey);
    if (!topicKey) throw new Error('researchTrigger.topicKey must be thread:<id> or root:<id>');
    parsed.topicKey = topicKey;
  }
  if (raw.senderId !== undefined) {
    const senderId = researchSenderId(raw.senderId);
    if (!senderId) throw new Error('researchTrigger.senderId must be 1..120 characters');
    parsed.senderId = senderId;
  }
  return parsed;
}
