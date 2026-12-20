import { useCallback, useEffect, useRef, useState } from 'react';
import type { Api, LarkMentionDraftView, LarkMentionDraftSettings } from '../api';
import { t } from '../i18n';
import { timeAgo } from '../sessions';
import { hourlyFromServer, hourlySynced, type HourlyDraft } from '../mention-draft-form';
import { MENTION_PERMISSION_MODES, mentionPermissionChange, mentionPermissionMode } from '../mention-draft-permission';
import { IconCheck, IconChevron, IconClose, IconPlus } from './icons';
import { Popover } from './Popover';
import './lark-mention-draft.css';

const INTERVALS = [15, 30, 60, 120, 300];
const CHAT_ID = /^[\w:-]{1,200}$/u;
type ChatList = 'includeChats' | 'excludeChats';

export function LarkMentionDraftSettings({ api }: { api: Api }) {
  const [view, setView] = useState<LarkMentionDraftView | null>(null);
  const [loadError, setLoadError] = useState(false);
  const [error, setError] = useState('');
  const [hourly, setHourly] = useState<HourlyDraft>({ value: '6', hourlyDirty: false, focused: false });
  const [chatInput, setChatInput] = useState<Record<ChatList, string>>({ includeChats: '', excludeChats: '' });
  const busy = useRef(false);
  const alive = useRef(true);

  const apply = useCallback((next: LarkMentionDraftView) => {
    setView(next);
    setHourly(current => hourlyFromServer(current, next.maxPerHour));
  }, []);

  const load = useCallback(async () => {
    if (busy.current) return;
    try {
      const next = await api.larkMentionDrafts();
      if (alive.current && !busy.current) { apply(next); setLoadError(false); }
    } catch {
      if (alive.current) setLoadError(true);
    }
  }, [api, apply]);

  useEffect(() => {
    alive.current = true;
    void load();
    const timer = window.setInterval(() => { void load(); }, 30_000);
    return () => { alive.current = false; window.clearInterval(timer); };
  }, [load]);

  const update = async (patch: Partial<LarkMentionDraftSettings>) => {
    if (!view || busy.current) return;
    const previous = view;
    busy.current = true;
    setError('');
    setView({ ...view, ...patch });
    try {
      const saved = await api.saveLarkMentionDrafts(patch);
      if (alive.current) {
        apply(saved);
        if (patch.maxPerHour !== undefined) setHourly(current => hourlySynced(current, saved.maxPerHour));
      }
    } catch {
      if (alive.current) {
        setView(previous);
        if (patch.maxPerHour !== undefined) setHourly(current => hourlySynced(current, previous.maxPerHour));
        setError(t('lark.mentionDrafts.saveFailed'));
      }
    } finally {
      busy.current = false;
    }
  };

  const commitHourly = () => {
    if (!view) return;
    if (!hourly.hourlyDirty) {
      setHourly(current => hourlySynced(current, view.maxPerHour));
      return;
    }
    const value = Number(hourly.value);
    if (!Number.isInteger(value) || value < 1 || value > 30) {
      setError(t('lark.mentionDrafts.hourlyInvalid'));
      setHourly(current => hourlySynced(current, view.maxPerHour));
      return;
    }
    if (value !== view.maxPerHour) void update({ maxPerHour: value });
    else setHourly(current => ({ ...current, value: String(value), hourlyDirty: false }));
  };

  const addChats = (kind: ChatList) => {
    if (!view) return;
    const ids = chatInput[kind].split(/[\s,，、]+/u).map(id => id.trim()).filter(Boolean);
    if (ids.some(id => !CHAT_ID.test(id))) { setError(t('lark.mentionDrafts.chatInvalid')); return; }
    const current = view[kind];
    const merged = [...current, ...ids.filter(id => !current.includes(id))];
    if (merged.length > 50) { setError(t('lark.mentionDrafts.chatMany')); return; }
    setChatInput({ ...chatInput, [kind]: '' });
    setError('');
    if (merged.length !== current.length) void update({ [kind]: merged });
  };

  const removeChat = (kind: ChatList, id: string) => {
    if (!view) return;
    void update({ [kind]: view[kind].filter(existing => existing !== id) });
  };

  const title = t('lark.mentionDrafts.title');
  if (!view) return <section className="lark-mention-draft" aria-label={title}>
    <div className="personal-setting-line">
      <span>{title}<small>{loadError ? t('lark.mentionDrafts.loadFailed') : t('common.loading')}</small></span>
      {loadError && <button className="ghost" onClick={() => void load()}>{t('common.retry')}</button>}
    </div>
  </section>;

  const status = view.status;
  const lastError = status.lastError;
  const permissionMode = mentionPermissionMode(view.permissionMode);
  return <section className="lark-mention-draft" aria-label={title}>
    <div className="personal-setting-line lark-mention-draft-head">
      <span>{title}<small>{t('lark.mentionDrafts.hint')}</small></span>
      <button className="personal-switch" role="switch" aria-checked={view.enabled} aria-label={title}
        onClick={() => void update({ enabled: !view.enabled })}><span /></button>
    </div>
    {view.enabled && <div className="lark-mention-draft-body">
      <div className="lark-group">
        <span>{t('lark.mentionDrafts.interval')}</span>
        <Popover label={t('lark.mentionDrafts.interval')} placement="below" panelClassName="personal-models" triggerClassName="context-btn"
          trigger={<>{t('lark.mentionDrafts.everySeconds', view.pollIntervalSec)}<IconChevron size={13} open /></>}>
          {close => INTERVALS.map(seconds => <button key={seconds} className="pop-item compact" role="menuitemradio"
            aria-checked={view.pollIntervalSec === seconds}
            onClick={() => { close(); void update({ pollIntervalSec: seconds }); }}>
            {t('lark.mentionDrafts.everySeconds', seconds)}
          </button>)}
        </Popover>
      </div>
      <div className="lark-group lark-mention-draft-permission">
        <span>{t('lark.mentionDrafts.permission')}</span>
        <Popover label={t('lark.mentionDrafts.permission')} placement="below" panelClassName="personal-models lark-mention-draft-permission-panel" triggerClassName="context-btn"
          trigger={<>{t(`lark.mentionDrafts.permission.${permissionMode}`)}<IconChevron size={13} open /></>}>
          {close => MENTION_PERMISSION_MODES.map(mode => <button key={mode} type="button" className="pop-item" role="menuitemradio"
            aria-checked={permissionMode === mode}
            onClick={() => {
              close();
              const patch = mentionPermissionChange(view, mode);
              if (patch) void update(patch);
            }}>
            <span className="pop-item-text">
              <span className="pop-item-label">{t(`lark.mentionDrafts.permission.${mode}`)}</span>
              <small className="pop-item-hint">{t(`lark.mentionDrafts.permission.${mode}Hint`)}</small>
            </span>
            <span className="pop-item-check">{permissionMode === mode && <IconCheck size={14} />}</span>
          </button>)}
        </Popover>
      </div>
      {permissionMode === 'full_access' && <p className="lark-mention-draft-permission-warning personal-warning">
        {t('lark.mentionDrafts.permission.fullAccessWarning')}
      </p>}
      <div className="lark-group">
        <span>{t('lark.mentionDrafts.hourlyLimit')}</span>
        <label className="lark-mention-draft-hourly">
          <input type="number" min={1} max={30} step={1} value={hourly.value} aria-label={t('lark.mentionDrafts.hourlyLimit')}
            onFocus={() => setHourly(current => ({ ...current, focused: true }))}
            onChange={event => setHourly({ value: event.target.value, hourlyDirty: true, focused: true })}
            onBlur={() => { setHourly(current => ({ ...current, focused: false })); commitHourly(); }}
            onKeyDown={event => { if (event.key === 'Enter' && !event.nativeEvent.isComposing) { event.preventDefault(); commitHourly(); } }} />
          <span>{t('lark.mentionDrafts.perHour')}</span>
        </label>
      </div>
      {(['includeChats', 'excludeChats'] as const).map(kind => <div className="lark-group lark-mention-draft-chats" key={kind}>
        <span>{t(`lark.mentionDrafts.${kind}`)}</span>
        <div className="lark-items">
          {view[kind].map(id => <div className="lark-item" key={id}>
            <code>{id}</code>
            <button className="lark-remove" aria-label={t('lark.mentionDrafts.removeChat', id)}
              onClick={() => removeChat(kind, id)}><IconClose size={13} /></button>
          </div>)}
          <div className="lark-mention-draft-add">
            <input value={chatInput[kind]} aria-label={t(`lark.mentionDrafts.${kind}Placeholder`)}
              placeholder={t(`lark.mentionDrafts.chatPlaceholder`)}
              onChange={event => { setChatInput({ ...chatInput, [kind]: event.target.value }); setError(''); }}
              onKeyDown={event => {
                if (event.key === 'Enter' && !event.nativeEvent.isComposing) { event.preventDefault(); addChats(kind); }
              }} />
            <button className="lark-add" onClick={() => addChats(kind)}><IconPlus size={13} />{t('lark.mentionDrafts.addChat')}</button>
          </div>
        </div>
      </div>)}
      {error && <p className="lark-mention-draft-error" role="alert">{error}</p>}
      <p className={`lark-mention-draft-status${lastError ? ' personal-warning' : ''}`} role="status">
        {lastError ? t('lark.mentionDrafts.lastError', lastError)
          : status.lastScanAt
            ? t('lark.mentionDrafts.status', timeAgo(status.lastScanAt, Date.now()), status.count, status.hourlyCount, view.maxPerHour)
            : t('lark.mentionDrafts.notYet')}
      </p>
      {status.lastTriggeredAt && <p className="lark-mention-draft-last-triggered">
        {t('lark.mentionDrafts.lastTriggered', timeAgo(status.lastTriggeredAt, Date.now()))}
      </p>}
    </div>}
  </section>;
}
