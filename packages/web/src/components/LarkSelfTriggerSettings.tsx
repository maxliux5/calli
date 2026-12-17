import { useEffect, useState } from 'react';
import type { Api, HostInfo, LarkChannelStatus } from '../api';
import { t } from '../i18n';
import {
  MAX_RESEARCH_ROUTES,
  researchRouteDraft,
  SELF_TRIGGER_INTERVALS,
  selfTriggersOf,
  addSelfTriggerPhrase,
} from '../lark-self-trigger';
import { timeAgo } from '../sessions';
import { DirectoryPicker } from './DirectoryPicker';
import { IconChevron, IconClose, IconFolder, IconPlus } from './icons';
import { Popover } from './Popover';
import './LarkSelfTriggerSettings.css';

type TriggerDraft = ReturnType<typeof selfTriggersOf>;
type HostOption = Pick<HostInfo, 'id' | 'label' | 'status'>;

function hostState(status: HostOption['status']): string {
  return status === 'online' ? t('lark.selfTriggers.hostOnline')
    : status === 'connecting' ? t('lark.selfTriggers.hostConnecting')
      : t('lark.selfTriggers.hostOffline');
}

function HostPicker({ value, hosts, allowAuto, label, onChange }: {
  value: string;
  hosts: HostOption[];
  allowAuto: boolean;
  label: string;
  onChange: (hostId: string) => void;
}) {
  const labelFor = (id: string) => id === 'auto' ? t('lark.selfTriggers.targetAuto')
    : id === 'local' ? t('lark.selfTriggers.targetLocal')
      : hosts.find(host => host.id === id)?.label || id;
  return <Popover label={label} placement="below" align="end" panelClassName="personal-models" triggerClassName="context-btn lark-route-host-picker"
    trigger={<>{labelFor(value)}<IconChevron size={13} open /></>}>
    {close => <>
      {allowAuto && <button className="pop-item compact" role="menuitemradio" aria-checked={value === 'auto'}
        onClick={() => { close(); onChange('auto'); }}>{t('lark.selfTriggers.targetAuto')}</button>}
      <button className="pop-item compact" role="menuitemradio" aria-checked={value === 'local'}
        onClick={() => { close(); onChange('local'); }}>{t('lark.selfTriggers.targetLocal')}</button>
      {hosts.filter(host => host.id !== 'local').map(host => <button key={host.id} className="pop-item compact lark-route-host-option"
        role="menuitemradio" aria-checked={value === host.id}
        onClick={() => { close(); onChange(host.id); }}>
        <span>{host.label || host.id}</span><small>{hostState(host.status)}</small>
      </button>)}
    </>}
  </Popover>;
}

export function LarkSelfTriggerSettings({ api, channel, status, onChange }: {
  api: Api;
  channel: { selfTriggers?: TriggerDraft };
  status: LarkChannelStatus | null;
  onChange: (next: TriggerDraft) => void;
}) {
  const triggers = selfTriggersOf(channel);
  const [phrase, setPhrase] = useState('');
  const [error, setError] = useState('');
  const [routeError, setRouteError] = useState('');
  const [roots, setRoots] = useState<string[] | null>(null);
  const [picking, setPicking] = useState(false);
  const [hosts, setHosts] = useState<HostOption[]>([]);
  const [addingRoute, setAddingRoute] = useState(false);
  const [routeKeywords, setRouteKeywords] = useState('');
  const [routeHost, setRouteHost] = useState('local');
  const [routeCwd, setRouteCwd] = useState('');
  const update = (patch: Partial<TriggerDraft>) => onChange({ ...triggers, ...patch });
  const targetHost = triggers.targetHost ?? 'auto';
  const fixedRemote = targetHost !== 'auto' && targetHost !== 'local';
  const routes = triggers.routes ?? [];

  useEffect(() => {
    if (!triggers.enabled) return;
    let alive = true;
    void api.hosts().then(found => { if (alive) setHosts(found); }).catch(() => { /* Local routing remains available. */ });
    return () => { alive = false; };
  }, [api, triggers.enabled]);

  const configuredHosts = (): HostOption[] => {
    const known = new Map(hosts.map(host => [host.id, host]));
    const ids = [targetHost, ...routes.map(rule => rule.hostId), routeHost];
    for (const id of ids) {
      if (id === 'auto' || id === 'local' || known.has(id)) continue;
      known.set(id, { id, label: id, status: 'offline' });
    }
    return [...known.values()];
  };
  const hostName = (id: string) => id === 'local' ? t('lark.selfTriggers.targetLocal')
    : configuredHosts().find(host => host.id === id)?.label || id;

  const pickDirectory = () => {
    setError('');
    if (roots) { setPicking(true); return; }
    void api.workdirs().then(value => { setRoots(value.workdirs); setPicking(true); }).catch(() => setRoots([]));
  };
  const add = () => {
    const result = addSelfTriggerPhrase(triggers.phrases, phrase);
    if (!result.ok) {
      if (result.reason !== 'empty') setError(t(`lark.selfTriggers.${result.reason}`));
      return;
    }
    update({ phrases: result.phrases });
    setPhrase(''); setError('');
  };
  const openRouteEditor = () => {
    setRouteHost(fixedRemote ? targetHost : 'local');
    setRouteKeywords(''); setRouteCwd(''); setRouteError(''); setAddingRoute(true);
  };
  const addRoute = () => {
    const result = researchRouteDraft(routes, routeKeywords, routeHost, routeCwd);
    if (!result.ok) {
      const message = result.reason === 'empty' ? t('lark.selfTriggers.routeEmpty')
        : result.reason === 'long' ? t('lark.selfTriggers.routeLong')
          : result.reason === 'manyKeywords' ? t('lark.selfTriggers.routeManyKeywords')
            : result.reason === 'manyRoutes' ? t('lark.selfTriggers.routeManyRoutes')
              : t('lark.selfTriggers.routeCwdInvalid');
      setRouteError(message);
      return;
    }
    update({ routes: [...routes, result.rule] });
    setAddingRoute(false); setRouteError(''); setRouteKeywords(''); setRouteCwd('');
  };
  const routeLabel = (keywords: string[], hostId: string, cwd?: string | null) =>
    `${keywords.join('、')} → ${hostName(hostId)}${cwd ? ` · ${cwd}` : ''}`;

  const lastError = status?.selfTrigger?.lastError ?? null;
  const lastScanAt = status?.selfTrigger?.lastScanAt ?? null;
  const count = status?.selfTrigger?.count ?? 0;
  return <section className="lark-self-trigger" aria-label={t('lark.selfTriggers.title')}>
    <div className="personal-setting-line lark-self-trigger-head">
      <span>{t('lark.selfTriggers.title')}<small>{t('lark.selfTriggers.hint')}</small></span>
      <button className="personal-switch" role="switch" aria-checked={triggers.enabled} aria-label={t('lark.selfTriggers.title')}
        onClick={() => { update({ enabled: !triggers.enabled }); setError(''); }}><span /></button>
    </div>
    {triggers.enabled && <div className="lark-self-trigger-body">
      <div className="lark-group">
        <span>{t('lark.selfTriggers.phrases')}</span>
        <div className="lark-items">
          {triggers.phrases.map(item => <div className="lark-item" key={item}>
            <span>{item}</span>
            <button className="lark-remove" aria-label={t('lark.selfTriggers.remove', item)}
              onClick={() => update({ phrases: triggers.phrases.filter(existing => existing !== item) })}><IconClose size={13} /></button>
          </div>)}
          <div className="lark-self-trigger-add">
            <input value={phrase} aria-label={t('lark.selfTriggers.placeholder')} placeholder={t('lark.selfTriggers.placeholder')}
              onChange={event => { setPhrase(event.target.value); setError(''); }}
              onKeyDown={event => {
                if (event.key === 'Enter' && !event.nativeEvent.isComposing) { event.preventDefault(); add(); }
              }} />
            <button className="lark-add" onClick={add}><IconPlus size={13} />{t('lark.selfTriggers.add')}</button>
          </div>
        </div>
      </div>
      {error && <p className="lark-self-trigger-error" role="alert">{error}</p>}
      {triggers.phrases.length === 0 && <p className="lark-self-trigger-error" role="status">{t('lark.selfTriggers.empty')}</p>}

      <div className="lark-group">
        <span>{t('lark.selfTriggers.target')}</span>
        <div className="lark-items">
          <HostPicker value={targetHost} hosts={configuredHosts()} allowAuto label={t('lark.selfTriggers.target')}
            onChange={hostId => update({ targetHost: hostId })} />
        </div>
      </div>

      <div className="lark-group">
        <span>{fixedRemote ? t('lark.selfTriggers.remoteCwd') : t('lark.selfTriggers.directory')}</span>
        <div className="lark-self-trigger-dir">
          {fixedRemote ? <input className="lark-route-input lark-route-cwd-input" value={triggers.cwd ?? ''}
            aria-label={t('lark.selfTriggers.remoteCwd')} placeholder={t('lark.selfTriggers.remoteCwdPlaceholder')}
            onChange={event => update({ cwd: event.target.value.trim() || null })} />
            : <>
              <button className="context-btn personal-directory" onClick={pickDirectory}>
                <IconFolder size={15} />{triggers.cwd || t('lark.selfTriggers.scratchDefault')}
              </button>
              {triggers.cwd && <button className="lark-remove" aria-label={t('lark.selfTriggers.clearDirectory')}
                onClick={() => update({ cwd: null })}><IconClose size={13} /></button>}
            </>}
        </div>
      </div>

      <div className="lark-group lark-self-trigger-routes">
        <span>{t('lark.selfTriggers.routes')}</span>
        <div className="lark-items lark-route-list">
          {routes.map((rule, index) => <div className="lark-route-rule" key={`${rule.hostId}:${rule.keywords.join(',')}:${index}`}>
            <span className="lark-route-keywords">{rule.keywords.join('、')}</span>
            <span className="lark-route-arrow" aria-hidden="true">→</span>
            <span className="lark-route-host">{hostName(rule.hostId)}</span>
            {rule.cwd && <span className="lark-route-cwd" title={rule.cwd}>{rule.cwd}</span>}
            <button className="lark-remove" aria-label={t('lark.selfTriggers.removeRoute', routeLabel(rule.keywords, rule.hostId, rule.cwd))}
              onClick={() => update({ routes: routes.filter((_, routeIndex) => routeIndex !== index) })}><IconClose size={13} /></button>
          </div>)}
          {addingRoute && <div className="lark-route-editor">
            <input className="lark-route-input lark-route-keywords-input" value={routeKeywords} autoFocus
              aria-label={t('lark.selfTriggers.routeKeywords')} placeholder={t('lark.selfTriggers.routeKeywords')}
              onChange={event => { setRouteKeywords(event.target.value); setRouteError(''); }}
              onKeyDown={event => { if (event.key === 'Enter' && !event.nativeEvent.isComposing) { event.preventDefault(); addRoute(); } }} />
            <HostPicker value={routeHost} hosts={configuredHosts()} allowAuto={false} label={t('lark.selfTriggers.routeTarget')}
              onChange={setRouteHost} />
            <input className="lark-route-input lark-route-cwd-input" value={routeCwd}
              aria-label={t('lark.selfTriggers.routeCwd')} placeholder={t('lark.selfTriggers.routeCwdDefault')}
              onChange={event => { setRouteCwd(event.target.value); setRouteError(''); }}
              onKeyDown={event => { if (event.key === 'Enter' && !event.nativeEvent.isComposing) { event.preventDefault(); addRoute(); } }} />
            <button className="lark-add" onClick={addRoute}><IconPlus size={13} />{t('lark.selfTriggers.add')}</button>
            <button className="lark-remove" aria-label={t('common.cancel')} onClick={() => setAddingRoute(false)}><IconClose size={13} /></button>
          </div>}
          {!addingRoute && routes.length < MAX_RESEARCH_ROUTES && <button className="lark-add lark-route-add" onClick={openRouteEditor}>
            <IconPlus size={13} />{t('lark.selfTriggers.addRoute')}</button>}
          {routeError && <p className="lark-self-trigger-error lark-route-error" role="alert">{routeError}</p>}
        </div>
      </div>

      <div className="lark-group">
        <span>{t('lark.selfTriggers.interval')}</span>
        <Popover label={t('lark.selfTriggers.interval')} placement="below" panelClassName="personal-models" triggerClassName="context-btn"
          trigger={<>{t('lark.selfTriggers.everySeconds', triggers.pollIntervalSec)}<IconChevron size={13} open /></>}>
          {close => SELF_TRIGGER_INTERVALS.map(seconds => <button key={seconds} className="pop-item compact" role="menuitemradio"
            aria-checked={triggers.pollIntervalSec === seconds}
            onClick={() => { close(); update({ pollIntervalSec: seconds }); }}>{t('lark.selfTriggers.everySeconds', seconds)}</button>)}
        </Popover>
      </div>
      <p className={`lark-self-trigger-status${lastError ? ' personal-warning' : ''}`} role="status">
        {lastError ? t('lark.selfTriggers.lastError', lastError)
          : lastScanAt ? t('lark.selfTriggers.status', timeAgo(lastScanAt, Date.now()), count)
            : t('lark.selfTriggers.notYet')}
      </p>
    </div>}
    {picking && roots && <DirectoryPicker api={api} allowedOnly roots={roots} selected={triggers.cwd ?? ''} machine=""
      onRootsChange={() => {}} onManageRoots={() => {}} onSelect={cwd => update({ cwd })} onClose={() => setPicking(false)} />}
  </section>;
}
