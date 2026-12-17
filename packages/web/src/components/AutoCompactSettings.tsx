import { useEffect, useState } from 'react';
import type { Api, CompactionSettings } from '../api';
import { t } from '../i18n';
import { IconChevron } from './icons';
import './auto-compact-settings.css';

type NumericKey = 'mainSoftWindowTokens' | 'idleMinutes' | 'idleTokens';

const FIELDS: Array<{
  key: NumericKey;
  label: 'compaction.softLimit' | 'compaction.idleMinutes' | 'compaction.idleTokens';
  min: number;
  max: number;
  allowZero?: boolean;
}> = [
  { key: 'mainSoftWindowTokens', label: 'compaction.softLimit', min: 100_000, max: 10_000_000, allowZero: true },
  { key: 'idleMinutes', label: 'compaction.idleMinutes', min: 1, max: 1_440 },
  { key: 'idleTokens', label: 'compaction.idleTokens', min: 50_000, max: 10_000_000 },
];

type Drafts = Record<NumericKey, string>;
const draftsOf = (value: CompactionSettings): Drafts => ({
  mainSoftWindowTokens: String(value.mainSoftWindowTokens),
  idleMinutes: String(value.idleMinutes),
  idleTokens: String(value.idleTokens),
});

export function AutoCompactSettings({ api }: { api: Api }) {
  const [value, setValue] = useState<CompactionSettings | null>(null);
  const [drafts, setDrafts] = useState<Drafts | null>(null);
  const [open, setOpen] = useState(false);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const [retry, setRetry] = useState(0);

  useEffect(() => {
    let live = true;
    setError('');
    void api.compactionSettings().then(saved => {
      if (!live) return;
      setValue(saved);
      setDrafts(draftsOf(saved));
    }).catch(error => { if (live) setError(String(error)); });
    return () => { live = false; };
  }, [api, retry]);

  useEffect(() => {
    if (value) setDrafts(draftsOf(value));
  }, [value]);

  const save = async (patch: Partial<CompactionSettings>): Promise<boolean> => {
    if (saving) return false;
    setSaving(true);
    setError('');
    try {
      const saved = await api.saveCompactionSettings(patch);
      setValue(saved);
      return true;
    } catch (error) {
      setError(String(error));
      return false;
    } finally {
      setSaving(false);
    }
  };

  const commitNumber = async (key: NumericKey, min: number, max: number, allowZero = false) => {
    if (!value || !drafts) return;
    const raw = drafts[key].trim();
    const next = Number(raw);
    if (!/^\d+$/.test(raw) || !Number.isInteger(next) || !(allowZero && next === 0 || next >= min && next <= max)) {
      setError(t('compaction.invalid'));
      return;
    }
    if (next === value[key]) {
      setError('');
      setDrafts(draftsOf(value));
      return;
    }
    await save({ [key]: next });
  };

  return <div className="auto-compact-settings">
    <div className="personal-setting-line general-setting-line">
      <span>{t('compaction.title')}<small>{t('compaction.hint')}</small></span>
      <button type="button" className="personal-switch" role="switch" aria-checked={value?.enabled ?? false}
        aria-label={t('compaction.title')} disabled={!value || saving}
        onClick={() => { if (value) void save({ enabled: !value.enabled }); }}><span /></button>
    </div>
    <button type="button" className="auto-compact-advanced" aria-expanded={open} aria-controls="auto-compact-fields"
      onClick={() => setOpen(shown => !shown)}>
      {t('compaction.advanced')}<IconChevron size={12} open={open} />
    </button>
    {open && value && drafts && <div id="auto-compact-fields" className="auto-compact-fields">
      {FIELDS.map(field => <label key={field.key} className="auto-compact-field">
        <span>{t(field.label)}</span>
        <input type="text" inputMode="numeric" autoComplete="off" value={drafts[field.key]}
          aria-label={t(field.label)} disabled={saving}
          onChange={event => { setError(''); setDrafts({ ...drafts, [field.key]: event.target.value }); }}
          onBlur={() => void commitNumber(field.key, field.min, field.max, field.allowZero)}
          onKeyDown={event => { if (event.key === 'Enter') event.currentTarget.blur(); }} />
      </label>)}
      <p className="panel-hint">{t('compaction.advancedHint')}</p>
    </div>}
    {error && <p className="panel-error" role="alert">{error} {!value && <button className="ghost" onClick={() => setRetry(n => n + 1)}>{t('common.retry')}</button>}</p>}
    {saving && <p className="sr-only" role="status">{t('general.saving')}</p>}
  </div>;
}
