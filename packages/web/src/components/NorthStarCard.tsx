import { useEffect, useReducer, useRef } from 'react';
import type { Api, NorthStarDays, NorthStarReport, NorthStarSummary } from '../api';
import { formatDate, formatDateTime, formatNumber, t } from '../i18n';
import { IconChevron, IconRefresh } from './icons';

/**
 * The compact readout loads a summary first. Full categories, sources, per-agent rows and daily
 * values are requested only after the person expands the card, and the seven-day report is a
 * separate request from today's detail.
 */

export interface NorthStarCardState {
  summaryStatus: 'loading' | 'ready' | 'error';
  summary: NorthStarSummary | null;
  summaryAttempt: number;
  expanded: boolean;
  range: NorthStarDays;
  detailStatus: 'idle' | 'loading' | 'ready' | 'error';
  detail: NorthStarReport | null;
  detailAttempt: number;
}

export const initialNorthStarCardState: NorthStarCardState = {
  summaryStatus: 'loading',
  summary: null,
  summaryAttempt: 0,
  expanded: false,
  range: 1,
  detailStatus: 'idle',
  detail: null,
  detailAttempt: 0,
};

export type NorthStarCardAction =
  | { type: 'summary-ready'; report: NorthStarSummary }
  | { type: 'summary-error' }
  | { type: 'summary-retry' }
  | { type: 'toggle' }
  | { type: 'range'; days: NorthStarDays }
  | { type: 'detail-ready'; report: NorthStarReport }
  | { type: 'detail-error' }
  | { type: 'detail-retry' };

export function northStarCardReducer(state: NorthStarCardState, action: NorthStarCardAction): NorthStarCardState {
  switch (action.type) {
    case 'summary-ready':
      return { ...state, summaryStatus: 'ready', summary: action.report };
    case 'summary-error':
      return { ...state, summaryStatus: 'error' };
    case 'summary-retry':
      return { ...state, summaryStatus: 'loading', summaryAttempt: state.summaryAttempt + 1 };
    case 'toggle': {
      if (state.expanded) return { ...state, expanded: false };
      const needsDetail = !state.detail;
      return {
        ...state,
        expanded: true,
        detailStatus: needsDetail ? 'loading' : state.detailStatus,
        detailAttempt: needsDetail ? state.detailAttempt + 1 : state.detailAttempt,
      };
    }
    case 'range':
      if (action.days === state.range) return state;
      return {
        ...state,
        range: action.days,
        detail: null,
        detailStatus: 'loading',
        detailAttempt: state.detailAttempt + 1,
      };
    case 'detail-ready':
      return { ...state, detailStatus: 'ready', detail: action.report, summary: summaryOf(action.report), summaryStatus: 'ready' };
    case 'detail-error':
      return { ...state, detailStatus: 'error' };
    case 'detail-retry':
      return { ...state, detailStatus: 'loading', detailAttempt: state.detailAttempt + 1 };
  }
}

export function northStarRateText(rate: number | null): string {
  return rate === null ? '—' : `${Math.round(rate * 100)}%`;
}

/** The full report also refreshes the headline row after a range switch. */
function summaryOf(report: NorthStarReport): NorthStarSummary {
  return {
    days: report.days,
    since: report.since,
    until: report.until,
    date: report.date,
    recordingSince: report.recordingSince,
    partial: report.partial,
    coverage: report.coverage,
    interruptions: {
      total: report.interruptions.total,
      totalLowerBound: report.interruptions.totalLowerBound,
      pushNotices: report.interruptions.pushNotices,
      supervisorHandled: report.interruptions.supervisorHandled,
      pendingApprovals: report.interruptions.pendingApprovals,
    },
    availability: {
      attempts: report.availability.attempts,
      ok: report.availability.ok,
      failed: report.availability.failed,
      interrupted: report.availability.interrupted,
      unknown: report.availability.unknown,
      rate: report.availability.rate,
    },
  };
}

export function northStarWaitText(seconds: number | null): string | null {
  if (seconds === null) return null;
  if (seconds < 60) return t('northStar.wait.seconds', seconds);
  if (seconds < 3600) return t('northStar.wait.minutes', Math.floor(seconds / 60));
  if (seconds < 86400) return t('northStar.wait.hours', Math.floor(seconds / 3600));
  return t('northStar.wait.days', Math.floor(seconds / 86400));
}

const scopeLabel = {
  mainOrSupervising: 'northStar.scope.mainOrSupervising',
  worker: 'northStar.scope.worker',
  other: 'northStar.scope.other',
} as const;

const reasonLabel = {
  timeout: 'northStar.reason.timeout',
  quota: 'northStar.reason.quota',
  offline: 'northStar.reason.offline',
  auth: 'northStar.reason.auth',
  other: 'northStar.reason.other',
} as const;

function gapText(gap: NorthStarSummary['coverage']['gaps'][number], short: boolean, recordingSince: string): string {
  if (gap === 'before_recording') {
    return short
      ? t('northStar.gap.beforeRecordingShort')
      : t('northStar.gap.beforeRecording', formatDateTime(recordingSince));
  }
  if (gap === 'push_history') return t(short ? 'northStar.gap.pushHistoryShort' : 'northStar.gap.pushHistory');
  return t(short ? 'northStar.gap.pushUnavailableShort' : 'northStar.gap.pushUnavailable');
}

function GapList({ report, short = false }: { report: NorthStarSummary | NorthStarReport; short?: boolean }) {
  if (!report.partial) return null;
  return <ul className={`north-star-gaps${short ? ' short' : ''}`}>
    {report.coverage.gaps.map(gap => <li key={gap}>{gapText(gap, short, report.recordingSince)}</li>)}
  </ul>;
}

function DetailValue({ label, value, unknown, hint, testId }: {
  label: string;
  value: number | null;
  unknown?: boolean;
  hint?: string;
  testId?: string;
}) {
  return <div className="north-star-detail-metric">
    <dt>{label}</dt>
    <dd data-testid={testId} data-state={value === null ? 'unknown' : 'known'}>
      {value === null ? '—' : formatNumber(value)}
    </dd>
    <small>{value === null && unknown && !hint ? t('northStar.notRecorded') : hint}</small>
  </div>;
}

export function NorthStarCardView({ state, dispatch, onOpenThread }: {
  state: NorthStarCardState;
  dispatch: (action: NorthStarCardAction) => void;
  onOpenThread?: (threadId: string) => void;
}) {
  const summary = state.summary;
  const pending = summary?.interruptions.pendingApprovals;
  const pendingWait = northStarWaitText(pending?.oldestWaitSec ?? null);
  const backlog = Boolean(pending && pending.count > 0 && ((pending.oldestWaitSec ?? 0) >= 3600 || pending.count >= 3));
  const total = summary ? `${summary.interruptions.totalLowerBound ? '≥' : ''}${formatNumber(summary.interruptions.total)}` : '—';
  const rate = northStarRateText(summary?.availability.rate ?? null);
  const headlineDays = summary?.days ?? 1;
  const rateState = !summary
    ? state.summaryStatus === 'error' ? 'error' : 'loading'
    : summary.availability.rate === null ? 'unknown' : 'known';
  const summaryHint = state.summaryStatus === 'loading'
    ? t('northStar.loading')
    : state.summaryStatus === 'error'
      ? t('northStar.loadFailed')
      : summary?.availability.attempts === 0
        ? t('northStar.noAttempts')
        : summary
          ? t('northStar.attempts', summary.availability.ok, summary.availability.attempts)
          : '';

  return <section className="north-star" aria-labelledby="north-star-title">
    <header className="north-star-head">
      <div className="north-star-heading">
        <h2 id="north-star-title">{t('northStar.title')}</h2>
        <span data-testid="ns-headline-range" data-days={headlineDays}>{headlineDays === 1 ? t('northStar.today') : t('northStar.last7')}</span>
      </div>
      <button type="button" className="north-star-toggle" aria-expanded={state.expanded}
        onClick={() => dispatch({ type: 'toggle' })}>
        {state.expanded ? t('northStar.collapse') : t('northStar.details')}
        <IconChevron size={13} open={state.expanded} />
      </button>
    </header>

    <div className="north-star-kpis">
      <div className="north-star-kpi north-star-kpi-main">
        <span>{t('northStar.interruptions')}</span>
        <strong data-testid="ns-interruptions" data-state={summary ? 'known' : state.summaryStatus === 'error' ? 'error' : 'loading'}
          data-lower-bound={summary?.interruptions.totalLowerBound ? 'true' : undefined}>{total}</strong>
        <small>{summary?.interruptions.totalLowerBound ? t('northStar.partial') : t('northStar.countedSources')}</small>
      </div>
      <div className="north-star-kpi north-star-kpi-main">
        <span>{t('northStar.availability')}</span>
        <strong data-testid="ns-rate" data-state={rateState}>{rate}</strong>
        <small>{summaryHint}</small>
      </div>
      <div className="north-star-kpi">
        <span>{t('northStar.supervisorSaved')}</span>
        <strong data-testid="ns-supervisor">{summary ? formatNumber(summary.interruptions.supervisorHandled) : '—'}</strong>
        <small>{t('northStar.supervisorHint')}</small>
      </div>
      <div className={`north-star-kpi${backlog ? ' north-star-backlog' : ''}`}>
        <span>{t('northStar.pendingApprovals')}</span>
        <strong data-testid="ns-pending">{pending ? formatNumber(pending.count) : '—'}</strong>
        <small>{pending?.count ? pendingWait : t('northStar.noPending')}</small>
      </div>
    </div>

    {state.summaryStatus === 'error' && <div className="north-star-error" role="alert">
      <span>{t('northStar.loadFailed')}</span>
      <button type="button" onClick={() => dispatch({ type: 'summary-retry' })}>
        <IconRefresh size={13} />{t('northStar.retry')}
      </button>
    </div>}
    {summary?.partial && <GapList report={summary} short />}

    {state.expanded && <div className="north-star-details">
      <div className="north-star-range" role="group" aria-label={t('northStar.range')}>
        {([1, 7] as const).map(days => <button key={days} type="button" aria-pressed={state.range === days}
          className={state.range === days ? 'selected' : ''} onClick={() => dispatch({ type: 'range', days })}>
          {days === 1 ? t('northStar.today') : t('northStar.last7')}
        </button>)}
      </div>

      {state.detailStatus === 'loading' && <p className="north-star-status" role="status">{t('northStar.loadingDetails')}</p>}
      {state.detailStatus === 'error' && <div className="north-star-error" role="alert">
        <span>{t('northStar.detailLoadFailed')}</span>
        <button type="button" onClick={() => dispatch({ type: 'detail-retry' })}>
          <IconRefresh size={13} />{t('northStar.retry')}
        </button>
      </div>}

      {state.detail && state.detailStatus === 'ready' && <>
        <section className="north-star-section">
          <h3>{t('northStar.categories')}</h3>
          <dl className="north-star-detail-grid">
            <DetailValue label={t('northStar.approvals')} value={state.detail.interruptions.approvals} />
            <DetailValue label={t('northStar.questions')} value={state.detail.interruptions.questions} />
            <DetailValue label={t('northStar.pushNotices')} value={state.detail.interruptions.pushNotices} unknown
              hint={state.detail.interruptions.pushNotices === null && state.detail.interruptions.knownPushNotices > 0
                ? t('northStar.knownPush', state.detail.interruptions.knownPushNotices)
                : undefined} />
            <DetailValue label={t('northStar.errorAttention')} value={state.detail.interruptions.errorAttention} />
          </dl>
        </section>

        <section className="north-star-section">
          <h3>{t('northStar.excluded')}</h3>
          <dl className="north-star-detail-grid">
            <DetailValue label={t('northStar.supervisorSaved')} value={state.detail.interruptions.supervisorHandled} />
            <DetailValue label={t('northStar.repeatedSources')} value={state.detail.interruptions.repeatedSources} />
            <DetailValue label={t('northStar.repeatedItems')} value={state.detail.interruptions.repeatedItems}
              hint={t('northStar.repeatedItemsHint', state.detail.interruptions.repeatedItems)} />
            <DetailValue label={t('northStar.mutedChildSaved')} value={null} unknown />
          </dl>
          {state.detail.interruptions.pendingApprovals.count > 0 && <p className="north-star-note">
            {t('northStar.pendingOldest',
              state.detail.interruptions.pendingApprovals.count,
              northStarWaitText(state.detail.interruptions.pendingApprovals.oldestWaitSec) ?? t('northStar.unknown'))}
          </p>}
        </section>

        <section className="north-star-section">
          <h3>{t('northStar.byScope')}</h3>
          <div className="north-star-table-wrap">
            <table className="north-star-table">
              <thead><tr>
                <th>{t('northStar.scopeColumn')}</th>
                <th>{t('northStar.availability')}</th>
                <th>{t('northStar.column.attempts')}</th>
                <th>{t('northStar.column.failed')}</th>
                <th>{t('northStar.column.interrupted')}</th>
                <th>{t('northStar.column.unknown')}</th>
              </tr></thead>
              <tbody>
                {(Object.keys(scopeLabel) as Array<keyof typeof scopeLabel>).map(scope => {
                  const row = state.detail!.availability.byScope[scope];
                  return <tr key={scope}>
                    <th scope="row">{t(scopeLabel[scope])}</th>
                    <td>{northStarRateText(row.rate)}</td>
                    <td>{row.attempts}</td>
                    <td>{row.failed}</td>
                    <td>{row.interrupted}</td>
                    <td>{row.unknown}</td>
                  </tr>;
                })}
              </tbody>
            </table>
          </div>
        </section>

        {state.detail.availability.byAgent.length > 0 && <section className="north-star-section">
          <h3>{t('northStar.byAgent')}</h3>
          <div className="north-star-table-wrap">
            <table className="north-star-table">
              <thead><tr>
                <th>{t('northStar.agentColumn')}</th>
                <th>{t('northStar.availability')}</th>
                <th>{t('northStar.column.attempts')}</th>
                <th>{t('northStar.column.ok')}</th>
                <th>{t('northStar.column.failed')}</th>
              </tr></thead>
              <tbody>{state.detail.availability.byAgent.map(row => <tr key={row.agent}>
                <th scope="row">{row.agent}</th>
                <td>{northStarRateText(row.rate)}</td>
                <td>{row.attempts}</td>
                <td>{row.ok}</td>
                <td>{row.failed}</td>
              </tr>)}</tbody>
            </table>
          </div>
        </section>}

        <section className="north-star-section">
          <h3>{t('northStar.failureReasons')}</h3>
          {state.detail.availability.failed === 0
            ? <p className="north-star-empty">{t('northStar.noFailures')}</p>
            : <dl className="north-star-reasons">
              {(Object.keys(reasonLabel) as Array<keyof typeof reasonLabel>).map(reason => {
                const count = state.detail!.availability.failureReasons[reason];
                return count > 0 ? <div key={reason}>
                  <dt>{t(reasonLabel[reason])}</dt><dd>{count}</dd>
                </div> : null;
              })}
            </dl>}
        </section>

        <section className="north-star-section">
          <h3>{t('northStar.topSources')}</h3>
          {state.detail.interruptions.topSources.length === 0
            ? <p className="north-star-empty">{t('northStar.noSources')}</p>
            : <ol className="north-star-sources">
              {state.detail.interruptions.topSources.map(source => <li key={source.threadId}>
                {onOpenThread
                  ? <button type="button" onClick={() => onOpenThread(source.threadId)}
                    aria-label={t('northStar.openThread', source.title)}>
                    <span className="north-star-source-title">{source.title}</span>
                    <span className="north-star-source-scope">{t(scopeLabel[source.category])}</span>
                    <strong>{source.count}</strong>
                  </button>
                  : <div>
                    <span className="north-star-source-title">{source.title}</span>
                    <span className="north-star-source-scope">{t(scopeLabel[source.category])}</span>
                    <strong>{source.count}</strong>
                  </div>}
              </li>)}
            </ol>}
        </section>

        {state.range === 7 && <section className="north-star-section">
          <h3>{t('northStar.daily')}</h3>
          <div className="north-star-table-wrap">
            <table className="north-star-table north-star-daily">
              <thead><tr>
                <th>{t('northStar.date')}</th>
                <th>{t('northStar.interruptions')}</th>
                <th>{t('northStar.availability')}</th>
              </tr></thead>
              <tbody>{state.detail.daily.map(day => <tr key={day.date} data-testid="ns-day-row">
                <th scope="row">{formatDate(new Date(`${day.date}T00:00:00`), { month: 'numeric', day: 'numeric' })}</th>
                <td>
                  {day.interruptions.totalLowerBound ? '≥' : ''}{day.interruptions.total}
                  {day.partial && <span className="north-star-day-partial">{t('northStar.partialDay')}</span>}
                </td>
                <td data-state={day.availability.rate === null ? 'unknown' : 'known'}>{northStarRateText(day.availability.rate)}</td>
              </tr>)}</tbody>
            </table>
          </div>
        </section>}

        <section className="north-star-section north-star-coverage">
          <h3>{t('northStar.coverage')}</h3>
          <GapList report={state.detail} />
          {!state.detail.partial && <p className="north-star-note">{t('northStar.coverageComplete')}</p>}
          <p className="north-star-note">{t('northStar.recordingSince', formatDateTime(state.detail.recordingSince))}</p>
          <p className="north-star-note">{t('northStar.gap.mutedChild')}</p>
          <p className="north-star-note">{t('northStar.note.requestEvents')}</p>
        </section>
      </>}
    </div>}
  </section>;
}

export function NorthStarCard({ api, onOpenThread }: { api: Api; onOpenThread?: (threadId: string) => void }) {
  const [state, dispatch] = useReducer(northStarCardReducer, initialNorthStarCardState);
  const summaryDays = useRef(state.summary?.days);
  summaryDays.current = state.summary?.days;

  useEffect(() => {
    if (state.summaryStatus !== 'loading') return;
    let alive = true;
    void api.northStar(1, 'summary')
      .then(report => {
        // A slow first response must not replace a seven-day report already shown in the headline.
        if (alive && !(report.days === 1 && summaryDays.current === 7)) dispatch({ type: 'summary-ready', report });
      })
      .catch(() => { if (alive) dispatch({ type: 'summary-error' }); });
    return () => { alive = false; };
  }, [api, state.summaryStatus, state.summaryAttempt]);

  useEffect(() => {
    if (!state.expanded || state.detailStatus !== 'loading') return;
    let alive = true;
    const days = state.range;
    void api.northStar(days)
      .then(report => { if (alive) dispatch({ type: 'detail-ready', report }); })
      .catch(() => { if (alive) dispatch({ type: 'detail-error' }); });
    return () => { alive = false; };
  }, [api, state.expanded, state.range, state.detailStatus, state.detailAttempt]);

  return <NorthStarCardView state={state} dispatch={dispatch} onOpenThread={onOpenThread} />;
}
