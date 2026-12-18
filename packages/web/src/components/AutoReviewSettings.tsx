import { useEffect, useRef, useState } from 'react';
import type { Api, AutoReviewSettings as Settings, AutoReviewTriggerScope } from '../api';
import { t } from '../i18n';
import './auto-review-settings.css';

const ROUNDS = [1, 2, 3, 4] as const;
const SCOPES: AutoReviewTriggerScope[] = ['worktree_only', 'all_workers'];

function sameSettings(a: Settings | null, b: Settings | null): boolean {
  if (!a || !b) return a === b;
  return a.enabled === b.enabled
    && a.maxRounds === b.maxRounds
    && a.triggerScope === b.triggerScope
    && a.rejectOnP1 === b.rejectOnP1
    && a.reviewerAgent === b.reviewerAgent
    && a.reviewerModel === b.reviewerModel
    && a.reviewerEffort === b.reviewerEffort;
}

export function AutoReviewSettings({ api }: { api: Api }) {
  const [saved, setSaved] = useState<Settings | null>(null);
  const [draft, setDraft] = useState<Settings | null>(null);
  const [saving, setSaving] = useState(false);
  const [savedNotice, setSavedNotice] = useState(false);
  const [error, setError] = useState('');
  const [retry, setRetry] = useState(0);
  const noticeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => () => {
    if (noticeTimer.current) clearTimeout(noticeTimer.current);
  }, []);

  useEffect(() => {
    let alive = true;
    setError('');
    void api.autoReviewSettings()
      .then((value) => {
        if (!alive) return;
        setSaved(value);
        setDraft(value);
      })
      .catch((err) => { if (alive) setError(err instanceof Error ? err.message : String(err)); });
    return () => { alive = false; };
  }, [api, retry]);

  const dirty = !sameSettings(saved, draft);

  const patch = (value: Partial<Settings>) => {
    setDraft((current) => current ? { ...current, ...value } : current);
    setSavedNotice(false);
  };

  const save = async () => {
    if (!draft || saving || !dirty) return;
    setSaving(true);
    setError('');
    try {
      const next = await api.saveAutoReviewSettings(draft);
      setSaved(next);
      setDraft(next);
      setSavedNotice(true);
      if (noticeTimer.current) clearTimeout(noticeTimer.current);
      noticeTimer.current = setTimeout(() => setSavedNotice(false), 2200);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <section className="auto-review-settings" data-testid="auto-review-settings" aria-label={t('autoReview.title')}>
      <div className="auto-review-heading">
        <div className="auto-review-title-block">
          <h3>{t('autoReview.title')}</h3>
          <p>{t('autoReview.hint')}</p>
        </div>
        <button
          type="button"
          className="personal-switch"
          role="switch"
          aria-label={t('autoReview.enabled')}
          aria-checked={draft?.enabled ?? false}
          data-testid="auto-review-enabled"
          disabled={!draft || saving}
          onClick={() => patch({ enabled: !draft?.enabled })}
        >
          <span />
        </button>
      </div>

      {!draft && !error && <p className="auto-review-loading" role="status">{t('common.loading')}</p>}

      {draft && (
        <div className="auto-review-body">
          <div className="auto-review-row">
            <span className="auto-review-label">
              {t('autoReview.maxRounds')}
              <small>{t('autoReview.maxRoundsHint')}</small>
            </span>
            <div className="desk-segment auto-review-rounds" role="group" aria-label={t('autoReview.maxRounds')} data-testid="auto-review-rounds">
              {ROUNDS.map((round) => (
                <button
                  key={round}
                  type="button"
                  data-round={round}
                  aria-pressed={draft.maxRounds === round}
                  disabled={saving}
                  onClick={() => patch({ maxRounds: round })}
                >
                  {t('autoReview.roundOption', round)}
                </button>
              ))}
            </div>
          </div>

          <div className="auto-review-row">
            <span className="auto-review-label">
              {t('autoReview.triggerScope')}
              <small>{t('autoReview.triggerScopeHint')}</small>
            </span>
            <div className="desk-segment auto-review-scopes" role="group" aria-label={t('autoReview.triggerScope')} data-testid="auto-review-scope">
              {SCOPES.map((scope) => (
                <button
                  key={scope}
                  type="button"
                  data-scope={scope}
                  aria-pressed={draft.triggerScope === scope}
                  disabled={saving}
                  onClick={() => patch({ triggerScope: scope })}
                >
                  {t(scope === 'worktree_only' ? 'autoReview.scope.worktree' : 'autoReview.scope.all')}
                </button>
              ))}
            </div>
          </div>

          <div className="personal-setting-line auto-review-p1">
            <span>
              {t('autoReview.rejectOnP1')}
              <small>{t('autoReview.rejectOnP1Hint')}</small>
            </span>
            <button
              type="button"
              className="personal-switch"
              role="switch"
              aria-label={t('autoReview.rejectOnP1')}
              aria-checked={draft.rejectOnP1}
              data-testid="auto-review-reject-p1"
              disabled={saving}
              onClick={() => patch({ rejectOnP1: !draft.rejectOnP1 })}
            >
              <span />
            </button>
          </div>

          <div className="auto-review-actions">
            <span className="auto-review-saved" role="status" data-testid="auto-review-saved">
              {savedNotice ? t('settings.saved') : dirty ? t('autoReview.unsaved') : ''}
            </span>
            <button
              type="button"
              className="primary auto-review-save"
              data-testid="auto-review-save"
              disabled={!dirty || saving}
              onClick={() => void save()}
            >
              {saving ? t('general.saving') : t('autoReview.save')}
            </button>
          </div>
        </div>
      )}

      <p className="panel-hint auto-review-redline">{t('autoReview.redline')}</p>
      {saving && <p className="sr-only" role="status">{t('general.saving')}</p>}
      {error && (
        <p className="panel-error" role="alert">
          {error}{' '}
          {!draft && (
            <button type="button" className="ghost" onClick={() => setRetry((n) => n + 1)}>
              {t('common.retry')}
            </button>
          )}
        </p>
      )}
    </section>
  );
}
