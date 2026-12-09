/** What deserves the user's attention in threads they are not looking at. Pure, so it can be tested directly. */
import type { Thread } from './api';
import { t } from './i18n';
import { isMutedSupervisedChild, isWait, threadAttention } from './sidebar';

const waitingReason = (thread: Thread) => thread.waitingReason ?? 'unknown';
export const waitingLabel = (thread: Thread): string => t(`notices.${waitingReason(thread)}.label`);

/** Threads that want attention: waiting for a response, or finished and not yet looked at. Snoozed threads and muted supervised child branches want none. */
export function attentionCount(threads: Thread[], viewingId: string | null): number {
  const activeSupervisorGroups = new Set(
    threads
      .filter((t) => !t.archivedAt && !(t.forkGroup && t.forkGroup !== t.id && (t.supervised || t.forkKind === 'ask')))
      .map((t) => t.forkGroup || t.id),
  );
  return threads.filter((t) => !isMutedSupervisedChild(t, activeSupervisorGroups) && threadAttention(t, viewingId) !== null).length;
}

/** The browser tab title: the count goes first so it survives a narrow tab. */
export function pageTitle(base: string, count: number): string {
  // The app can remount and read back a title that already carries a count; drop it so counts never stack.
  const plain = base.replace(/^(\(\d+\) )+/, '');
  return count > 0 ? `(${count}) ${plain}` : plain;
}

export type ThreadMark = 'waiting' | 'running' | 'error' | 'unread' | 'draft' | null;

/**
 * The one dot a thread gets in the list. Waiting for the user outranks everything else. A failure is
 * news like any other result: once the thread has been looked at, the dot goes; the error stays in the thread.
 * An unsent draft takes the slot only when nothing louder is going on.
 */
export function threadMark(thread: Thread, selected: boolean, hasDraft = false): ThreadMark {
  const attention = threadAttention(thread, selected ? thread.id : null);
  if (isWait(attention)) return 'waiting';
  if (thread.status === 'running') return 'running';
  if (attention?.kind === 'error' || attention?.kind === 'unread') return attention.kind;
  return hasDraft ? 'draft' : null;
}
