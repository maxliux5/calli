import { useEffect, useRef, useState } from 'react';
import type { AgentInfo, Api, ModelOption, SwarmSettings, SwarmTierTarget } from '../api';
import { t, type MessageKey } from '../i18n';
import { IconCheck, IconChevron } from './icons';
import { Popover } from './Popover';
import './swarm-settings.css';

type TierName = keyof SwarmSettings['tiers'];
type NumericKey = 'maxConcurrentRead' | 'maxConcurrentWrite' | 'maxTasksPerBatch';

const TIERS: Array<{ name: TierName; label: MessageKey }> = [
  { name: 'director', label: 'swarm.role.director' },
  { name: 'codeWorker', label: 'swarm.role.codeWorker' },
  { name: 'readWorker', label: 'swarm.role.readWorker' },
  { name: 'reviewer', label: 'swarm.role.reviewer' },
];

const NUMBERS: Array<{ key: NumericKey; label: MessageKey; min: number; max: number; testId: string }> = [
  { key: 'maxConcurrentRead', label: 'swarm.readConcurrency', min: 1, max: 8, testId: 'swarm-read-concurrency' },
  { key: 'maxConcurrentWrite', label: 'swarm.writeConcurrency', min: 1, max: 4, testId: 'swarm-write-concurrency' },
  { key: 'maxTasksPerBatch', label: 'swarm.batchLimit', min: 1, max: 12, testId: 'swarm-batch-limit' },
];

const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];

function cleanTier(tier: SwarmTierTarget): SwarmTierTarget {
  return Object.fromEntries(Object.entries(tier).filter(([, value]) => typeof value === 'string' && value.trim())) as SwarmTierTarget;
}

function ChoiceMenu({ value, label, options, inheritLabel, disabled, testId, allowCustom = false, onPick, onOpen }: {
  value: string | undefined;
  label: string;
  inheritLabel?: string;
  options: Array<{ value: string; label: string }>;
  disabled?: boolean;
  testId: string;
  allowCustom?: boolean;
  onPick: (value: string | undefined) => void;
  onOpen?: () => void;
}) {
  const current = options.find(option => option.value === value)?.label ?? value;
  return <Popover label={label} placement="below" align="start" triggerClassName="context-btn swarm-choice"
    triggerLabel={`${label}: ${current || inheritLabel}`} disabled={disabled} onOpen={onOpen}
    trigger={<><span data-testid={testId}>{current || inheritLabel}</span><IconChevron size={11} open /></>}>
    {close => <div className="swarm-menu" data-testid={`${testId}-menu`}>
      <div className="pop-title">{label}</div>
      <div className="pop-scroll">
        {inheritLabel ? <button type="button" className="pop-item compact" role="menuitemradio" aria-checked={!value}
          onClick={() => { onPick(undefined); close(); }}>
          <span className="pop-item-label">{inheritLabel}</span>{!value && <span className="pop-item-check"><IconCheck size={14} /></span>}
        </button> : null}
        {options.map(option => <button key={option.value} type="button" className="pop-item compact"
          role="menuitemradio" aria-checked={value === option.value} data-value={option.value}
          onClick={() => { onPick(option.value); close(); }}>
          <span className="pop-item-label">{option.label}</span>
          {value === option.value && <span className="pop-item-check"><IconCheck size={14} /></span>}
        </button>)}
      </div>
      {allowCustom && <CustomValue initial={value ?? ''} label={label} onApply={next => { onPick(next || undefined); close(); }} />}
    </div>}
  </Popover>;
}

function CustomValue({ initial, label, onApply }: { initial: string; label: string; onApply: (value: string) => void }) {
  const [value, setValue] = useState(initial);
  return <div className="swarm-custom-value">
    <input type="text" value={value} aria-label={t('swarm.customValue', label)} placeholder={t('swarm.customPlaceholder')}
      onChange={event => setValue(event.target.value)} onKeyDown={event => { if (event.key === 'Enter') onApply(value.trim()); }} />
    <button type="button" className="ghost" onClick={() => onApply(value.trim())}>{t('swarm.applyCustom')}</button>
  </div>;
}

function ModelChoice({ api, agent, value, disabled, testId, onPick }: {
  api: Api; agent?: string; value?: string; disabled?: boolean; testId: string; onPick: (model: string | undefined) => void;
}) {
  const [models, setModels] = useState<ModelOption[]>([]);
  const [loadedFor, setLoadedFor] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const load = () => {
    if (!agent || loading || loadedFor === agent) return;
    setLoading(true);
    void api.models(agent).then(next => { setModels(next); setLoadedFor(agent); }).catch(() => { setModels([]); setLoadedFor(agent); })
      .finally(() => setLoading(false));
  };
  useEffect(() => {
    let live = true;
    setModels([]);
    setLoadedFor(null);
    if (!agent) return () => { live = false; };
    setLoading(true);
    void api.models(agent).then(next => {
      if (!live) return;
      setModels(next);
      setLoadedFor(agent);
    }).catch(() => { if (live) setLoadedFor(agent); }).finally(() => { if (live) setLoading(false); });
    return () => { live = false; };
  }, [api, agent]);
  return <ChoiceMenu value={value} label={t('swarm.model')} inheritLabel={t('swarm.inherit')} disabled={disabled} testId={testId}
    allowCustom options={models.map(model => ({ value: model.id, label: model.label }))} onPick={onPick} onOpen={load} />;
}

function TierRow({ api, name, label, target, agents, disabled, onChange }: {
  api: Api; name: TierName; label: string; target: SwarmTierTarget; agents: AgentInfo[]; disabled?: boolean;
  onChange: (patch: Partial<SwarmTierTarget>) => void;
}) {
  const testId = `swarm-tier-${name}`;
  return <div className="swarm-tier" data-testid={testId}>
    <span className="swarm-tier-name">{label}</span>
    <div className="swarm-tier-controls">
      <span className="swarm-control"><small>{t('swarm.agent')}</small><ChoiceMenu value={target.agent} label={t('swarm.agent')} inheritLabel={t('swarm.inherit')} disabled={disabled}
        testId={`${testId}-agent`} options={agents.map(agent => ({ value: agent.id, label: agent.label }))}
        onPick={agent => onChange({ agent })} /></span>
      <span className="swarm-control"><small>{t('swarm.model')}</small><ModelChoice api={api} agent={target.agent} value={target.model} disabled={disabled} testId={`${testId}-model`}
        onPick={model => onChange({ model })} /></span>
      <span className="swarm-control"><small>{t('swarm.effort')}</small><ChoiceMenu value={target.effort} label={t('swarm.effort')} inheritLabel={t('swarm.inherit')} disabled={disabled}
        testId={`${testId}-effort`} allowCustom options={EFFORTS.map(effort => ({ value: effort, label: effort }))}
        onPick={effort => onChange({ effort })} /></span>
    </div>
  </div>;
}

/** Assistant settings for bounded fan-out, role targets, and provider circuit breakers. */
export function SwarmSettings({ api, agents }: { api: Api; agents: AgentInfo[] }) {
  const [value, setValue] = useState<SwarmSettings | null>(null);
  const [error, setError] = useState('');
  const [retry, setRetry] = useState(0);
  const [saving, setSaving] = useState(false);
  const valueRef = useRef<SwarmSettings | null>(null);
  const writeQueue = useRef<Promise<void>>(Promise.resolve());
  const pendingWrites = useRef(0);

  useEffect(() => {
    if (api.demo) return;
    let live = true;
    setError('');
    void api.swarmSettings().then(next => {
      if (!live) return;
      valueRef.current = next;
      setValue(next);
    }).catch(err => { if (live) setError(String(err)); });
    return () => { live = false; };
  }, [api, retry]);

  if (api.demo) return null;

  const commit = (change: (draft: SwarmSettings) => void) => {
    const current = valueRef.current;
    if (!current) return;
    const draft = structuredClone(current);
    change(draft);
    valueRef.current = draft;
    setValue(draft);
    setError('');
    pendingWrites.current++;
    setSaving(true);
    writeQueue.current = writeQueue.current.catch(() => undefined).then(async () => {
      try {
        const saved = await api.saveSwarmSettings(draft);
        // A later optimistic edit may already include this draft's change. Never overwrite it
        // with this older response; the queued later PUT persists the newer full object.
        if (valueRef.current === draft) {
          valueRef.current = saved;
          setValue(saved);
        }
      } catch (err) {
        setError(String(err));
      } finally {
        pendingWrites.current--;
        if (pendingWrites.current === 0) setSaving(false);
      }
    });
  };

  return <section className="swarm-settings" aria-label={t('swarm.title')} data-testid="swarm-settings-section">
    <div className="personal-setting-line general-setting-line">
      <span>{t('swarm.title')}<small>{t('swarm.hint')}</small></span>
      <button type="button" className="personal-switch" role="switch" aria-checked={value?.enabled ?? false}
        aria-label={t('swarm.enabled')} data-testid="swarm-enabled" disabled={!value || saving}
        onClick={() => void commit(draft => { draft.enabled = !draft.enabled; })}><span /></button>
    </div>
    <div className="swarm-numbers">
      {NUMBERS.map(field => <label key={field.key} className="swarm-number">
        <span>{t(field.label)}</span>
        <ChoiceMenu value={String(value?.[field.key] ?? '')} label={t(field.label)} inheritLabel=""
          disabled={!value || saving} testId={field.testId}
          options={Array.from({ length: field.max - field.min + 1 }, (_, index) => {
            const number = field.min + index;
            return { value: String(number), label: String(number) };
          })}
          onPick={next => { if (next) void commit(draft => { draft[field.key] = Number(next); }); }} />
      </label>)}
    </div>
    <div className="swarm-roles-head">
      <span>{t('swarm.roles')}</span>
      <small>{t('swarm.rolesHint')}</small>
    </div>
    <div className="swarm-roles">
      {TIERS.map(role => <TierRow key={role.name} api={api} name={role.name} label={t(role.label)}
        target={value?.tiers[role.name] ?? {}} agents={agents} disabled={!value || saving}
        onChange={patch => commit(draft => { draft.tiers[role.name] = cleanTier({ ...draft.tiers[role.name], ...patch }); })} />)}
    </div>
    <div className="swarm-breakers">
      {(['throttleOn429', 'haltOn403'] as const).map(key => <div className="personal-setting-line" key={key}>
        <span>{t(key === 'throttleOn429' ? 'swarm.throttle429' : 'swarm.halt403')}
          <small>{t(key === 'throttleOn429' ? 'swarm.throttleHint' : 'swarm.haltHint')}</small></span>
        <button type="button" className="personal-switch" role="switch" disabled={!value || saving}
          aria-checked={value?.circuitBreaker[key] ?? true} data-testid={`swarm-${key}`}
          aria-label={t(key === 'throttleOn429' ? 'swarm.throttle429' : 'swarm.halt403')}
          onClick={() => void commit(draft => { draft.circuitBreaker[key] = !draft.circuitBreaker[key]; })}><span /></button>
      </div>)}
    </div>
    {error && <p className="panel-error" role="alert">{error} {!value && <button type="button" className="ghost"
      onClick={() => setRetry(n => n + 1)}>{t('common.retry')}</button>}</p>}
    {saving && <p className="sr-only" role="status">{t('general.saving')}</p>}
  </section>;
}
