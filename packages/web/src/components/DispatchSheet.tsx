import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  normalizeDispatchPermission,
  type DispatchPermissionMode,
} from '../../../daemon/src/dispatch-defaults';
import type { AgentInfo, Api, DispatchPromptData, ModelOption, UserInputAnswer } from '../api';
import { t } from '../i18n';
import { PERMISSION_LABELS, PERMISSION_ORDER } from '../permissions';
import type { Item } from '../timeline';
import { effortsForModel, ModelPicker } from './Pickers';
import { Popover } from './Popover';
import {
  AgentMark,
  IconAgent,
  IconCheck,
  IconChevron,
  IconFolder,
  IconHand,
  IconShield,
  IconShieldAlert,
  IconWorktree,
} from './icons';
import './dispatch-sheet.css';

export interface DispatchSheetProps {
  item: Extract<Item, { kind: 'input' }>;
  dispatch: DispatchPromptData;
  api: Api;
  agents: readonly AgentInfo[];
  index: number;
  total: number;
  onAnswer: (id: string, answer: UserInputAnswer) => Promise<void> | void;
}

function renderPermissionIcon(mode: DispatchPermissionMode | null, size = 14) {
  if (mode === 'ask') return <IconHand size={size} />;
  if (mode === 'full_access') return <IconShieldAlert size={size} />;
  return <IconShield size={size} />;
}

function permissionChipLabel(mode: DispatchPermissionMode | null): string {
  if (!mode) return t('dispatchSettings.permissionDefault');
  return PERMISSION_LABELS[mode]?.short ?? PERMISSION_LABELS[mode]?.label ?? mode;
}

function permissionMenuLabel(mode: DispatchPermissionMode | null): string {
  if (!mode) return t('dispatchSettings.permissionDefault');
  return PERMISSION_LABELS[mode]?.label ?? mode;
}

/**
 * Single-card inline confirmation for delegating a task from the main conversation:
 * displays the task, compact capsule pickers for Agent / Model / Effort / Permission / Worktree,
 * a single-line progressive "remember & auto-dispatch" checkbox (thread or global), and
 * Cancel / Start dispatch actions.
 */
export function DispatchSheet({
  item,
  dispatch,
  api,
  agents,
  index,
  total,
  onAnswer,
}: DispatchSheetProps) {
  const [agent, setAgent] = useState<string>(dispatch.defaultAgent);
  const [model, setModel] = useState<string | null>(dispatch.defaultModel);
  const [effort, setEffort] = useState<string | null>(dispatch.defaultEffort);
  const [permission, setPermission] = useState<DispatchPermissionMode | null>(dispatch.defaultPermission);
  const [worktree, setWorktree] = useState<boolean>(dispatch.defaultWorktree);
  const [rememberChecked, setRememberChecked] = useState<boolean>(true);
  const [rememberScope, setRememberScope] = useState<'thread' | 'global'>('thread');
  const [modelsByAgent, setModelsByAgent] = useState<Record<string, ModelOption[]>>({});
  const [busy, setBusy] = useState<boolean>(false);
  const [error, setError] = useState<string>('');

  const selectableAgents = useMemo(() => {
    const visible = agents.filter((a) => !a.hidden && a.available);
    const base = visible.length ? visible : agents.filter((a) => !a.hidden);
    const seen = new Set(base.map((a) => a.id));
    const extras: AgentInfo[] = [];
    const expectedIds = new Set<string>([dispatch.defaultAgent, ...Object.keys(dispatch.agentDefaults)]);
    for (const id of expectedIds) {
      if (!id || seen.has(id)) continue;
      seen.add(id);
      const existing = agents.find((a) => a.id === id);
      extras.push(existing ?? {
        id,
        label: id,
        available: true,
        capabilities: {
          resume: false,
          modelSwitch: false,
          approvals: false,
          permissionModes: [],
          effortLevels: [],
          images: false,
          deleteSession: false,
          history: false,
          quota: false,
          fork: false,
        },
      } as AgentInfo);
    }
    return [...base, ...extras];
  }, [agents, dispatch.agentDefaults, dispatch.defaultAgent]);

  const activeAgentInfo = selectableAgents.find((a) => a.id === agent) ?? selectableAgents[0];
  const activeAgentId = activeAgentInfo?.id ?? agent;

  const loadModels = useCallback((agentId: string) => {
    if (!agentId) return;
    const info = agents.find((a) => a.id === agentId);
    if (info?.capabilities?.modelCatalog === false) return;
    void api.models(agentId)
      .then((list) => {
        setModelsByAgent((prev) => ({ ...prev, [agentId]: list }));
      })
      .catch(() => undefined);
  }, [agents, api]);

  useEffect(() => {
    if (activeAgentId && !modelsByAgent[activeAgentId]) {
      loadModels(activeAgentId);
    }
  }, [activeAgentId, loadModels, modelsByAgent]);

  const activeModels = activeAgentId ? (modelsByAgent[activeAgentId] ?? []) : [];
  const activeEffortFallback = activeAgentInfo?.capabilities?.effortLevels ?? [];
  const supportedPerms = useMemo(() => {
    const raw = activeAgentInfo?.capabilities?.permissionModes ?? [];
    return PERMISSION_ORDER.filter((m): m is DispatchPermissionMode => raw.includes(m));
  }, [activeAgentInfo]);
  const activePerm: DispatchPermissionMode | null = permission
    ? normalizeDispatchPermission(
        permission,
        supportedPerms,
        activeAgentInfo?.capabilities?.defaultPermissionMode,
      )
    : null;

  const handleAgentChange = (nextAgentId: string) => {
    if (nextAgentId === activeAgentId) return;
    const nextInfo = selectableAgents.find((a) => a.id === nextAgentId);
    const nextDefault = dispatch.agentDefaults[nextAgentId];
    const nextPerm = nextDefault?.permissionMode
      ? normalizeDispatchPermission(
          nextDefault.permissionMode,
          nextInfo?.capabilities?.permissionModes,
          nextInfo?.capabilities?.defaultPermissionMode,
        )
      : null;
    setAgent(nextAgentId);
    setModel(nextDefault?.model ?? null);
    setEffort(nextDefault?.effort ?? null);
    setPermission(nextPerm);
    loadModels(nextAgentId);
  };

  const handleModelChange = (nextModel: string | null) => {
    const nextEfforts = effortsForModel(activeModels, nextModel, activeEffortFallback);
    setModel(nextModel);
    if (effort && !nextEfforts.includes(effort)) setEffort(null);
  };

  const submit = async (answer: UserInputAnswer) => {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      await onAnswer(item.inputId, answer);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setBusy(false);
    }
  };

  const handleStart = () => {
    const scope = rememberChecked ? rememberScope : 'once';
    void submit({
      answers: {
        agent: [activeAgentId],
        remember: [scope],
        model: [model ?? '__default__'],
        effort: [effort ?? '__default__'],
        permission: [activePerm ?? '__default__'],
        worktree: [worktree ? 'true' : 'false'],
      },
    });
  };

  const count = total > 1 ? `${index}/${total}` : undefined;
  const rememberLabel = rememberScope === 'global'
    ? t('dispatchCard.rememberGlobal')
    : t('dispatchCard.rememberThread');
  const scopeSwitchLabel = rememberScope === 'global'
    ? t('dispatchCard.switchToThread')
    : t('dispatchCard.switchToGlobal');

  return (
    <div className="action-sheet dispatch-sheet" data-testid="dispatch-sheet">
      <section className="action-sheet-card" role="dialog" aria-label={t('dispatchCard.aria')}>
        <div className="sheet-head">
          <span className="sheet-label">{t('dispatchCard.label')}</span>
          {count && <span className="sheet-count">{count}</span>}
        </div>
        <div className="dispatch-sheet-task" data-testid="dispatch-card-task">{dispatch.task}</div>

        <div className="dispatch-sheet-chips" data-testid="dispatch-card-chips">
          <Popover
            label={t('pickers.whichAgent')}
            align="start"
            placement="above"
            triggerClassName="dispatch-sheet-chip"
            triggerLabel={activeAgentInfo?.label ?? activeAgentId}
            disabled={busy || selectableAgents.length === 0}
            trigger={
              <>
                {activeAgentInfo?.icon ? (
                  <AgentMark path={activeAgentInfo.icon} size={15} />
                ) : (
                  <IconAgent size={15} />
                )}
                <span>{activeAgentInfo?.label ?? activeAgentId}</span>
                <IconChevron size={12} open />
              </>
            }
          >
            {(close) => (
              <>
                <div className="pop-title">{t('pickers.whichAgent')}</div>
                {selectableAgents.map((candidate) => {
                  const checked = candidate.id === activeAgentId;
                  return (
                    <button
                      key={candidate.id}
                      type="button"
                      role="menuitemradio"
                      aria-checked={checked}
                      className="pop-item compact"
                      data-dispatch-agent={candidate.id}
                      onClick={() => {
                        handleAgentChange(candidate.id);
                        close();
                      }}
                    >
                      <span className="pop-item-icon">
                        {candidate.icon ? <AgentMark path={candidate.icon} size={15} /> : <IconAgent size={15} />}
                      </span>
                      <span className="pop-item-text">
                        <span className="pop-item-label">{candidate.label}</span>
                      </span>
                      {checked && (
                        <span className="pop-item-check">
                          <IconCheck size={15} />
                        </span>
                      )}
                    </button>
                  );
                })}
              </>
            )}
          </Popover>

          <div className="dispatch-sheet-model-slot" data-testid="dispatch-card-model">
            <ModelPicker
              catalog={activeAgentInfo?.capabilities?.modelCatalog}
              models={activeModels}
              model={model}
              efforts={activeEffortFallback}
              effort={effort}
              quietFor={activeAgentInfo?.label ?? activeAgentId}
              onOpen={() => loadModels(activeAgentId)}
              onModel={handleModelChange}
              onEffort={setEffort}
            />
          </div>

          {supportedPerms.length > 0 && (
            <Popover
              label={t('dispatchSettings.permission')}
              align="start"
              placement="above"
              triggerClassName={`dispatch-sheet-chip${activePerm === 'full_access' ? ' warn' : ''}`}
              triggerLabel={permissionMenuLabel(activePerm)}
              disabled={busy}
              trigger={
                <>
                  {renderPermissionIcon(activePerm, 14)}
                  <span>{permissionChipLabel(activePerm)}</span>
                  <IconChevron size={12} open />
                </>
              }
            >
              {(close) => (
                <>
                  <div className="pop-title">{t('dispatchSettings.permission')}</div>
                  <button
                    type="button"
                    role="menuitemradio"
                    aria-checked={activePerm === null}
                    className="pop-item compact"
                    data-dispatch-permission="default"
                    onClick={() => {
                      setPermission(null);
                      close();
                    }}
                  >
                    <span className="pop-item-icon"><IconShield size={15} /></span>
                    <span className="pop-item-label">{t('dispatchSettings.permissionDefault')}</span>
                    <span className="pop-item-check">{activePerm === null && <IconCheck size={14} />}</span>
                  </button>
                  {supportedPerms.map((perm) => (
                    <button
                      key={perm}
                      type="button"
                      role="menuitemradio"
                      aria-checked={activePerm === perm}
                      className={`pop-item compact${perm === 'full_access' ? ' warn' : ''}`}
                      data-dispatch-permission={perm}
                      onClick={() => {
                        setPermission(perm);
                        close();
                      }}
                    >
                      <span className="pop-item-icon">{renderPermissionIcon(perm, 15)}</span>
                      <span className="pop-item-label">{permissionMenuLabel(perm)}</span>
                      <span className="pop-item-check">{activePerm === perm && <IconCheck size={14} />}</span>
                    </button>
                  ))}
                </>
              )}
            </Popover>
          )}

          <button
            type="button"
            className={`dispatch-sheet-chip${worktree ? ' active' : ''}`}
            aria-pressed={worktree}
            title={t('dispatchCard.worktreeTitle')}
            disabled={busy}
            data-testid="dispatch-card-worktree"
            onClick={() => setWorktree((prev) => !prev)}
          >
            {worktree ? <IconWorktree size={14} /> : <IconFolder size={14} />}
            <span>{worktree ? t('dispatchCard.worktreeNew') : t('dispatchCard.worktreeCurrent')}</span>
          </button>
        </div>

        <div className="dispatch-sheet-remember" data-testid="dispatch-card-remember">
          <button
            type="button"
            role="checkbox"
            aria-checked={rememberChecked}
            className="dispatch-sheet-remember-btn"
            disabled={busy}
            data-testid="dispatch-card-remember-toggle"
            onClick={() => setRememberChecked((prev) => !prev)}
          >
            <span className={`dispatch-sheet-checkbox${rememberChecked ? ' on' : ''}`} aria-hidden="true">
              {rememberChecked && <IconCheck size={12} />}
            </span>
            <span>{rememberLabel}</span>
          </button>
          {rememberChecked && (
            <>
              <span className="dispatch-sheet-dot" aria-hidden="true">·</span>
              <button
                type="button"
                className="dispatch-sheet-scope-btn"
                disabled={busy}
                data-testid="dispatch-card-scope-toggle"
                onClick={() => setRememberScope((prev) => (prev === 'thread' ? 'global' : 'thread'))}
              >
                {scopeSwitchLabel}
              </button>
            </>
          )}
        </div>

        <div className="dispatch-sheet-footer" aria-busy={busy}>
          <span className="dispatch-sheet-status" role="status">
            {busy && <><span className="spinner" aria-hidden="true" />{t('dispatchCard.starting')}</>}
          </span>
          <button
            type="button"
            className="ghost"
            disabled={busy}
            data-testid="dispatch-card-cancel"
            onClick={() => void submit({ cancelled: true })}
          >
            {t('common.cancel')}
          </button>
          <button
            type="button"
            className="primary"
            disabled={busy || !activeAgentId}
            data-testid="dispatch-card-submit"
            onClick={handleStart}
          >
            {t('dispatchCard.start')}
          </button>
        </div>
        {error && <div className="sheet-error" role="alert">{error}</div>}
      </section>
    </div>
  );
}
