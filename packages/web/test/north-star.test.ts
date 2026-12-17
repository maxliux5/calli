import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  NorthStarCardView,
  initialNorthStarCardState,
  northStarCardReducer,
  northStarRateText,
  type NorthStarCardState,
} from '../src/components/NorthStarCard.js';
import { setLocale, t } from '../src/i18n/index.js';
import type {
  NorthStarAvailability,
  NorthStarCoverage,
  NorthStarReport,
  NorthStarSummary,
} from '../src/api.js';

setLocale('zh');

const ISO = '2026-12-17T07:00:00.000Z';
const recordingSince = '2026-12-10T00:00:00.000Z';

function availability(over: Partial<NorthStarAvailability> = {}): NorthStarAvailability {
  return { attempts: 4, ok: 3, failed: 1, interrupted: 0, unknown: 0, rate: 0.75, ...over };
}

function coverage(over: Partial<NorthStarCoverage> = {}): NorthStarCoverage {
  return {
    beforeSince: false,
    gaps: [],
    push: { state: 'complete', startedAt: recordingSince, retained: 0, limit: 20 },
    ...over,
  };
}

function summary(over: Partial<NorthStarSummary> = {}): NorthStarSummary {
  return {
    days: 1,
    since: '2026-12-16T16:00:00.000Z',
    until: ISO,
    date: '2026-12-17',
    recordingSince,
    partial: false,
    coverage: coverage(),
    interruptions: {
      total: 5,
      totalLowerBound: false,
      pushNotices: 2,
      supervisorHandled: 2,
      pendingApprovals: { count: 1, oldestWaitSec: 5400 },
    },
    availability: availability(),
    ...over,
  };
}

function report(days: 1 | 7 = 1, over: Partial<NorthStarReport> = {}): NorthStarReport {
  const core = availability();
  return {
    days,
    since: days === 7 ? '2026-12-10T16:00:00.000Z' : '2026-12-16T16:00:00.000Z',
    until: ISO,
    date: '2026-12-17',
    recordingSince,
    partial: false,
    coverage: coverage(),
    interruptions: {
      total: 5,
      totalLowerBound: false,
      approvals: 2,
      questions: 1,
      pushNotices: 1,
      knownPushNotices: 1,
      errorAttention: 1,
      supervisorHandled: 2,
      mutedChildSaved: null,
      repeatedSources: 1,
      repeatedItems: 2,
      pendingApprovals: { count: 1, oldestWaitSec: 5400 },
      topSources: [{ threadId: 'thread-1', title: 'Build', category: 'mainOrSupervising', count: 3 }],
    },
    availability: {
      ...core,
      byScope: {
        mainOrSupervising: availability({ attempts: 2, ok: 2, failed: 0, rate: 1 }),
        worker: availability({ attempts: 1, ok: 1, failed: 0, rate: 1 }),
        other: availability({ attempts: 1, ok: 0, failed: 1, rate: 0 }),
      },
      byAgent: [{ agent: 'claude', ...core }],
      failureReasons: { timeout: 0, quota: 1, offline: 0, auth: 0, other: 0 },
    },
    daily: Array.from({ length: days }, (_, i) => ({
      date: `2026-12-${String(17 - (days - 1 - i)).padStart(2, '0')}`,
      since: ISO,
      until: ISO,
      partial: false,
      interruptions: {
        total: i === days - 1 ? 5 : 0,
        totalLowerBound: false,
        approvals: i === days - 1 ? 2 : 0,
        questions: i === days - 1 ? 1 : 0,
        pushNotices: i === days - 1 ? 1 : 0,
        knownPushNotices: i === days - 1 ? 1 : 0,
        errorAttention: i === days - 1 ? 1 : 0,
        supervisorHandled: 0,
        repeatedSources: 0,
        repeatedItems: 0,
      },
      availability: availability({ attempts: i === days - 1 ? 4 : 0, ok: i === days - 1 ? 3 : 0, failed: i === days - 1 ? 1 : 0, rate: i === days - 1 ? 0.75 : null }),
    })),
    ...over,
  };
}

function ready(state: NorthStarCardState, value = summary()): NorthStarCardState {
  return northStarCardReducer(state, { type: 'summary-ready', report: value });
}

function render(state: NorthStarCardState, onOpenThread?: (id: string) => void): string {
  return renderToStaticMarkup(createElement(NorthStarCardView, {
    state,
    dispatch: () => undefined,
    ...(onOpenThread ? { onOpenThread } : {}),
  }));
}

function testValue(html: string, id: string): string | null {
  const match = html.match(new RegExp(`data-testid="${id}"[^>]*>([^<]*)<`));
  return match ? match[1] : null;
}

test('the collapsed card shows the two headline numbers and the two key helpers', () => {
  const loading = render(initialNorthStarCardState);
  assert.ok(loading.includes('data-testid="ns-rate" data-state="loading"'));
  const failed = render(northStarCardReducer(initialNorthStarCardState, { type: 'summary-error' }));
  assert.ok(failed.includes('data-testid="ns-rate" data-state="error"'));

  const html = render(ready(initialNorthStarCardState));
  assert.equal(testValue(html, 'ns-interruptions'), '5');
  assert.equal(testValue(html, 'ns-rate'), '75%');
  assert.equal(testValue(html, 'ns-supervisor'), '2');
  assert.equal(testValue(html, 'ns-pending'), '1');
  assert.ok(html.includes(t('northStar.noPending')) === false);
  assert.ok(html.includes(t('northStar.wait.hours', 1)));
  assert.ok(!html.includes('north-star-range'), 'details stay closed');
});

test('partial coverage marks the total as a lower bound and explains the gaps', () => {
  const value = summary({
    partial: true,
    coverage: coverage({ beforeSince: true, gaps: ['before_recording', 'push_history'], push: { state: 'partial', startedAt: ISO, retained: 20, limit: 20 } }),
    interruptions: {
      total: 5, totalLowerBound: true, pushNotices: null, supervisorHandled: 2,
      pendingApprovals: { count: 0, oldestWaitSec: null },
    },
  });
  const html = render(ready(initialNorthStarCardState, value));
  assert.equal(testValue(html, 'ns-interruptions'), '≥5');
  assert.ok(html.includes(t('northStar.partial')));
  assert.ok(html.includes(t('northStar.gap.beforeRecordingShort')));
  assert.ok(html.includes(t('northStar.gap.pushHistoryShort')));
});

test('unknown availability and push history are distinct from reported zero', () => {
  const zero = summary({
    interruptions: { total: 0, totalLowerBound: false, pushNotices: 0, supervisorHandled: 0, pendingApprovals: { count: 0, oldestWaitSec: null } },
    availability: availability({ attempts: 2, ok: 0, failed: 2, rate: 0 }),
  });
  const zeroHtml = render(ready(initialNorthStarCardState, zero));
  assert.equal(testValue(zeroHtml, 'ns-rate'), '0%');
  assert.equal(testValue(zeroHtml, 'ns-interruptions'), '0');

  const unknown = summary({
    partial: true,
    coverage: coverage({ gaps: ['push_unavailable'], push: { state: 'unavailable', startedAt: null, retained: 0, limit: 20 } }),
    interruptions: { total: 0, totalLowerBound: true, pushNotices: null, supervisorHandled: 0, pendingApprovals: { count: 0, oldestWaitSec: null } },
    availability: availability({ attempts: 0, ok: 0, failed: 0, interrupted: 0, unknown: 0, rate: null }),
  });
  const expanded = northStarCardReducer(ready(initialNorthStarCardState, unknown), { type: 'toggle' });
  const withDetail = northStarCardReducer(expanded, {
    type: 'detail-ready',
    report: report(1, {
      partial: true,
      coverage: unknown.coverage,
      availability: { ...report().availability, attempts: 0, ok: 0, failed: 0, interrupted: 0, unknown: 0, rate: null },
      interruptions: { ...report().interruptions, pushNotices: null, mutedChildSaved: null },
    }),
  });
  const unknownHtml = render(withDetail);
  assert.equal(testValue(unknownHtml, 'ns-rate'), '—');
  assert.ok(unknownHtml.includes(t('northStar.noAttempts')));
  assert.ok(unknownHtml.includes('data-testid="ns-rate" data-state="unknown"'));
  assert.ok(unknownHtml.includes(t('northStar.notRecorded')), 'null push and muted counts are labelled not recorded');
  assert.equal(northStarRateText(null), '—');
  assert.equal(northStarRateText(0), '0%');
});

test('expanding loads detail and switching to seven days replaces it with seven daily rows', () => {
  let state = ready(initialNorthStarCardState);
  state = northStarCardReducer(state, { type: 'toggle' });
  assert.equal(state.expanded, true);
  assert.equal(state.detailStatus, 'loading');
  assert.ok(render(state).includes(t('northStar.loadingDetails')));

  state = northStarCardReducer(state, { type: 'detail-ready', report: report(1) });
  assert.equal(state.detailStatus, 'ready');
  let html = render(state, () => undefined);
  assert.ok(html.includes(t('northStar.categories')));
  assert.ok(html.includes('Build'));
  assert.ok(html.includes(t('northStar.scope.mainOrSupervising')));
  assert.ok(html.includes(t('northStar.reason.quota')));

  state = northStarCardReducer(state, { type: 'range', days: 7 });
  assert.equal(state.range, 7);
  assert.equal(state.detail, null);
  assert.equal(state.detailStatus, 'loading');
  assert.equal(state.summary?.days, 1);
  const switching = render(state);
  assert.ok(switching.includes('data-testid="ns-headline-range" data-days="1"'), 'the old headline keeps its real range while seven-day detail loads');
  const failedRange = northStarCardReducer(state, { type: 'detail-error' });
  assert.ok(render(failedRange).includes('data-testid="ns-headline-range" data-days="1"'), 'a failed range switch does not relabel one-day numbers as seven-day');

  state = northStarCardReducer(state, { type: 'detail-ready', report: report(7) });
  assert.equal(state.summary?.days, 7, 'headline numbers follow the selected range');
  const week = render(state);
  assert.ok(week.includes('data-testid="ns-headline-range" data-days="7"'));
  html = render(state);
  assert.ok(html.includes('north-star-daily'));
  assert.equal((html.match(/data-testid="ns-day-row"/g) ?? []).length, 7);
  assert.equal(state.detail?.daily.length, 7);
});
