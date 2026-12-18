import { useCallback, useEffect, useRef, useState } from 'react';
import type { Api, ConfirmedReplySettings, ConfirmedReplyStatus, ConfirmedReplyView } from '../api';
import { t } from '../i18n';
import { IconChevron } from './icons';
import { Popover } from './Popover';
import './confirmed-reply-settings.css';

function statusText(status: ConfirmedReplyStatus): string {
  if (status === 'sent') return t('lark.confirmedReply.status.sent');
  if (status === 'failed') return t('lark.confirmedReply.status.failed');
  if (status === 'uncertain') return t('lark.confirmedReply.status.uncertain');
  if (status === 'cancelled') return t('lark.confirmedReply.status.cancelled');
  if (status === 'sending') return t('lark.confirmedReply.status.sending');
  return t('lark.confirmedReply.status.pending');
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Self-contained settings and audit surface for the explicit owner-send gate. */
export function ConfirmedReplySettings({ api }: { api: Api }) {
  const [value, setValue] = useState<ConfirmedReplySettings | null>(null);
  const [hosts, setHosts] = useState<ConfirmedReplyView['hosts']>([]);
  const [records, setRecords] = useState<ConfirmedReplyView['records']>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [saved, setSaved] = useState(false);
  const [showRecords, setShowRecords] = useState(false);
  const ticket = useRef(0);
  const dirty = useRef(false);

  const load = useCallback(async () => {
    const current = ++ticket.current;
    setError('');
    try {
      const view = await api.confirmedReply();
      if (current !== ticket.current) return;
      setValue(current => {
        // A parent health/update can replace the Api instance and rerun this load. Never let
        // the last saved server response erase edits made while that request was in flight.
        if (dirty.current) return current;
        return {
          enabled: view.enabled,
          executor: view.executor,
          ...(view.hostId ? { hostId: view.hostId } : {}),
          command: view.command,
          timeoutSeconds: view.timeoutSeconds,
          maxDraftChars: view.maxDraftChars,
        };
      });
      setHosts(view.hosts);
      setRecords(view.records);
    } catch (reason) {
      if (current === ticket.current) setError(errorText(reason));
    } finally {
      if (current === ticket.current) setLoading(false);
    }
  }, [api]);

  useEffect(() => { void load(); }, [load]);

  const update = (patch: Partial<ConfirmedReplySettings>) => {
    dirty.current = true;
    setValue(current => current ? { ...current, ...patch } : current);
    setSaved(false);
  };

  const save = async () => {
    if (!value || busy) return;
    if (value.enabled && !value.command.trim()) { setError(t('lark.confirmedReply.commandRequired')); return; }
    if (value.enabled && value.executor === 'remote' && !value.hostId) { setError(t('lark.confirmedReply.hostRequired')); return; }
    if (!Number.isInteger(value.timeoutSeconds) || value.timeoutSeconds < 5 || value.timeoutSeconds > 120
      || !Number.isInteger(value.maxDraftChars) || value.maxDraftChars < 80 || value.maxDraftChars > 2000
      || (value.hostId && !/^[\w.-]{1,64}$/.test(value.hostId))) {
      setError(t('lark.confirmedReply.invalidRanges'));
      return;
    }
    setBusy(true); setError(''); setSaved(false);
    try {
      await api.saveConfirmedReply(value);
      dirty.current = false;
      setSaved(true);
      await load();
    } catch (reason) {
      setError(errorText(reason));
    } finally {
      setBusy(false);
    }
  };

  const cancel = async (draftId: string) => {
    if (busy) return;
    setBusy(true); setError('');
    try {
      await api.cancelConfirmedReply(draftId);
      await load();
    } catch (reason) {
      setError(errorText(reason));
    } finally {
      setBusy(false);
    }
  };

  return <section className="confirmed-reply" aria-label={t('lark.confirmedReply.title')}>
    <div className="personal-setting-line confirmed-reply-head">
      <span>{t('lark.confirmedReply.title')}<small>{t('lark.confirmedReply.hint')}</small></span>
      <button className="personal-switch" role="switch" aria-label={t('lark.confirmedReply.enabled')}
        aria-checked={value?.enabled ?? false} disabled={!value || busy}
        onClick={() => update({ enabled: !value?.enabled })}><span /></button>
    </div>
    {loading && <p className="settings-hint" role="status">{t('common.loading')}</p>}
    {!loading && !value && <p className="panel-error" role="alert">
      {error || t('lark.confirmedReply.loadError')} <button className="ghost" onClick={() => void load()}>{t('common.retry')}</button>
    </p>}
    {value && <>
      <p className="confirmed-reply-security">
        <strong>{t('lark.confirmedReply.securityTitle')}</strong>
        <span>{t('lark.confirmedReply.security')}</span>
      </p>
      {value.enabled && <div className="confirmed-reply-body">
        <div className="personal-setting-line">
          <span>{t('lark.confirmedReply.executor')}<small>{t('lark.confirmedReply.executorHint')}</small></span>
          <Popover label={t('lark.confirmedReply.executor')} placement="below" align="end" panelClassName="personal-models"
            triggerClassName="context-btn confirmed-reply-executor" disabled={busy}
            trigger={<>{value.executor === 'local' ? t('lark.confirmedReply.local') : t('lark.confirmedReply.remote')}<IconChevron size={13} open /></>}>
            {close => <>
              <button className="pop-item compact" role="menuitemradio" aria-checked={value.executor === 'local'}
                onClick={() => { close(); update({ executor: 'local' }); }}>{t('lark.confirmedReply.local')}</button>
              <button className="pop-item compact" role="menuitemradio" aria-checked={value.executor === 'remote'}
                onClick={() => { close(); update({ executor: 'remote' }); }}>{t('lark.confirmedReply.remote')}</button>
            </>}
          </Popover>
        </div>

        {value.executor === 'remote' && <label className="personal-setting-line confirmed-reply-field">
          <span>{t('lark.confirmedReply.host')}<small>{t('lark.confirmedReply.hostHint')}</small></span>
          <span className="confirmed-reply-host-input">
            <input value={value.hostId ?? ''} disabled={busy} spellCheck={false} autoComplete="off" maxLength={64}
              aria-label={t('lark.confirmedReply.host')} placeholder={t('lark.confirmedReply.hostPlaceholder')}
              onChange={event => update({ hostId: event.target.value.trim() })} />
            {hosts.length > 0 && <Popover label={t('lark.confirmedReply.host')} placement="below" align="end" panelClassName="personal-models"
              triggerClassName="context-btn" disabled={busy}
              trigger={<IconChevron size={13} open />}>
              {close => hosts.map(host => <button key={host.id} className="pop-item compact" role="menuitemradio"
                aria-checked={value.hostId === host.id}
                onClick={() => { close(); update({ hostId: host.id }); }}>
                <span>{host.label || host.id}</span>
                <small>{host.status === 'online' ? t('lark.selfTriggers.hostOnline') : host.status === 'connecting' ? t('lark.selfTriggers.hostConnecting') : t('lark.selfTriggers.hostOffline')}</small>
              </button>)}
            </Popover>}
          </span>
        </label>}

        <label className="personal-setting-line confirmed-reply-field">
          <span>{t('lark.confirmedReply.command')}<small>{t('lark.confirmedReply.commandHint')}</small></span>
          <input value={value.command} disabled={busy} spellCheck={false} autoComplete="off" maxLength={500}
            aria-label={t('lark.confirmedReply.command')} placeholder={t('lark.confirmedReply.commandPlaceholder')}
            onChange={event => update({ command: event.target.value })} />
        </label>

        <div className="confirmed-reply-numbers">
          <label>
            <span>{t('lark.confirmedReply.timeout')}</span>
            <input value={value.timeoutSeconds} disabled={busy} inputMode="numeric"
              aria-label={t('lark.confirmedReply.timeout')}
              onChange={event => update({ timeoutSeconds: Number(event.target.value) })} />
            <small>{t('lark.confirmedReply.timeoutHint')}</small>
          </label>
          <label>
            <span>{t('lark.confirmedReply.maxChars')}</span>
            <input value={value.maxDraftChars} disabled={busy} inputMode="numeric"
              aria-label={t('lark.confirmedReply.maxChars')}
              onChange={event => update({ maxDraftChars: Number(event.target.value) })} />
            <small>{t('lark.confirmedReply.maxCharsHint')}</small>
          </label>
        </div>
      </div>}

      <div className="confirmed-reply-actions">
        <button className="text-btn" aria-expanded={showRecords} onClick={() => setShowRecords(!showRecords)}>
          {t('lark.confirmedReply.audit')}<IconChevron size={12} open={showRecords} />
        </button>
        <span role="status">{saved ? t('settings.saved') : ''}</span>
        <button className="primary" disabled={busy} onClick={() => void save()}>{t(busy ? 'general.saving' : 'lark.confirmedReply.save')}</button>
      </div>

      {showRecords && <div className="confirmed-reply-records">
        {records.length === 0 && <p>{t('lark.confirmedReply.auditEmpty')}</p>}
        {records.map(record => <div key={record.draftId}>
          <time>{new Date(record.updatedAt).toLocaleString()}</time>
          <span className="confirmed-reply-target">{record.sourceChatName || t('lark.confirmedReply.unknownTarget')}</span>
          <span className={`confirmed-reply-status confirmed-reply-status-${record.status}`}>{statusText(record.status)}</span>
          {record.errorCode && <code>{t('lark.confirmedReply.errorCode', record.errorCode)}</code>}
          {(record.status === 'pending' || record.status === 'failed') && <button className="ghost" disabled={busy}
            onClick={() => void cancel(record.draftId)}>{t('lark.confirmedReply.cancel')}</button>}
        </div>)}
      </div>}
    </>}
    {error && value && <p className="panel-error" role="alert">{error}</p>}
  </section>;
}
