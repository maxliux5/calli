import type { RelatedReview, RelatedReviewCheckDimension } from '../api';
import { t } from '../i18n';
import { IconCheck } from './icons';
import './review-status.css';

const CHECK_LABEL_KEYS = {
  code: 'review.checks.code',
  visual: 'review.checks.visual',
  interactive: 'review.checks.interactive',
} as const;

const CHECK_STATE_KEYS = {
  pass: 'review.checks.pass',
  fail: 'review.checks.fail',
  'n/a': 'review.checks.na',
} as const;

function checksText(review: RelatedReview): string | null {
  if (!review.checks) return null;
  return (Object.keys(CHECK_LABEL_KEYS) as RelatedReviewCheckDimension[])
    .filter((dimension) => review.checks?.[dimension])
    .map((dimension) => {
      const state = review.checks![dimension]!;
      return `${t(CHECK_LABEL_KEYS[dimension])}: ${t(CHECK_STATE_KEYS[state])}`;
    })
    .join(' · ') || null;
}

export function reviewBadgeText(review: RelatedReview): string {
  if (review.status === 'running') return t('review.badge.running');
  if (review.status === 'passed') return t('review.badge.passed');
  if (review.status === 'changes_requested') {
    return t('review.badge.changes', review.p0Count ?? 0, review.p1Count ?? 0);
  }
  return t('review.badge.inconclusive');
}

/** Quiet status chip on a reviewed branch. Clicking it opens the independent reviewer. */
export function ReviewBadge({ review, onOpen }: { review: RelatedReview; onOpen: (id: string) => void }) {
  const label = reviewBadgeText(review);
  const counts = `P0:${review.p0Count ?? 0} · P1:${review.p1Count ?? 0}`;
  const dimensions = checksText(review);
  const title = [dimensions, counts, review.summary, t('review.badge.open')].filter(Boolean).join('\n');
  const ariaLabel = [label, dimensions, t('review.badge.open')].filter(Boolean).join('. ');
  return (
    <button
      type="button"
      className={`fork-review-badge is-${review.status}`}
      data-review-status={review.status}
      title={title}
      aria-label={ariaLabel}
      onClick={(event) => {
        event.preventDefault();
        event.stopPropagation();
        onOpen(review.reviewerThreadId);
      }}
    >
      {review.status === 'passed' ? <IconCheck size={9} /> : <span className="fork-review-dot" aria-hidden="true" />}
      <span className="fork-review-text">{label}</span>
    </button>
  );
}
