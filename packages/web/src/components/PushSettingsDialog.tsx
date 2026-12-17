import { useCallback, useEffect, useState } from 'react';
import type { Api, DonePushMode, NativePushStatus, PushQuietHours, PushSettings, PushStatus } from '../api';
import { copyText } from '../clipboard';
import { useIsCompact } from '../hooks';
import { t } from '../i18n';
import { Dialog } from './Dialog';
import { SettingsSection, usePageDraft } from './PageNavigation';
import { Popover } from './Popover';
import { IconCheck, IconChevron, IconClock, IconCopy, IconLock } from './icons';
import './push-settings.css';

const DONE_MODES: DonePushMode[] = ['off', 'long', 'always'];
const NUDGE_OPTIONS = [0, 15, 30, 60, 120];
const HOURS = Array.from({ length: 24 }, (_, h) => `${String(h).padStart(2, '0')}:00`);

function shortAppId(id: string): string {
  return id.length > 14 ? `${id.slice(0, 8)}…${id.slice(-4)}` : id;
}

function reasonText(value: string | null): string {
  switch (value) {
    case 'cli_missing': return t('push.cliMissing');
    case 'bot_not_ready': return t('push.botMissing');
    case 'timeout': return t('push.timeout');
    case 'notice_rate_limit':
    case 'hourly_rate_limit': return t('push.dropped');
    case 'recipient_missing': return t('push.recipientMissing');
    case 'invalid_status': return t('push.invalidStatus');
    default: return t('push.failed');
  }
}

function nudgeLabel(minutes: number): string {
  if (minutes <= 0) return t('push.nudge.off');
  if (minutes % 60 === 0) return t('push.nudge.hours', minutes / 60);
  return t('push.nudge.minutes', minutes);
}

function defaultQuiet(): PushQuietHours {
  return {
    enabled: false,
    start: '23:00',
    end: '08:00',
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
  };
}

function CopyButton({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      className="ghost"
      onClick={() => {
        void copyText(text).then((ok) => {
          if (ok) {
            setCopied(true);
            window.setTimeout(() => setCopied(false), 1500);
          }
        });
      }}
    >
      <IconCopy size={14} /> {t(copied ? 'common.copied' : 'common.copy')}
    </button>
  );
}

export function PushSettingsDialog({ api, onClose: _onClose }: { api: Api; onClose: () => void }) {
  const compact = useIsCompact();
  const [value, setValue] = useState<PushSettings | null>(null);
  const [status, setStatus] = useState<PushStatus | null>(null);
  const [expanded, setExpanded] = useState(false);
  const [records, setRecords] = useState<PushStatus['records'] | null>(null);
  const [recordError, setRecordError] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [tested, setTested] = useState(false);
  const [saved, setSaved] = useState('');
  const [savedNotice, setSavedNotice] = useState(false);

  // Native Feishu bot credential form & confirmations.
  const [credOpen, setCredOpen] = useState(false);
  const [appId, setAppId] = useState('');
  const [appSecret, setAppSecret] = useState('');
  const [domain, setDomain] = useState('feishu');
  const [credBusy, setCredBusy] = useState(false);
  const [forceCliView, setForceCliView] = useState(false);
  const [confirmAction, setConfirmAction] = useState<'unpair' | 'clearApp' | null>(null);

  usePageDraft(value !== null && JSON.stringify(value) !== saved, busy || credBusy);

  const applyLoaded = useCallback((v: PushSettings, s: PushStatus) => {
    setValue(v);
    setSaved(JSON.stringify(v));
    setStatus(s);
    if (v.appId) setAppId(v.appId);
    if (v.domain) setDomain(v.domain);
  }, []);

  const load = useCallback(() => {
    setError('');
    void Promise.all([api.pushSettings(), api.pushStatus()])
      .then(([v, s]) => applyLoaded(v, s))
      .catch((e) => setError(e instanceof Error ? e.message : String(e)));
  }, [api, applyLoaded]);

  useEffect(load, [load]);

  const native: NativePushStatus | undefined = status?.native;
  const registerWaiting = native?.register.state === 'waiting';
  const pairingActive = Boolean(native?.pairing);

  // Poll status while QR registration or 6-digit pairing is in progress.
  useEffect(() => {
    if (!registerWaiting && !pairingActive) return;
    const timer = window.setInterval(() => {
      void Promise.all([api.pushSettings(), api.pushStatus()])
        .then(([v, s]) => {
          setStatus(s);
          if (s.native?.paired && v.recipient !== value?.recipient) {
            applyLoaded(v, s);
          } else if (s.native?.register.state === 'done') {
            applyLoaded(v, s);
          }
        })
        .catch(() => undefined);
    }, 2000);
    return () => window.clearInterval(timer);
  }, [api, applyLoaded, pairingActive, registerWaiting, value?.recipient]);

  const loadRecords = () => {
    setRecords(null);
    setRecordError('');
    void api.pushStatus(true)
      .then((s) => setRecords(s.records))
      .catch((e) => setRecordError(e instanceof Error ? e.message : String(e)));
  };

  const save = async (override?: Partial<PushSettings>) => {
    if (!value || busy) return;
    const target = override ? { ...value, ...override } : value;
    setBusy(true);
    setError('');
    setSavedNotice(false);
    try {
      const next = await api.savePushSettings(target);
      setValue(next);
      setSaved(JSON.stringify(next));
      setSavedNotice(true);
      setStatus(await api.pushStatus());
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const handleStartRegister = async () => {
    if (credBusy) return;
    setCredBusy(true);
    setError('');
    try {
      const nextNative = await api.startPushRegister(domain);
      setStatus((prev) => (prev ? { ...prev, native: nextNative } : prev));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setCredBusy(false);
    }
  };

  const handleCancelRegister = async () => {
    if (credBusy) return;
    setCredBusy(true);
    setError('');
    try {
      const nextNative = await api.cancelPushRegister();
      setStatus((prev) => (prev ? { ...prev, native: nextNative } : prev));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setCredBusy(false);
    }
  };

  const handleSaveCredentials = async () => {
    if (credBusy || !appId.trim()) return;
    setCredBusy(true);
    setError('');
    try {
      await api.savePushCredentials({ appId: appId.trim(), ...(appSecret.trim() ? { appSecret: appSecret.trim() } : {}), domain });
      setAppSecret('');
      setCredOpen(false);
      const [v, s] = await Promise.all([api.pushSettings(), api.pushStatus()]);
      applyLoaded(v, s);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setCredBusy(false);
    }
  };

  const handleStartPairing = async () => {
    if (credBusy) return;
    setCredBusy(true);
    setError('');
    try {
      const nextNative = await api.startPushPairing();
      setStatus((prev) => (prev ? { ...prev, native: nextNative } : prev));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setCredBusy(false);
    }
  };

  const handleConfirmedDanger = async () => {
    const action = confirmAction;
    setConfirmAction(null);
    if (!action) return;
    setCredBusy(true);
    setError('');
    try {
      if (action === 'unpair') await api.unpairPush();
      else await api.clearPushCredentials();
      const [v, s] = await Promise.all([api.pushSettings(), api.pushStatus()]);
      applyLoaded(v, s);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setCredBusy(false);
    }
  };

  const transport = value?.transport ?? (native?.configured ? 'native' : 'cli');
  const showNativeSetup = !forceCliView && (transport === 'native' || (!native?.configured && !status?.botReady));
  const doneMode: DonePushMode = value?.done ?? 'long';
  const nudgeMinutes = value?.nudgeMinutes ?? 60;
  const quiet = value?.quietHours ?? defaultQuiet();
  const privacyMode = value?.privacyMode ?? false;
  const last = status?.records[0];

  const masterReady = showNativeSetup
    ? Boolean(native?.configured && native.paired)
    : Boolean(status?.botReady);

  const masterSubtext = (() => {
    if (!status) return t('common.loading');
    if (showNativeSetup) {
      if (native?.configured && native.paired) return t('push.nativeReady');
      if (native?.configured) return t('push.unpaired');
      return t('push.botMissing');
    }
    if (status.botReady) return t('push.ready');
    if (status.reason === 'cli_failed') return t('push.botMissing');
    return reasonText(status.reason);
  })();

  const statusPill = (() => {
    if (!native?.configured) return null;
    if (native.connected && native.paired) return { text: t('push.connected'), cls: 'ok' };
    if (!native.paired) return { text: t('push.unpaired'), cls: 'warn' };
    return { text: t('push.connecting'), cls: '' };
  })();

  return (
    <SettingsSection
      busy={busy || credBusy}
      title={t('push.title')}
      hint={t(compact ? 'push.hintShort' : 'push.hint')}
      className="push-settings"
      actions={
        <>
          <span role="status">{savedNotice && value && JSON.stringify(value) === saved ? t('settings.saved') : ''}</span>
          <button type="button" className="primary" disabled={!value || busy} onClick={() => void save()}>
            {t(busy ? 'general.saving' : 'personal.save')}
          </button>
        </>
      }
    >
      {!value && !error && <div className="push-loading" role="status">{t('common.loading')}</div>}
      {value && (
        <>
          {/* Connection & pairing card */}
          <div className="push-card" data-testid="push-connection-card">
            {showNativeSetup ? (
              <>
                {native?.configured ? (
                  <>
                    <div className="push-card-head">
                      <span className="push-bot-title">
                        {native.botName || t('push.transport.native')}
                        {native.appId && <span className="push-bot-id">{shortAppId(native.appId)}</span>}
                      </span>
                      {statusPill && <span className={`push-pill ${statusPill.cls}`}>{statusPill.text}</span>}
                    </div>

                    {native.configureNote && (
                      <div className="push-configure-note" role="status">
                        <span>{t('push.configureHint')}</span>
                        {native.consoleUrl && (
                          <a href={native.consoleUrl} target="_blank" rel="noreferrer">{t('push.openConsole')}</a>
                        )}
                      </div>
                    )}

                    {native.paired ? (
                      <div className="push-actions-row">
                        <span className="push-card-hint">
                          {t('push.paired')} · {value.recipient}
                        </span>
                        <button type="button" className="ghost" disabled={credBusy} onClick={() => setConfirmAction('unpair')}>
                          {t('push.unpair')}
                        </button>
                      </div>
                    ) : (
                      <>
                        <p className="push-card-hint">{t('push.pairHint')}</p>
                        {native.pairing ? (
                          <div className="push-pair-box" data-testid="push-pair-box">
                            <span className="push-card-hint">{t('push.pairPrompt')}</span>
                            <div className="push-pair-code-row">
                              <span className="push-pair-code">{native.pairing.code}</span>
                              <CopyButton text={native.pairing.code} />
                            </div>
                          </div>
                        ) : (
                          <div className="push-actions-row">
                            <button type="button" className="primary" disabled={credBusy} onClick={() => void handleStartPairing()}>
                              {t('push.pairAction')}
                            </button>
                          </div>
                        )}
                      </>
                    )}
                  </>
                ) : (
                  <>
                    <div className="push-card-head">
                      <span className="push-bot-title">{t('push.transport.native')}</span>
                    </div>
                    <p className="push-card-hint">{t('push.nativeSetupHint')}</p>
                    {native?.register.state === 'failed' && (
                      <p className="personal-warning" role="alert">
                        {t('push.registerFailed')}{native.register.reason ? ` · ${native.register.reason}` : ''}
                      </p>
                    )}
                    {registerWaiting && native?.register.url ? (
                      <div className="push-pair-box" data-testid="push-register-waiting">
                        <p className="push-card-hint">{t('push.registerWaiting')}</p>
                        <a className="feishu-link" href={native.register.url} target="_blank" rel="noreferrer">
                          {compact ? t('push.openInFeishu') : native.register.url}
                        </a>
                        <div className="push-actions-row">
                          {!compact && <CopyButton text={native.register.url} />}
                          <button type="button" className="ghost" disabled={credBusy} onClick={() => void handleCancelRegister()}>
                            {t('push.registerCancel')}
                          </button>
                        </div>
                      </div>
                    ) : (
                      <div className="push-actions-row">
                        <button type="button" className="primary" disabled={credBusy} onClick={() => void handleStartRegister()}>
                          {credBusy ? t('push.registerStarting') : t('push.registerStart')}
                        </button>
                      </div>
                    )}
                  </>
                )}

                <button
                  type="button"
                  className="push-disclosure-btn"
                  aria-expanded={credOpen}
                  onClick={() => setCredOpen((o) => !o)}
                >
                  <IconChevron size={12} open={credOpen} />
                  <span>{t(native?.configured ? 'push.manageApp' : 'push.haveApp')}</span>
                </button>

                {credOpen && (
                  <div className="push-cred-form" data-testid="push-cred-form">
                    <div className="push-cred-row">
                      <span>{t('push.platform')}</span>
                      <Popover
                        label={t('push.platform')}
                        triggerLabel={t('push.platform')}
                        align="end"
                        placement="below"
                        triggerClassName="push-select-btn"
                        disabled={credBusy}
                        trigger={
                          <>
                            <span>{domain === 'lark' ? t('push.platformLark') : t('push.platformFeishu')}</span>
                            <IconChevron size={12} open />
                          </>
                        }
                      >
                        {(close) => (
                          <>
                            {(['feishu', 'lark'] as const).map((d) => (
                              <button
                                key={d}
                                type="button"
                                role="menuitemradio"
                                aria-checked={domain === d}
                                className="pop-item compact"
                                onClick={() => { setDomain(d); close(); }}
                              >
                                <span className="pop-item-label">{t(d === 'lark' ? 'push.platformLark' : 'push.platformFeishu')}</span>
                                <span className="pop-item-check">{domain === d && <IconCheck size={14} />}</span>
                              </button>
                            ))}
                          </>
                        )}
                      </Popover>
                    </div>
                    <label className="push-cred-row">
                      <span>{t('push.appId')}</span>
                      <input value={appId} placeholder="cli_..." spellCheck={false} disabled={credBusy} onChange={(e) => setAppId(e.target.value)} />
                    </label>
                    <label className="push-cred-row">
                      <span>{t('push.appSecret')}</span>
                      <input
                        type="password"
                        value={appSecret}
                        placeholder={native?.hasSecret ? t('push.secretSaved') : ''}
                        disabled={credBusy}
                        onChange={(e) => setAppSecret(e.target.value)}
                      />
                    </label>
                    <div className="push-actions-row">
                      <button type="button" className="primary" disabled={credBusy || !appId.trim()} onClick={() => void handleSaveCredentials()}>
                        {t('push.verifySave')}
                      </button>
                      {native?.configured && (
                        <button type="button" className="ghost" disabled={credBusy} onClick={() => setConfirmAction('clearApp')}>
                          {t('push.clearApp')}
                        </button>
                      )}
                    </div>
                    <button
                      type="button"
                      className="text-btn push-switch-transport"
                      disabled={busy}
                      onClick={() => { setForceCliView(true); void save({ transport: 'cli' }); }}
                    >
                      {t('push.switchToCli')}
                    </button>
                  </div>
                )}
              </>
            ) : (
              <>
                <div className="push-card-head">
                  <span className="push-bot-title">{t('push.transport.cli')}</span>
                  <span className={`push-pill ${status?.botReady ? 'ok' : 'warn'}`}>
                    {status?.botReady ? t('push.ready') : status ? (status.reason === 'cli_failed' ? t('push.botMissing') : reasonText(status.reason)) : t('common.loading')}
                  </span>
                </div>
                <button
                  type="button"
                  className="text-btn push-switch-transport"
                  disabled={busy}
                  onClick={() => { setForceCliView(false); void save({ transport: 'native' }); }}
                >
                  {t('push.switchToNative')}
                </button>
              </>
            )}
          </div>

          {/* Master toggle + recipient (CLI mode) + Calli address */}
          <div className="personal-setting-line">
            <span>
              {t('push.enabled')}
              <small className={masterReady ? '' : 'personal-warning'}>
                {masterSubtext}
              </small>
            </span>
            <button
              type="button"
              className="personal-switch"
              role="switch"
              aria-label={t('push.enabled')}
              aria-checked={value.enabled}
              disabled={busy}
              onClick={() => setValue({ ...value, enabled: !value.enabled })}
            >
              <span />
            </button>
          </div>

          {!showNativeSetup && transport === 'cli' && (
            <label className="personal-setting-line">
              <span>{t('push.recipient')}</span>
              <input value={value.recipient} onChange={(e) => setValue({ ...value, recipient: e.target.value })} />
            </label>
          )}

          <label className="personal-setting-line">
            <span>
              {t('push.address')}
              <small>{t('push.addressHint')}</small>
            </span>
            <input placeholder={t('push.optional')} value={value.baseUrl} onChange={(e) => setValue({ ...value, baseUrl: e.target.value })} />
          </label>

          {/* Notification triggers */}
          <div className="personal-setting-line">
            <span>
              {t('push.waiting')}
              <small>{t('push.waitingHint')}</small>
            </span>
            <button
              type="button"
              className="personal-switch"
              role="switch"
              aria-label={t('push.waiting')}
              aria-checked={value.waiting}
              disabled={busy}
              onClick={() => setValue({ ...value, waiting: !value.waiting })}
            >
              <span />
            </button>
          </div>

          <div className="personal-setting-line">
            <span>
              {t('push.done')}
              <small>{t('push.doneHint')}</small>
            </span>
            <Popover
              label={t('push.done')}
              triggerLabel={t('push.done')}
              align="end"
              placement="below"
              triggerClassName="push-select-btn"
              disabled={busy}
              trigger={
                <>
                  <span>{t(`push.done.${doneMode}`)}</span>
                  <IconChevron size={12} open />
                </>
              }
            >
              {(close) => (
                <>
                  {DONE_MODES.map((mode) => (
                    <button
                      key={mode}
                      type="button"
                      role="menuitemradio"
                      aria-checked={doneMode === mode}
                      className="pop-item compact"
                      onClick={() => { setValue({ ...value, done: mode }); close(); }}
                    >
                      <span className="pop-item-label">{t(`push.done.${mode}`)}</span>
                      <span className="pop-item-check">{doneMode === mode && <IconCheck size={14} />}</span>
                    </button>
                  ))}
                </>
              )}
            </Popover>
          </div>

          {(['failure', 'notice', 'scheduled'] as const).map((key) => (
            <div key={key} className="personal-setting-line">
              <span>{t(`push.${key}`)}</span>
              <button
                type="button"
                className="personal-switch"
                role="switch"
                aria-label={t(`push.${key}`)}
                aria-checked={value[key]}
                disabled={busy}
                onClick={() => setValue({ ...value, [key]: !value[key] })}
              >
                <span />
              </button>
            </div>
          ))}

          {/* Anti-disturbance & privacy */}
          <div className="personal-setting-line">
            <span>
              {t('push.nudge')}
              <small>{t('push.nudgeHint')}</small>
            </span>
            <Popover
              label={t('push.nudge')}
              triggerLabel={t('push.nudge')}
              align="end"
              placement="below"
              triggerClassName="push-select-btn"
              disabled={busy}
              trigger={
                <>
                  <IconClock size={14} />
                  <span>{nudgeLabel(nudgeMinutes)}</span>
                  <IconChevron size={12} open />
                </>
              }
            >
              {(close) => (
                <>
                  {NUDGE_OPTIONS.map((mins) => (
                    <button
                      key={mins}
                      type="button"
                      role="menuitemradio"
                      aria-checked={nudgeMinutes === mins}
                      className="pop-item compact"
                      onClick={() => { setValue({ ...value, nudgeMinutes: mins }); close(); }}
                    >
                      <span className="pop-item-label">{nudgeLabel(mins)}</span>
                      <span className="pop-item-check">{nudgeMinutes === mins && <IconCheck size={14} />}</span>
                    </button>
                  ))}
                </>
              )}
            </Popover>
          </div>

          <div className="personal-setting-line">
            <span>
              {t('push.quiet')}
              <small>{status?.inQuietHours ? `${t('push.quietActive')} · ` : ''}{t('push.quietHint')}</small>
            </span>
            <button
              type="button"
              className="personal-switch"
              role="switch"
              aria-label={t('push.quiet')}
              aria-checked={quiet.enabled}
              disabled={busy}
              onClick={() => setValue({ ...value, quietHours: { ...quiet, enabled: !quiet.enabled } })}
            >
              <span />
            </button>
          </div>

          {quiet.enabled && (
            <div className="push-quiet-range" data-testid="push-quiet-range">
              <span>{t('push.quietFrom')}</span>
              <Popover
                label={t('push.quietFrom')}
                triggerLabel={t('push.quietFrom')}
                align="end"
                placement="below"
                triggerClassName="push-select-btn"
                disabled={busy}
                trigger={
                  <>
                    <span>{quiet.start}</span>
                    <IconChevron size={12} open />
                  </>
                }
              >
                {(close) => (
                  <div className="push-time-menu">
                    {HOURS.map((hh) => (
                      <button
                        key={hh}
                        type="button"
                        role="menuitemradio"
                        aria-checked={quiet.start === hh}
                        className="pop-item compact"
                        onClick={() => { setValue({ ...value, quietHours: { ...quiet, start: hh } }); close(); }}
                      >
                        <span className="pop-item-label">{hh}</span>
                        <span className="pop-item-check">{quiet.start === hh && <IconCheck size={14} />}</span>
                      </button>
                    ))}
                  </div>
                )}
              </Popover>
              <span>{t('push.quietTo')}</span>
              <Popover
                label={t('push.quietTo')}
                triggerLabel={t('push.quietTo')}
                align="end"
                placement="below"
                triggerClassName="push-select-btn"
                disabled={busy}
                trigger={
                  <>
                    <span>{quiet.end}</span>
                    <IconChevron size={12} open />
                  </>
                }
              >
                {(close) => (
                  <div className="push-time-menu">
                    {HOURS.map((hh) => (
                      <button
                        key={hh}
                        type="button"
                        role="menuitemradio"
                        aria-checked={quiet.end === hh}
                        className="pop-item compact"
                        onClick={() => { setValue({ ...value, quietHours: { ...quiet, end: hh } }); close(); }}
                      >
                        <span className="pop-item-label">{hh}</span>
                        <span className="pop-item-check">{quiet.end === hh && <IconCheck size={14} />}</span>
                      </button>
                    ))}
                  </div>
                )}
              </Popover>
            </div>
          )}

          <div className="personal-setting-line">
            <span>
              <span className="push-inline-label"><IconLock size={14} /><span>{t('push.privacy')}</span></span>
              <small>{t('push.privacyHint')}</small>
            </span>
            <button
              type="button"
              className="personal-switch"
              role="switch"
              aria-label={t('push.privacy')}
              aria-checked={privacyMode}
              disabled={busy}
              onClick={() => setValue({ ...value, privacyMode: !privacyMode })}
            >
              <span />
            </button>
          </div>

          <div className="push-bottom">
            <button
              type="button"
              className="text-btn"
              aria-expanded={expanded}
              onClick={() => {
                if (!expanded) loadRecords();
                setExpanded(!expanded);
              }}
            >
              {t('push.recent')}{' '}
              {last ? `${new Date(last.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })} ${t(`push.${last.result}`)}` : t('push.none')}
              <IconChevron size={12} open={expanded} />
            </button>
            <button
              type="button"
              className="ghost"
              disabled={busy}
              onClick={() => {
                setBusy(true);
                setError('');
                setTested(false);
                void api.savePushSettings(value)
                  .then(() => { setSaved(JSON.stringify(value)); return api.testPush(); })
                  .then(() => { setTested(true); return api.pushStatus(); })
                  .then((s) => { setStatus(s); if (expanded) loadRecords(); })
                  .catch((e) => setError(e instanceof Error ? e.message : String(e)))
                  .finally(() => setBusy(false));
              }}
            >
              {t('push.test')}
            </button>
          </div>

          {tested && <p className="push-test-result" role="status">{t('push.testQueued')}</p>}

          {expanded && (
            <div className="push-records">
              {!records && !recordError && <p>{t('common.loading')}</p>}
              {recordError && (
                <p role="alert">
                  {recordError}{' '}
                  <button type="button" className="ghost" onClick={loadRecords}>{t('common.retry')}</button>
                </p>
              )}
              {records?.length === 0 && <p>{t('push.none')}</p>}
              {records?.map((record) => (
                <div key={record.key}>
                  <time>{new Date(record.at).toLocaleString()}</time>
                  <span>{record.title || t('push.test')}</span>
                  <span className={record.result === 'failed' ? 'personal-warning' : ''}>
                    {t(`push.${record.result}`)}{record.reason && ` · ${reasonText(record.reason)}`}
                  </span>
                </div>
              ))}
            </div>
          )}
        </>
      )}

      {error && (
        <p className="panel-error" role="alert">
          {error}{' '}
          {!value && <button type="button" className="ghost" onClick={load}>{t('common.retry')}</button>}
        </p>
      )}

      {confirmAction && (
        <Dialog
          title={t(confirmAction === 'unpair' ? 'push.unpair' : 'push.clearApp')}
          message={t(confirmAction === 'unpair' ? 'push.unpairConfirm' : 'push.clearAppConfirm')}
          confirmLabel={t(confirmAction === 'unpair' ? 'push.unpair' : 'push.clearApp')}
          danger
          onConfirm={() => void handleConfirmedDanger()}
          onCancel={() => setConfirmAction(null)}
        />
      )}
    </SettingsSection>
  );
}
