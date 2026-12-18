import { useEffect, useRef, useState } from 'react';
import type { Api, AutoRecommendDelay, AutoRecommendMode, AutoRecommendSettings as Settings } from '../api';
import { t } from '../i18n';
import './auto-recommend-settings.css';

const MODES: AutoRecommendMode[] = ['off', 'countdown', 'immediate'];
const DELAYS: AutoRecommendDelay[] = [30, 60, 180, 300];

function delayLabel(seconds: AutoRecommendDelay): string {
  return seconds < 60
    ? t('autoRecommend.delaySeconds', seconds)
    : t('autoRecommend.delayMinutes', seconds / 60);
}

export function AutoRecommendSettings({ api }: { api: Api }) {
  const [value, setValue] = useState<Settings | null>(null);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [retry, setRetry] = useState(0);
  const savedTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => () => {
    if (savedTimer.current) clearTimeout(savedTimer.current);
  }, []);

  useEffect(() => {
    let live = true;
    setError('');
    void api.autoRecommendSettings().then(saved => {
      if (live) setValue(saved);
    }).catch(error => { if (live) setError(String(error)); });
    return () => { live = false; };
  }, [api, retry]);

  const save = async (patch: Partial<Settings>) => {
    if (!value || saving) return;
    const before = value;
    const next = { ...value, ...patch };
    setValue(next);
    setSaving(true);
    setError('');
    try {
      setValue(await api.saveAutoRecommendSettings(patch));
      setSaved(true);
      if (savedTimer.current) clearTimeout(savedTimer.current);
      savedTimer.current = setTimeout(() => setSaved(false), 1800);
    } catch (error) {
      setSaved(false);
      setValue(before);
      setError(String(error));
    } finally {
      setSaving(false);
    }
  };

  return <div className="auto-recommend-settings" data-auto-recommend-settings>
    <div className="personal-setting-line general-setting-line">
      <span>{t('autoRecommend.title')}
        {saved && <span className="auto-recommend-saved" role="status">{t('settings.saved')}</span>}
        <small>{t('autoRecommend.hint')}</small>
      </span>
      <div className="desk-segment auto-recommend-modes" role="group" aria-label={t('autoRecommend.title')}>
        {MODES.map(mode => <button key={mode} type="button" data-auto-recommend-mode={mode}
          aria-pressed={value?.mode === mode} disabled={!value || saving}
          onClick={() => void save({ mode })}>
          {t(mode === 'off' ? 'autoRecommend.mode.off' : mode === 'countdown' ? 'autoRecommend.mode.countdown' : 'autoRecommend.mode.immediate')}
        </button>)}
      </div>
    </div>
    {value?.mode === 'countdown' && <div className="auto-recommend-delay-row">
      <span id="auto-recommend-delay-label">{t('autoRecommend.delay')}</span>
      <div className="desk-segment auto-recommend-delays" role="group" aria-labelledby="auto-recommend-delay-label">
        {DELAYS.map(seconds => <button key={seconds} type="button" data-auto-recommend-delay={seconds}
          aria-pressed={value.delaySeconds === seconds} disabled={saving}
          onClick={() => void save({ delaySeconds: seconds })}>
          {delayLabel(seconds)}
        </button>)}
      </div>
    </div>}
    <p className="panel-hint auto-recommend-redline">{t('autoRecommend.redlineNote')}</p>
    {error && <p className="panel-error" role="alert">{error} {!value && <button className="ghost" onClick={() => setRetry(n => n + 1)}>{t('common.retry')}</button>}</p>}
    {saving && <p className="sr-only" role="status">{t('general.saving')}</p>}
  </div>;
}
