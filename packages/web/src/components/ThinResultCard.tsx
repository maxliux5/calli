import { useState } from 'react';
import type { RelatedDrift, ThinResult } from '../api';
import { t } from '../i18n';
import { IconChevron, IconTarget } from './icons';

function driftText(drift: RelatedDrift): string {
  if (drift.status === 'running') return t('drift.badge.running');
  if (drift.status === 'inconclusive' || !drift.verdict) return t('drift.badge.inconclusive');
  if (drift.verdict === 'aligned') return t('drift.badge.aligned');
  if (drift.verdict === 'drifted') return t('drift.badge.drifted');
  return t('drift.badge.stop');
}

function driftTone(drift: RelatedDrift): string {
  if (drift.status === 'running') return 'running';
  if (drift.status === 'inconclusive' || !drift.verdict) return 'inconclusive';
  return drift.verdict;
}

function DetailSection({ label, items, evidence = false }: { label: string; items: string[]; evidence?: boolean }) {
  if (items.length === 0) return null;
  return (
    <div className="trc-section">
      <span className="trc-label">{label}</span>
      <ul className="trc-list">
        {items.map((item, index) => (
          <li className={`trc-item${evidence ? ' is-evidence' : ''}`} key={`${item}-${index}`}>{item}</li>
        ))}
      </ul>
    </div>
  );
}

/**
 * One-line branch result with an on-demand detail expansion. Lives beside the branch card rather
 * than inside its open-thread button, so the summary and the disclosure remain separate targets.
 */
export function ThinResultCard({
  result,
  drift,
  onOpenChecker,
}: {
  result?: ThinResult | null;
  drift?: RelatedDrift | null;
  onOpenChecker?: (checkerThreadId: string) => void;
}) {
  const [open, setOpen] = useState(false);
  if (!result && !drift) return null;

  const summary = result?.summary?.trim() || drift?.summary?.trim() || t('thin.empty');
  const risks = [...new Set([...(result?.risks ?? []), ...(drift?.gaps ?? [])])];
  const hasDetails = Boolean(
    result?.evidence.length
    || result?.verified.length
    || result?.unverified.length
    || risks.length
    || (drift?.summary && drift.summary !== summary),
  );
  const checkerId = drift?.checkerThreadId;
  const badgeTitle = [drift?.summary, checkerId ? t('drift.openChecker') : null].filter(Boolean).join('\n') || undefined;
  const badgeClass = `trc-drift is-${drift ? driftTone(drift) : 'none'}`;

  return (
    <div className="trc" data-thin-result={result ? (result.structured ? 'structured' : 'fallback') : 'none'} data-drift-status={drift?.status ?? ''} data-drift-verdict={drift?.verdict ?? ''}>
      <div className="trc-head">
        {hasDetails ? (
          <button
            type="button"
            className="trc-toggle"
            aria-expanded={open}
            aria-label={`${open ? t('thin.collapse') : t('thin.expand')}: ${summary}`}
            title={summary}
            onClick={() => setOpen((value) => !value)}
          >
            <span className="trc-chevron" aria-hidden="true"><IconChevron size={11} open={open} /></span>
            <span className="trc-summary">{summary}</span>
          </button>
        ) : (
          <span className="trc-summary trc-summary-static" title={summary}>{summary}</span>
        )}
        {drift ? (
          checkerId && onOpenChecker ? (
            <button
              type="button"
              className={badgeClass}
              title={badgeTitle}
              aria-label={`${driftText(drift)}. ${t('drift.openChecker')}`}
              onClick={() => onOpenChecker(checkerId)}
            >
              <IconTarget size={10} />
              <span>{driftText(drift)}</span>
            </button>
          ) : (
            <span className={badgeClass} title={badgeTitle}>
              <IconTarget size={10} />
              <span>{driftText(drift)}</span>
            </span>
          )
        ) : null}
      </div>
      {open && hasDetails ? (
        <div className="trc-details">
          {drift?.summary && drift.summary !== summary ? <p className="trc-verdict-summary">{drift.summary}</p> : null}
          <DetailSection label={t('thin.evidence')} items={result?.evidence ?? []} evidence />
          <DetailSection label={t('thin.verified')} items={result?.verified ?? []} />
          <DetailSection label={t('thin.unverified')} items={result?.unverified ?? []} />
          <DetailSection label={t('thin.risks')} items={risks} />
        </div>
      ) : null}
    </div>
  );
}
