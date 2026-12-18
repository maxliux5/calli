// Reading anchor belongs to actual DOM content nodes; after switching threads or handover segments,
// stale nodes cannot be restored.
export interface ReadingAnchor {
  element: HTMLElement;
  offset: number;
  height: number;
  scrollTop: number;
}

const ANCHOR_ROWS = '[data-message-key], .row.work, .row.plan, .row.changes, .proposal-card';
const ANCHOR_BLOCKS = '.markdown > *, .run-head, .step, .thinking-toggle, .work-toggle';
const REVEAL_GAP = 16;
const pinningPausedUntil = new WeakMap<HTMLElement, number>();

/** Expanding local content must not be treated as a reason to jump back to the bottom. */
export function pauseBottomPinning(scroller: HTMLElement): void {
  pinningPausedUntil.set(scroller, Date.now() + 1200);
}

export function bottomPinningPaused(scroller: HTMLElement): boolean {
  const until = pinningPausedUntil.get(scroller) ?? 0;
  if (until <= Date.now()) { pinningPausedUntil.delete(scroller); return false; }
  return true;
}

export function resumeBottomPinning(scroller: HTMLElement): void {
  pinningPausedUntil.delete(scroller);
}

/** Move an expanded control below the floating title row, only when it is actually covered. */
export function revealBelowHeader(scroller: HTMLElement, target: HTMLElement): void {
  if (!target.isConnected) return;
  const main = scroller.closest('.main');
  let headerBottom = scroller.getBoundingClientRect().top;
  for (const header of main?.querySelectorAll<HTMLElement>(':scope > .topbar, :scope > .chat-top') ?? []) {
    if (header.getClientRects().length) headerBottom = Math.max(headerBottom, header.getBoundingClientRect().bottom);
  }
  const rect = target.getBoundingClientRect();
  const floor = headerBottom + REVEAL_GAP;
  if (rect.top < floor) scroller.scrollTop += rect.top - floor;
}

export function captureReadingAnchor(scroller: HTMLElement): ReadingAnchor | null {
  const box = scroller.getBoundingClientRect();
  // Content scrolls underneath the top header, so anchor the paragraph just below it,
  // including long assistant answers and expanded work notes.
  const top = box.top + Math.min(80, scroller.clientHeight / 4);
  let fallback: HTMLElement | null = null;
  for (const row of scroller.querySelectorAll<HTMLElement>(ANCHOR_ROWS)) {
    const rect = row.getBoundingClientRect();
    if (rect.height === 0 || rect.bottom <= top || rect.top >= box.bottom) continue;
    let element = row;
    const blocks = row.querySelectorAll<HTMLElement>(ANCHOR_BLOCKS);
    let visibleBlock = false;
    for (const block of blocks) {
      const bounds = block.getBoundingClientRect();
      // Image placeholders grow asynchronously; prefer visible text below them as the anchor.
      if (bounds.height > 0 && bounds.bottom > top && bounds.top < box.bottom && !block.classList.contains('file-images')) { element = block; visibleBlock = true; break; }
    }
    if (blocks.length && !visibleBlock) { fallback ??= row; continue; }
    return { element, offset: element.getBoundingClientRect().top - box.top, height: scroller.scrollHeight, scrollTop: scroller.scrollTop };
  }
  return fallback ? { element: fallback, offset: fallback.getBoundingClientRect().top - box.top, height: scroller.scrollHeight, scrollTop: scroller.scrollTop } : null;
}

// Returns the applied scrollTop adjustment, or null if the anchored node left the scroller.
export function restoreReadingAnchor(scroller: HTMLElement, anchor: ReadingAnchor | null): number | null {
  if (!anchor || !scroller.contains(anchor.element)) return null;
  const delta = anchor.element.getBoundingClientRect().top - scroller.getBoundingClientRect().top - anchor.offset;
  const previous = scroller.scrollTop;
  if (Math.abs(delta) > 0.5) scroller.scrollTop += delta;
  return scroller.scrollTop - previous;
}
