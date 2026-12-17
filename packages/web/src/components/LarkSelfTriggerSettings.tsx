import { useState } from 'react';
import type { Api, LarkChannelStatus } from '../api';
import { t } from '../i18n';
import { addSelfTriggerPhrase, SELF_TRIGGER_INTERVALS, selfTriggersOf } from '../lark-self-trigger';
import { timeAgo } from '../sessions';
import { DirectoryPicker } from './DirectoryPicker';
import { IconChevron, IconClose, IconFolder, IconPlus } from './icons';
import { Popover } from './Popover';
import './LarkSelfTriggerSettings.css';

type TriggerDraft = ReturnType<typeof selfTriggersOf>;

export function LarkSelfTriggerSettings({ api, channel, status, onChange }: {
  api: Api;
  channel: { selfTriggers?: TriggerDraft };
  status: LarkChannelStatus | null;
  onChange: (next: TriggerDraft) => void;
}) {
  const triggers = selfTriggersOf(channel);
  const [phrase, setPhrase] = useState('');
  const [error, setError] = useState('');
  const [roots, setRoots] = useState<string[] | null>(null);
  const [picking, setPicking] = useState(false);
  const update = (patch: Partial<TriggerDraft>) => onChange({ ...triggers, ...patch });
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
        <span>{t('lark.selfTriggers.directory')}</span>
        <div className="lark-self-trigger-dir">
          <button className="context-btn personal-directory" onClick={pickDirectory}>
            <IconFolder size={15} />{triggers.cwd || t('lark.selfTriggers.scratchDefault')}
          </button>
          {triggers.cwd && <button className="lark-remove" aria-label={t('lark.selfTriggers.clearDirectory')}
            onClick={() => update({ cwd: null })}><IconClose size={13} /></button>}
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
