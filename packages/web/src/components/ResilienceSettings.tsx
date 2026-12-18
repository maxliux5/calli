import { useEffect, useState } from 'react';
import type { Api, ResilienceSettings as Value } from '../api';
import { t } from '../i18n';
import './resilience-settings.css';

const RETRY_OPTIONS = [1, 2, 3] as const;
const DELAY_OPTIONS = [10, 15, 30, 60] as const;

function Choice<T extends number>({ label, value, options, disabled, format, testId, onChange }: {
  label: string;
  value: T;
  options: readonly T[];
  disabled?: boolean;
  format: (value: T) => string;
  testId: string;
  onChange: (value: T) => void;
}) {
  return <div className="resilience-choice">
    <span>{label}</span>
    <div className="resilience-segmented" role="group" aria-label={label}>
      {options.map(option => <button type="button" key={option} data-resilience={testId} data-value={option}
        aria-pressed={value === option} disabled={disabled} onClick={() => onChange(option)}>
        {format(option)}
      </button>)}
    </div>
  </div>;
}

/** Independent save-on-click panel embedded beside the handover order. */
export function ResilienceSettings({ api }: { api: Api }) {
  const [value, setValue] = useState<Value | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let live = true;
    setError('');
    void api.resilienceSettings().then(next => { if (live) setValue(next); })
      .catch(e => { if (live) setError(String(e)); });
    return () => { live = false; };
  }, [api, attempt]);

  const update = async (patch: Partial<Value>) => {
    if (!value || busy) return;
    const previous = value;
    const next = { ...value, ...patch };
    setValue(next); setBusy(true); setError(''); setSaved(false);
    try {
      const stored = await api.saveResilienceSettings(next);
      setValue(stored); setSaved(true);
    } catch (e) {
      setValue(previous); setError(String(e));
    } finally { setBusy(false); }
  };

  return <section className="resilience-settings" aria-labelledby="resilience-title" data-testid="resilience-settings">
    <div className="resilience-head">
      <div>
        <h3 id="resilience-title">{t('resilience.title')}</h3>
        <p>{t('resilience.hint')}</p>
      </div>
      <span className="resilience-saved" role="status">{saved && !error ? t('settings.saved') : ''}</span>
    </div>
    {!value && !error && <p role="status" className="resilience-loading">{t('common.loading')}</p>}
    {error && <p className="panel-error" role="alert">{error} <button type="button" className="ghost" onClick={() => setAttempt(n => n + 1)}>{t('common.retry')}</button></p>}
    {value && <>
      <div className="auto-setting-line">
        <span>{t('resilience.enabled')}<small>{t('resilience.enabledHint')}</small></span>
        <button type="button" className="auto-toggle" data-resilience="enabled" role="switch" aria-checked={value.enabled}
          disabled={busy} onClick={() => void update({ enabled: !value.enabled })}>
          {t(value.enabled ? 'auto.on' : 'auto.off')}
        </button>
      </div>
      <div className={`resilience-options${value.enabled ? '' : ' is-off'}`}>
        <Choice label={t('resilience.maxRetries')} value={value.maxRetries} options={RETRY_OPTIONS}
          disabled={!value.enabled || busy} testId="maxRetries" format={n => t('resilience.retryCount', n)}
          onChange={maxRetries => void update({ maxRetries })} />
        <Choice label={t('resilience.baseDelay')} value={value.baseDelaySeconds} options={DELAY_OPTIONS}
          disabled={!value.enabled || busy} testId="baseDelaySeconds" format={n => t('resilience.seconds', n)}
          onChange={baseDelaySeconds => void update({ baseDelaySeconds })} />
      </div>
      <div className="auto-setting-line">
        <span>{t('resilience.failover')}<small>{t('resilience.failoverHint')}</small></span>
        <button type="button" className="auto-toggle" data-resilience="failoverOnExhausted" role="switch"
          aria-checked={value.failoverOnExhausted} disabled={!value.enabled || busy}
          onClick={() => void update({ failoverOnExhausted: !value.failoverOnExhausted })}>
          {t(value.failoverOnExhausted ? 'auto.on' : 'auto.off')}
        </button>
      </div>
    </>}
  </section>;
}
