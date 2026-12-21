import { useCallback, useEffect, useState } from 'react';
import type {
  AgentInfo, Api, DonePushMode, LarkChannelSettings, LarkChannelStatus,
  LarkCliProfile, NativePushStatus, PushConnectionStatus, PushQuietHours, PushSettings, PushStatus,
} from '../api';
import { LARK_DEFAULT_DOMAIN, LARK_PLATFORMS, larkDomainForBrand } from '../api';
import { isManagedByHub } from '../global-hub';
import { copyText } from '../clipboard';
import { useIsCompact } from '../hooks';
import { t } from '../i18n';
import { DirectoryPicker } from './DirectoryPicker';
import { Dialog } from './Dialog';
import { SettingsSection, usePageDraft } from './PageNavigation';
import { AgentPicker } from './Pickers';
import { Popover } from './Popover';
import { IconCheck, IconChevron, IconClock, IconCopy, IconFolder, IconLock } from './icons';
import { ConfirmedReplySettings } from './ConfirmedReplySettings';
import { LarkCommandThreadsSection } from './LarkCommandThreadsSection';
import { LarkHubNotice } from './LarkHubNotice';
import { LarkMentionDraftSettings } from './LarkMentionDraftSettings';
import { LarkSelfTriggerSettings } from './LarkSelfTriggerSettings';
import './push-settings.css';
import './lark-unified.css';

type ChatSettings = Awaited<ReturnType<Api['chatSettings']>>;
type ChatStatus = Awaited<ReturnType<Api['chatStatus']>>;

const DONE_MODES: DonePushMode[] = ['off', 'long', 'always'];
const NUDGE_OPTIONS = [0, 15, 30, 60, 120];
const HOURS = Array.from({ length: 24 }, (_, h) => `${String(h).padStart(2, '0')}:00`);

function shortAppId(id: string): string {
  return id.length > 14 ? `${id.slice(0, 8)}…${id.slice(-4)}` : id;
}

/** A remote browser origin can be pasted into the card-link setting; loopback cannot. */
function usableWebOrigin(raw: string): string {
  try {
    const url = new URL(raw);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return '';
    const host = url.hostname.toLowerCase();
    if (host === 'localhost' || host.endsWith('.localhost') || host === '::1' || host === '[::1]' || host.startsWith('127.')) return '';
    return url.origin;
  } catch {
    return '';
  }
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

export { LarkHubNotice };

export function LarkUnifiedSettings({ api, agents: agentsProp, remoteHostLabel }: { api: Api; agents?: AgentInfo[]; remoteHostLabel?: string | null; onClose?: () => void }) {
  const compact = useIsCompact();
  const [value, setValue] = useState<PushSettings | null>(null);
  const [connection, setConnection] = useState<PushConnectionStatus | null>(null);
  const [legacy, setLegacy] = useState<ChatStatus | null>(null);
  const [chat, setChat] = useState<ChatSettings | null>(null);
  const [savedChat, setSavedChat] = useState('');
  const [profiles, setProfiles] = useState<LarkCliProfile[]>([]);
  const [agents, setAgents] = useState<AgentInfo[]>(agentsProp ?? []);
  const [channel, setChannel] = useState<LarkChannelSettings | null>(null);
  const [savedChannel, setSavedChannel] = useState('');
  const [larkStatus, setLarkStatus] = useState<LarkChannelStatus | null>(null);
  const [researchOpen, setResearchOpen] = useState(false);
  const [researchLoading, setResearchLoading] = useState(false);
  const [researchError, setResearchError] = useState('');
  const [conversationOpen, setConversationOpen] = useState(true);
  const [notificationsOpen, setNotificationsOpen] = useState(true);
  const [roots, setRoots] = useState<string[] | null>(null);
  const [picking, setPicking] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [records, setRecords] = useState<PushStatus['records'] | null>(null);
  const [recordError, setRecordError] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [legacyBusy, setLegacyBusy] = useState(false);
  const [tested, setTested] = useState(false);
  const [chatTest, setChatTest] = useState<'sent' | 'failed' | ''>('');
  const [saved, setSaved] = useState('');
  const [savedNotice, setSavedNotice] = useState(false);

  // Native Chat bot credential form & confirmations.
  const [credOpen, setCredOpen] = useState(false);
  const [appId, setAppId] = useState('');
  const [appSecret, setAppSecret] = useState('');
  const [domain, setDomain] = useState<string>(LARK_DEFAULT_DOMAIN);
  const [profileApplied, setProfileApplied] = useState('');
  const [credBusy, setCredBusy] = useState(false);
  const [forceCliView, setForceCliView] = useState(false);
  const [confirmAction, setConfirmAction] = useState<'unpair' | 'clearApp' | null>(null);

  const pushDirty = value !== null && JSON.stringify(value) !== saved;
  const chatDirty = chat !== null && JSON.stringify(chat) !== savedChat;
  const channelDirty = channel !== null && JSON.stringify(channel) !== savedChannel;
  const dirty = pushDirty || chatDirty || channelDirty;
  usePageDraft(dirty, busy || credBusy || legacyBusy);

  const applyPush = useCallback((v: PushSettings) => {
    setValue(v);
    setSaved(JSON.stringify(v));
    if (v.appId) setAppId(v.appId);
    if (v.domain) setDomain(v.domain);
  }, []);

  const load = useCallback(() => {
    setError('');
    void Promise.all([api.pushSettings(), api.pushConnection(), api.chatSettings(), api.larkProfiles()])
      .then(([v, c, f, p]) => {
        applyPush(v);
        setConnection(c);
        setChat(f);
        setSavedChat(JSON.stringify(f));
        setProfiles(p.profiles);
      })
      .catch((e) => setError(e instanceof Error ? e.message : String(e)));
  }, [api, applyPush]);

  useEffect(load, [load]);
  useEffect(() => {
    if (agentsProp) { setAgents(agentsProp); return; }
    void api.agents().then(setAgents).catch(() => setAgents([]));
  }, [api, agentsProp]);
  // CLI health is secondary: it may execute lark-cli, so it never blocks the connection card.
  useEffect(() => { void api.chatStatus(true).then(setLegacy).catch(() => undefined); }, [api]);

  const native = connection?.native;
  const managedByHub = isManagedByHub(connection, legacy);
  const registerWaiting = !managedByHub && native?.register.state === 'waiting';
  const pairingActive = !managedByHub && Boolean(native?.pairing);
  const currentOrigin = usableWebOrigin(typeof window === 'undefined' ? '' : window.location.origin);
  const showUseCurrentAddress = Boolean(value && currentOrigin && value.baseUrl.replace(/\/+$/, '') !== currentOrigin);
  const addressPlaceholder = !value?.baseUrl.trim() && connection?.resolvedBaseUrl
    ? t('push.addressAuto', connection.resolvedBaseUrl)
    : t('push.optional');

  // Poll the lightweight connection snapshot while registration or pairing is in progress.
  useEffect(() => {
    if (!registerWaiting && !pairingActive) return;
    const timer = window.setInterval(() => {
      void (async () => {
        const nextConnection = await api.pushConnection();
        setConnection(nextConnection);
        if (nextConnection.native.register.state === 'done') {
          const v = await api.pushSettings();
          if (pushDirty) {
            setValue(current => current ? { ...current, appId: v.appId, enabled: v.enabled, transport: v.transport, recipient: v.recipient } : v);
          } else applyPush(v);
        }
      })().catch(() => undefined);
    }, 2000);
    return () => window.clearInterval(timer);
  }, [api, applyPush, pairingActive, pushDirty, registerWaiting]);

  // A pairing code can land while this page is open; keep the single owner area current.
  useEffect(() => {
    if (managedByHub || native?.paired || !native?.configured) return;
    const timer = window.setInterval(() => {
      void api.pushConnection().then(async next => {
        setConnection(next);
        if (!next.native.paired) return;
        const v = await api.pushSettings();
        if (pushDirty) setValue(current => current ? { ...current, recipient: v.recipient } : v);
        else applyPush(v);
      }).catch(() => undefined);
    }, 2000);
    return () => window.clearInterval(timer);
  }, [api, applyPush, managedByHub, native?.configured, native?.paired, pushDirty]);

  // Legacy identity setup only polls while its authorization link or owner offer is active.
  const legacyWaiting = !managedByHub && (legacy?.setup.state === 'waiting' || Boolean(!chat?.owner && legacy?.configured));
  useEffect(() => {
    if (!legacyWaiting) return;
    const timer = window.setInterval(() => {
      void api.chatStatus(true).then(async next => {
        setLegacy(next);
        if ((next.setup.state === 'done' || next.pendingOwner) && !chatDirty) {
          const f = await api.chatSettings();
          setChat(f);
          setSavedChat(JSON.stringify(f));
        }
      }).catch(() => undefined);
    }, 2000);
    return () => window.clearInterval(timer);
  }, [api, chatDirty, legacyWaiting]);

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
      if (!override) {
        if (chat && chatDirty) {
          const saved = await api.saveChatSettings(chat);
          setChat(saved);
          setSavedChat(JSON.stringify(saved));
        }
        if (channel && channelDirty) {
          const saved = await api.saveLarkChannel(channel);
          setChannel(saved);
          setSavedChannel(JSON.stringify(saved));
        }
      }
      setConnection(await api.pushConnection());
      setSavedNotice(true);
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
      setConnection((prev) => (prev ? { ...prev, native: nextNative } : prev));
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
      setConnection((prev) => (prev ? { ...prev, native: nextNative } : prev));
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
      const [v, c] = await Promise.all([api.pushSettings(), api.pushConnection()]);
      applyPush(v);
      setConnection(c);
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
      setConnection((prev) => (prev ? { ...prev, native: nextNative } : prev));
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
      const [v, c] = await Promise.all([api.pushSettings(), api.pushConnection()]);
      applyPush(v);
      setConnection(c);
      if (action === 'unpair') {
        const f = await api.chatSettings();
        setChat(f);
        setSavedChat(JSON.stringify(f));
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setCredBusy(false);
    }
  };

  const transport = value?.transport ?? (native?.configured ? 'native' : 'cli');
  const showNativeSetup = !forceCliView && (transport === 'native' || (!native?.configured && !legacy?.botReady));
  const doneMode: DonePushMode = value?.done ?? 'long';
  const nudgeMinutes = value?.nudgeMinutes ?? 60;
  const quiet = value?.quietHours ?? defaultQuiet();
  const privacyMode = value?.privacyMode ?? false;
  const last = records?.[0] ?? connection?.latestRecord ?? null;

  const masterReady = showNativeSetup
    ? Boolean(native?.configured && native.paired)
    : Boolean(legacy?.botReady);

  const masterSubtext = (() => {
    if (showNativeSetup) {
      if (native?.configured && native.paired) return t('push.nativeReady');
      if (native?.configured) return t('push.unpaired');
      return t('push.botMissing');
    }
    if (!legacy) return t('common.loading');
    if (legacy.botReady) return t('push.ready');
    if (legacy.reason === 'cli_failed') return t('push.botMissing');
    return reasonText(legacy.reason);
  })();

  const statusPill = (() => {
    if (!native?.configured) return null;
    if (native.connected && native.paired) return { text: t('push.connected'), cls: 'ok' };
    if (!native.paired) return { text: t('push.unpaired'), cls: 'warn' };
    return { text: t('push.connecting'), cls: '' };
  })();
  const consumer = connection?.activeEventConsumer ?? 'none';
  const consumerLabel = !connection ? t('common.loading')
    : consumer === 'push-native' ? t('lark.unified.consumerNative')
      : consumer === 'none' ? t('lark.unified.consumerNone')
        : t('lark.unified.consumerCli');
  const consumerClass = consumer === 'push-native' && native?.connected ? 'ok' : consumer === 'none' ? 'warn' : '';
  const platform = LARK_PLATFORMS.find(item => item.id === domain) ?? LARK_PLATFORMS[0];
  const cliCompatibility = !showNativeSetup && value?.transport === 'cli';

  const applyProfile = (profile: LarkCliProfile) => {
    setAppId(profile.appId);
    setDomain(larkDomainForBrand(profile.brand));
    setProfileApplied(profile.name);
    setCredOpen(true);
    setError('');
  };

  const loadResearch = async () => {
    if (channel || researchLoading) return;
    setResearchLoading(true);
    setResearchError('');
    try {
      const [nextChannel, nextStatus] = await Promise.all([api.larkChannel(), api.larkStatus()]);
      setChannel(nextChannel);
      setSavedChannel(JSON.stringify(nextChannel));
      setLarkStatus(nextStatus);
    } catch (e) {
      setResearchError(e instanceof Error ? e.message : String(e));
    } finally {
      setResearchLoading(false);
    }
  };

  const toggleResearch = () => {
    if (!researchOpen) void loadResearch();
    setResearchOpen(open => !open);
  };

  const updateOwner = (owner: string) => {
    setChat(current => current ? { ...current, owner } : current);
    setValue(current => current ? { ...current, recipient: owner } : current);
  };

  const openDirectory = () => {
    if (roots) { setPicking(true); return; }
    void api.workdirs().then(found => { setRoots(found.workdirs); setPicking(true); }).catch(e => setError(e instanceof Error ? e.message : String(e)));
  };

  const startLegacy = async (kind: 'login' | 'setup') => {
    if (legacyBusy) return;
    setLegacyBusy(true);
    setError('');
    try {
      const next = kind === 'login' ? await api.startChatLogin() : await api.startChatSetup();
      setLegacy(next);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLegacyBusy(false);
    }
  };

  const cancelLegacySetup = async () => {
    if (legacyBusy) return;
    setLegacyBusy(true);
    try { setLegacy(await api.cancelChatSetup()); }
    catch (e) { setError(e instanceof Error ? e.message : String(e)); }
    finally { setLegacyBusy(false); }
  };

  const bindPendingOwner = async () => {
    if (!legacy?.pendingOwner || !chat || !value || legacyBusy) return;
    const owner = legacy.pendingOwner;
    setLegacyBusy(true);
    try {
      const nextChat = await api.saveChatSettings({ ...chat, owner });
      const nextPush = await api.savePushSettings({ ...value, recipient: owner });
      setChat(nextChat);
      setSavedChat(JSON.stringify(nextChat));
      setValue(nextPush);
      setSaved(JSON.stringify(nextPush));
      setLegacy(await api.chatStatus(true));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLegacyBusy(false);
    }
  };

  const sendChatTest = async () => {
    if (legacyBusy || chatDirty) return;
    setLegacyBusy(true);
    setChatTest('');
    setError('');
    try {
      const record = await api.testChat();
      setChatTest(record.result === 'sent' ? 'sent' : 'failed');
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLegacyBusy(false);
    }
  };

  const migrateLegacyOwner = async () => {
    if (!value || !chat?.owner || credBusy) return;
    setCredBusy(true);
    setError('');
    try {
      const next = await api.savePushSettings({ ...value, recipient: chat.owner });
      applyPush(next);
      setConnection(await api.pushConnection());
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setCredBusy(false);
    }
  };

  if (picking && roots) {
    return <DirectoryPicker api={api} allowedOnly roots={roots} selected={chat?.cwd ?? ''} machine=""
      onRootsChange={() => {}} onManageRoots={() => {}}
      onSelect={cwd => { setChat(current => current ? { ...current, cwd } : current); setPicking(false); }}
      onClose={() => setPicking(false)} />;
  }

  return (
    <SettingsSection
      busy={busy || credBusy || legacyBusy}
      title={t('lark.chat.title')}
      hint={t(compact ? 'lark.unified.hintShort' : 'lark.unified.hint')}
      className="push-settings lark-unified"
      actions={
        <>
          <span role="status">{savedNotice && !dirty ? t('settings.saved') : ''}</span>
          <button type="button" className="primary" disabled={!value || busy || !dirty || managedByHub} onClick={() => void save()}>
            {t(busy ? 'general.saving' : 'personal.save')}
          </button>
        </>
      }
    >
      <LarkHubNotice managedByHub={managedByHub} remoteHostLabel={remoteHostLabel} />
      {!value && !error && <div className="push-loading" role="status">{t('common.loading')}</div>}
      {value && !managedByHub && (
        <>
          {/* Connection & pairing card */}
          <div className="push-card" data-testid="push-connection-card">
            <div className="lark-consumer-row">
              <span className={`push-pill ${consumerClass}`} data-testid="lark-active-consumer">{consumerLabel}</span>
              {consumer === 'push-native' && native && !native.connected && <small>{t('push.connecting')}</small>}
              <span className="lark-consumer-spacer" />
              {native?.appId && <span className="push-bot-id">{shortAppId(native.appId)}</span>}
            </div>
            {connection?.conflictWarning && <p className="personal-warning lark-conflict" role="alert">{t('lark.unified.conflict')} · {connection.conflictWarning}</p>}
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
                        <a className="chat-link" href={native.register.url} target="_blank" rel="noreferrer">
                          {compact ? t('lark.chat.openInChat') : native.register.url}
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

                {profiles.length > 0 && (
                  <div className="lark-profile-list" data-testid="lark-profiles">
                    <span className="lark-profile-label">{t('lark.unified.profiles')}</span>
                    {profiles.map(profile => (
                      <button key={profile.name} type="button" className="lark-profile-chip" disabled={credBusy}
                        aria-label={t('lark.unified.useProfile', profile.name)}
                        onClick={() => applyProfile(profile)}>
                        <strong>{profile.name}</strong><code>{shortAppId(profile.appId)}</code>
                        <span>{t('lark.unified.useAppId')}</span>
                      </button>
                    ))}
                  </div>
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
                            <span>{t(platform.labelKey)}</span>
                            <IconChevron size={12} open />
                          </>
                        }
                      >
                        {(close) => (
                          <>
                            {LARK_PLATFORMS.map((item) => (
                              <button
                                key={item.id}
                                type="button"
                                role="menuitemradio"
                                aria-checked={domain === item.id}
                                className="pop-item compact"
                                onClick={() => { setDomain(item.id); close(); }}
                              >
                                <span className="pop-item-label">{t(item.labelKey)}</span>
                                <span className="pop-item-check">{domain === item.id && <IconCheck size={14} />}</span>
                              </button>
                            ))}
                          </>
                        )}
                      </Popover>
                    </div>
                    <label className="push-cred-row">
                      <span>{t('push.appId')}</span>
                      <input value={appId} placeholder="cli_..." spellCheck={false} disabled={credBusy} onChange={(e) => { setAppId(e.target.value); setProfileApplied(''); }} />
                    </label>
                    {profileApplied && <p className="lark-profile-applied" role="status">{t('lark.unified.profileApplied', profileApplied)}</p>}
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
                  <span className={`push-pill ${legacy?.botReady ? 'ok' : 'warn'}`}>
                    {legacy?.botReady ? t('push.ready') : legacy ? (legacy.reason === 'cli_failed' ? t('push.botMissing') : reasonText(legacy.reason)) : t('common.loading')}
                  </span>
                </div>
                {profiles.length > 0 && <div className="push-actions-row lark-cli-profile-row">
                  <span className="push-card-hint">{t('lark.unified.cliProfile')}</span>
                  <Popover label={t('lark.unified.cliProfile')} triggerLabel={t('lark.unified.cliProfile')} align="end" placement="below"
                    triggerClassName="push-select-btn" disabled={busy}
                    trigger={<><span>{value.cliProfile || t('lark.unified.defaultProfile')}</span><IconChevron size={12} open /></>}>
                    {close => <>
                      <button type="button" role="menuitemradio" aria-checked={!value.cliProfile} className="pop-item compact"
                        onClick={() => { void save({ cliProfile: '' }); close(); }}>
                        <span className="pop-item-label">{t('lark.unified.defaultProfile')}</span>
                        <span className="pop-item-check">{!value.cliProfile && <IconCheck size={14} />}</span>
                      </button>
                      {profiles.map(profile => <button key={profile.name} type="button" role="menuitemradio" aria-checked={value.cliProfile === profile.name}
                        className="pop-item compact" onClick={() => { void save({ cliProfile: profile.name }); close(); }}>
                        <span className="pop-item-label">{profile.name}</span>
                        <span className="pop-item-check">{value.cliProfile === profile.name && <IconCheck size={14} />}</span>
                      </button>)}
                    </>}
                  </Popover>
                </div>}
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

          <section className="lark-owner" data-testid="lark-owner">
            <div className="lark-owner-row">
              <span>{t('lark.unified.owner')}<small>{t('lark.unified.ownerHint')}</small></span>
              {showNativeSetup ? (
                <div className="lark-owner-control">
                  {native?.paired ? <>
                    <code className="lark-owner-id">{value.recipient}</code>
                    <button type="button" className="ghost" disabled={credBusy} onClick={() => setConfirmAction('unpair')}>{t('push.unpair')}</button>
                  </> : native?.configured ? <>
                    {native.pairing ? <>
                      <span className="push-pair-code">{native.pairing.code}</span>
                      <CopyButton text={native.pairing.code} />
                    </> : <button type="button" className="primary" disabled={credBusy} onClick={() => void handleStartPairing()}>
                      {t('push.pairAction')}
                    </button>}
                  </> : <small className="personal-warning">{t('lark.unified.connectFirst')}</small>}
                </div>
              ) : (
                <div className="lark-owner-control">
                  <input className="lark-owner-input" value={chat?.owner ?? value.recipient} spellCheck={false}
                    aria-label={t('lark.chat.owner')} placeholder={t('lark.chat.ownerPlaceholder')} disabled={legacyBusy}
                    onChange={event => updateOwner(event.target.value)} />
                  <button type="button" className="ghost" disabled={legacyBusy} onClick={() => void startLegacy('login')}>
                    {chat?.owner ? t('lark.chat.rescan') : t('lark.chat.scanIdentity')}
                  </button>
                </div>
              )}
            </div>
            {showNativeSetup && !value.recipient && chat?.owner && (
              <div className="lark-owner-alt lark-owner-migration" data-testid="lark-owner-migration">
                <small>{t('lark.unified.legacyOwner')}</small>
                <code className="lark-owner-id">{chat.owner}</code>
                <button type="button" className="ghost" disabled={credBusy} onClick={() => void migrateLegacyOwner()}>
                  {t('lark.unified.migrateOwner')}
                </button>
              </div>
            )}
            {!showNativeSetup && legacy && !legacy.configured && <div className="lark-owner-alt">
              <small>{legacy.cli ? t('lark.chat.ownerEmptyHint') : t('lark.chat.cliMissing')}</small>
              {legacy.cli && <button type="button" className="text-btn" disabled={legacyBusy} onClick={() => void startLegacy('setup')}>{t('lark.chat.create')}</button>}
            </div>}
            {!showNativeSetup && legacy?.pendingOwner && !chat?.owner && <div className="lark-owner-alt">
              <small>{t('lark.chat.pendingOwnerHint')}</small>
              <button type="button" className="ghost" disabled={legacyBusy} onClick={() => void bindPendingOwner()}>{t('lark.chat.bindOwner')}</button>
            </div>}
            {!showNativeSetup && legacy?.setup.state === 'waiting' && legacy.setup.url && <div className="lark-owner-alt">
              <a className="chat-link" href={legacy.setup.url} target="_blank" rel="noreferrer">{t('lark.chat.openInChat')}</a>
              <button type="button" className="ghost" disabled={legacyBusy} onClick={() => void cancelLegacySetup()}>{t('lark.chat.cancelLogin')}</button>
            </div>}
            {!showNativeSetup && legacy?.setup.state === 'failed' && (
              <p className="personal-warning lark-setup-error" role="alert">{t('lark.chat.setupFailed')}</p>
            )}
          </section>

          <section className="lark-unified-section" data-testid="lark-notification-section">
            <button type="button" className="lark-section-toggle" aria-expanded={notificationsOpen} onClick={() => setNotificationsOpen(open => !open)}>
              <span>{t('lark.unified.notifications')}<small>{t('lark.unified.notificationsHint')}</small></span>
              <IconChevron size={14} open={notificationsOpen} />
            </button>
            {notificationsOpen && <div className="lark-section-body">
          {/* Master toggle + Calli address */}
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

          <div className="personal-setting-line">
            <span>
              {t('push.address')}
              <small>{t('push.addressHint')}</small>
            </span>
            <span className="push-address-control">
              <input
                aria-label={t('push.address')}
                placeholder={addressPlaceholder}
                value={value.baseUrl}
                onChange={(e) => setValue({ ...value, baseUrl: e.target.value })}
              />
              {showUseCurrentAddress && <button
                type="button"
                className="ghost push-address-use"
                onClick={() => setValue(current => current ? { ...current, baseUrl: currentOrigin } : current)}
              >{t('push.useCurrentAddress')}</button>}
            </span>
          </div>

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
              <small>{connection?.inQuietHours ? `${t('push.quietActive')} · ` : ''}{t('push.quietHint')}</small>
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
                  .then(() => { setTested(true); if (expanded) loadRecords(); return api.pushConnection(); })
                  .then((nextConnection) => setConnection(nextConnection))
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
            </div>}
          </section>

          <section className="lark-unified-section" data-testid="lark-conversation-section">
            <button type="button" className="lark-section-toggle" aria-expanded={conversationOpen} onClick={() => setConversationOpen(open => !open)}>
              <span>{t('lark.unified.conversation')}<small>{connection?.defaultThreadId ? t('lark.unified.defaultReady') : t('lark.unified.defaultMissing')}</small></span>
              <IconChevron size={14} open={conversationOpen} />
            </button>
            {conversationOpen && <div className="lark-section-body">
              {chat && <>
                {!showNativeSetup && <div className="personal-setting-line">
                  <span>{t('lark.chat.enabled')}<small>{t('lark.chat.enabledHint')}</small></span>
                  <button type="button" className="personal-switch" role="switch" aria-label={t('lark.chat.enabled')}
                    aria-checked={chat.enabled} disabled={busy} onClick={() => setChat({ ...chat, enabled: !chat.enabled })}><span /></button>
                </div>}
                <div className="personal-setting-line">
                  <span>{t('personal.agent')}</span>
                  <AgentPicker api={api} agents={agents} value={chat.agent} onChange={agent => setChat({ ...chat, agent })} />
                </div>
                <div className="personal-setting-line">
                  <span>{t('personal.directory')}</span>
                  <button type="button" className="context-btn personal-directory" onClick={openDirectory}>
                    <IconFolder size={16} />{chat.cwd || t('personal.chooseDirectory')}
                  </button>
                </div>
                <div className="personal-setting-line">
                  <span>{t('lark.chat.echoWeb')}<small>{t('lark.chat.echoWebHint')}</small></span>
                  <button type="button" className="personal-switch" role="switch" aria-label={t('lark.chat.echoWeb')}
                    aria-checked={chat.echoWeb} disabled={busy} onClick={() => setChat({ ...chat, echoWeb: !chat.echoWeb })}><span /></button>
                </div>
                {!showNativeSetup && <div className="push-bottom lark-chat-test">
                  <span role="status">{chatTest === 'sent' ? t('lark.chat.testSent') : chatTest === 'failed' ? t('lark.chat.testFailed') : ''}</span>
                  <button type="button" className="ghost" disabled={legacyBusy || chatDirty || !chat.owner} onClick={() => void sendChatTest()}>
                    {t('lark.chat.test')}
                  </button>
                </div>}
              </>}
              {cliCompatibility ? <div className="lark-commands lark-commands-unavailable" role="status" data-testid="command-cli-only">
                <span>{t('lark.commands.title')}<small>{t('lark.commands.cliOnly')}</small></span>
              </div> : <LarkCommandThreadsSection value={value.commandThreads ?? []}
                onChange={commandThreads => setValue({ ...value, commandThreads })} />}
            </div>}
          </section>

          <section className="lark-unified-section" data-testid="lark-research-section">
            <button type="button" className="lark-section-toggle" aria-expanded={researchOpen} onClick={toggleResearch}>
              <span>{t('lark.unified.research')}<small>{t('lark.unified.researchHint')}</small></span>
              <IconChevron size={14} open={researchOpen} />
            </button>
            {researchOpen && <div className="lark-section-body">
              {researchLoading && !channel && <p role="status">{t('common.loading')}</p>}
              {researchError && <p className="panel-error" role="alert">{researchError} <button type="button" className="ghost" onClick={() => void loadResearch()}>{t('common.retry')}</button></p>}
              {channel && <LarkSelfTriggerSettings api={api} channel={channel} status={larkStatus}
                onChange={selfTriggers => setChannel({ ...channel, selfTriggers })} />}
              <LarkMentionDraftSettings api={api} />
              <ConfirmedReplySettings api={api} />
            </div>}
          </section>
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
