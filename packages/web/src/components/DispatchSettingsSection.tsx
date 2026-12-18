import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  normalizeDispatchPermission,
  type DispatchDefault,
  type DispatchDefaultsPatch,
  type DispatchDefaultsSettings,
  type DispatchPermissionMode,
} from '../../../daemon/src/dispatch-defaults';
import type { AgentInfo, Api, ModelOption, Thread } from '../api';
import { t } from '../i18n';
import { EFFORT_LABELS, PERMISSION_LABELS, PERMISSION_ORDER } from '../permissions';
import { SettingsSection, usePageDraft } from './PageNavigation';
import { effortsForModel, ModelPicker, modelName } from './Pickers';
import { Popover } from './Popover';
import { AutoReviewSettings } from './AutoReviewSettings';
import {
  AgentMark,
  IconAgent,
  IconCheck,
  IconChevron,
  IconHand,
  IconShield,
  IconShieldAlert,
} from './icons';
import './dispatch-settings.css';

export interface DispatchSettingsSectionProps {
  api: Api;
  agents: readonly AgentInfo[];
  threads: readonly Thread[];
}

function renderPermissionIcon(mode: DispatchPermissionMode | null, size = 14) {
  if (mode === 'ask') return <IconHand size={size} />;
  if (mode === 'full_access') return <IconShieldAlert size={size} />;
  return <IconShield size={size} />;
}

function permissionLabel(mode: DispatchPermissionMode | null): string {
  if (!mode) return t('dispatchSettings.permissionDefault');
  return PERMISSION_LABELS[mode]?.label ?? mode;
}

function formatEntrySummary(
  entry: DispatchDefault,
  agents: readonly AgentInfo[],
  modelsByAgent: Record<string, ModelOption[]>,
): string {
  const agentInfo = agents.find((a) => a.id === entry.agent);
  const parts: string[] = [agentInfo?.label ?? entry.agent];
  if (entry.model) {
    const models = modelsByAgent[entry.agent] ?? [];
    parts.push(modelName(models, entry.model));
  }
  if (entry.effort) {
    parts.push(EFFORT_LABELS[entry.effort] ?? entry.effort);
  }
  if (entry.permissionMode) {
    parts.push(PERMISSION_LABELS[entry.permissionMode]?.short ?? entry.permissionMode);
  }
  if (entry.worktree) {
    parts.push(t('dispatchCard.worktreeNew'));
  }
  return parts.join(' · ');
}

/**
 * Settings page for main-conversation task dispatch and automatic supervision/approval:
 * configures the global default Agent / Model / Effort / Permission, direct-dispatch &
 * auto-approval toggles, and per-thread remembered overrides.
 */
export function DispatchSettingsSection({ api, agents, threads }: DispatchSettingsSectionProps) {
  const [settings, setSettings] = useState<DispatchDefaultsSettings | null>(null);
  const [modelsByAgent, setModelsByAgent] = useState<Record<string, ModelOption[]>>({});
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [retry, setRetry] = useState(0);

  const availableAgents = useMemo(() => {
    const live = agents.filter((a) => !a.hidden && a.available);
    return live.length ? live : agents.filter((a) => !a.hidden);
  }, [agents]);

  useEffect(() => {
    let alive = true;
    setError('');
    void api.dispatchSettings()
      .then((next) => { if (alive) setSettings(next); })
      .catch((err) => { if (alive) setError(err instanceof Error ? err.message : String(err)); });
    return () => { alive = false; };
  }, [api, retry]);

  const loadModels = useCallback((agentId: string) => {
    if (!agentId) return;
    const info = agents.find((a) => a.id === agentId);
    if (info?.capabilities?.modelCatalog === false) return;
    void api.models(agentId)
      .then((list) => {
        setModelsByAgent((prev) => ({ ...prev, [agentId]: list }));
      })
      .catch(() => undefined);
  }, [api, agents]);

  const savedGlobal = settings?.global ?? null;
  const activeAgent = savedGlobal?.agent ?? availableAgents[0]?.id ?? '';
  const activeAgentInfo = agents.find((a) => a.id === activeAgent);

  useEffect(() => {
    if (activeAgent && !modelsByAgent[activeAgent]) {
      loadModels(activeAgent);
    }
  }, [activeAgent, loadModels, modelsByAgent]);

  const selectableAgents = useMemo(() => {
    if (!activeAgent || availableAgents.some((a) => a.id === activeAgent)) return availableAgents;
    return [
      ...availableAgents,
      ...(activeAgentInfo
        ? [activeAgentInfo]
        : [{
            id: activeAgent,
            label: activeAgent,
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
          } as AgentInfo]),
    ];
  }, [activeAgent, activeAgentInfo, availableAgents]);

  const activeModels = activeAgent ? (modelsByAgent[activeAgent] ?? []) : [];
  const activeModel = savedGlobal?.model ?? null;
  const activeEffort = savedGlobal?.effort ?? null;
  const activeEffortFallback = activeAgentInfo?.capabilities?.effortLevels ?? [];
  const supportedPerms = useMemo(() => {
    const raw = activeAgentInfo?.capabilities?.permissionModes ?? [];
    return PERMISSION_ORDER.filter((m): m is DispatchPermissionMode => raw.includes(m));
  }, [activeAgentInfo]);
  const activePerm: DispatchPermissionMode | null = savedGlobal?.permissionMode
    ? normalizeDispatchPermission(
        savedGlobal.permissionMode,
        supportedPerms,
        activeAgentInfo?.capabilities?.defaultPermissionMode,
      )
    : null;

  usePageDraft(false, saving);

  const runPatch = async (patch: DispatchDefaultsPatch) => {
    if (saving) return;
    setSaving(true);
    setError('');
    try {
      const updated = await api.patchDispatchSettings(patch);
      setSettings(updated);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const saveGlobal = (next: {
    agent: string;
    model: string | null;
    effort: string | null;
    permissionMode: DispatchPermissionMode | null;
    autoDispatch?: boolean;
  }) => {
    if (!next.agent) return;
    void runPatch({
      global: {
        agent: next.agent,
        model: next.model,
        effort: next.effort,
        permissionMode: next.permissionMode,
        ...(savedGlobal?.worktree ? { worktree: true } : {}),
      },
      ...(next.autoDispatch !== undefined ? { autoDispatch: next.autoDispatch } : {}),
    });
  };

  const handleAgentChange = (nextAgent: string) => {
    const nextInfo = agents.find((a) => a.id === nextAgent);
    const nextModels = modelsByAgent[nextAgent] ?? [];
    const nextEfforts = effortsForModel(nextModels, null, nextInfo?.capabilities?.effortLevels ?? []);
    const nextEffort = activeEffort && nextEfforts.includes(activeEffort) ? activeEffort : null;
    const nextPerm = activePerm
      ? normalizeDispatchPermission(activePerm, nextInfo?.capabilities?.permissionModes, nextInfo?.capabilities?.defaultPermissionMode)
      : null;
    loadModels(nextAgent);
    saveGlobal({
      agent: nextAgent,
      model: null,
      effort: nextEffort,
      permissionMode: nextPerm,
    });
  };

  const handleModelChange = (nextModel: string | null) => {
    if (!activeAgent) return;
    const nextEfforts = effortsForModel(activeModels, nextModel, activeEffortFallback);
    const nextEffort = activeEffort && nextEfforts.includes(activeEffort) ? activeEffort : null;
    saveGlobal({
      agent: activeAgent,
      model: nextModel,
      effort: nextEffort,
      permissionMode: activePerm,
    });
  };

  const handleEffortChange = (nextEffort: string | null) => {
    if (!activeAgent) return;
    saveGlobal({
      agent: activeAgent,
      model: activeModel,
      effort: nextEffort,
      permissionMode: activePerm,
    });
  };

  const handlePermissionChange = (nextPerm: DispatchPermissionMode | null) => {
    if (!activeAgent) return;
    saveGlobal({
      agent: activeAgent,
      model: activeModel,
      effort: activeEffort,
      permissionMode: nextPerm,
    });
  };

  const handleAutoDispatchToggle = (enabled: boolean) => {
    if (enabled && !savedGlobal && activeAgent) {
      saveGlobal({
        agent: activeAgent,
        model: activeModel,
        effort: activeEffort,
        permissionMode: activePerm,
        autoDispatch: true,
      });
      return;
    }
    void runPatch({ autoDispatch: enabled });
  };

  const handleAutoApproveToggle = (enabled: boolean) => {
    void runPatch({ autoApprove: enabled });
  };

  const handleDefaultDelegateToggle = (enabled: boolean) => {
    void runPatch({ defaultDelegate: enabled });
  };

  const handleResetGlobal = () => {
    void runPatch({ resetGlobal: true });
  };

  const handleClearThread = (threadId: string) => {
    void runPatch({ clearThreadId: threadId });
  };

  const threadOverrides = useMemo(() => {
    if (!settings) return [];
    return Object.entries(settings.threads).map(([threadId, entry]) => {
      const thread = threads.find((item) => item.id === threadId);
      return {
        threadId,
        title: thread?.title?.trim() || threadId.slice(0, 8),
        summary: formatEntrySummary(entry, agents, modelsByAgent),
      };
    });
  }, [agents, modelsByAgent, settings, threads]);

  const hasSavedGlobal = Boolean(savedGlobal || settings?.autoDispatch);

  return (
    <SettingsSection
      title={t('dispatchSettings.title')}
      hint={t('dispatchSettings.hint')}
      className="dispatch-settings"
      busy={saving}
    >
      {!settings && !error ? (
        <div className="dispatch-settings-loading" role="status">{t('common.loading')}</div>
      ) : settings && selectableAgents.length === 0 ? (
        <p className="panel-hint">{t('dispatchSettings.noAgents')}</p>
      ) : settings ? (
        <div className="dispatch-settings-block" data-testid="dispatch-settings-section">
          <div className="dispatch-settings-target">
            <div className="dispatch-settings-head">
              <span className="dispatch-settings-label">{t('dispatchSettings.target')}</span>
              <p className="dispatch-settings-hint">{t('dispatchSettings.targetHint')}</p>
            </div>
            <div className="dispatch-settings-pickers" data-testid="dispatch-settings-pickers">
              <Popover
                label={t('dispatchSettings.target')}
                align="start"
                placement="below"
                triggerClassName="dispatch-settings-agent-btn"
                triggerLabel={activeAgentInfo?.label ?? activeAgent}
                disabled={saving}
                trigger={
                  <>
                    {activeAgentInfo?.icon ? (
                      <AgentMark path={activeAgentInfo.icon} size={15} />
                    ) : (
                      <IconAgent size={15} />
                    )}
                    <span>{savedGlobal ? (activeAgentInfo?.label ?? activeAgent) : `${activeAgentInfo?.label ?? activeAgent} · ${t('dispatchSettings.unset')}`}</span>
                    <IconChevron size={12} open />
                  </>
                }
              >
                {(close) => (
                  <>
                    <div className="pop-title">{t('pickers.whichAgent')}</div>
                    {selectableAgents.map((agent) => {
                      const checked = Boolean(savedGlobal && agent.id === activeAgent);
                      return (
                        <button
                          key={agent.id}
                          type="button"
                          role="menuitemradio"
                          aria-checked={checked}
                          className="pop-item compact"
                          data-agent-id={agent.id}
                          onClick={() => {
                            handleAgentChange(agent.id);
                            close();
                          }}
                        >
                          <span className="pop-item-icon">
                            {agent.icon ? <AgentMark path={agent.icon} size={15} /> : <IconAgent size={15} />}
                          </span>
                          <span className="pop-item-text">
                            <span className="pop-item-label">{agent.label}</span>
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

              <div className="dispatch-settings-model-slot" data-testid="dispatch-settings-model">
                <ModelPicker
                  catalog={activeAgentInfo?.capabilities?.modelCatalog}
                  models={activeModels}
                  model={activeModel}
                  efforts={activeEffortFallback}
                  effort={activeEffort}
                  quietFor={activeAgentInfo?.label ?? activeAgent}
                  onOpen={() => loadModels(activeAgent)}
                  onModel={handleModelChange}
                  onEffort={handleEffortChange}
                />
              </div>
            </div>
          </div>

          {supportedPerms.length > 0 && (
            <div className="personal-setting-line general-setting-line">
              <span>{t('dispatchSettings.permission')}</span>
              <Popover
                label={t('dispatchSettings.permission')}
                triggerLabel={t('dispatchSettings.permission')}
                placement="below"
                align="end"
                triggerClassName="context-btn general-select dispatch-settings-perm-btn"
                disabled={saving}
                trigger={
                  <>
                    {renderPermissionIcon(activePerm, 14)}
                    <span>{permissionLabel(activePerm)}</span>
                    <IconChevron size={12} open />
                  </>
                }
              >
                {(close) => (
                  <>
                    <button
                      type="button"
                      className="pop-item compact"
                      role="menuitemradio"
                      aria-checked={activePerm === null}
                      onClick={() => {
                        close();
                        handlePermissionChange(null);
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
                        className="pop-item compact"
                        role="menuitemradio"
                        aria-checked={activePerm === perm}
                        onClick={() => {
                          close();
                          handlePermissionChange(perm);
                        }}
                      >
                        <span className="pop-item-icon">{renderPermissionIcon(perm, 15)}</span>
                        <span className="pop-item-label">{permissionLabel(perm)}</span>
                        <span className="pop-item-check">{activePerm === perm && <IconCheck size={14} />}</span>
                      </button>
                    ))}
                  </>
                )}
              </Popover>
            </div>
          )}

          <div className="personal-setting-line">
            <span>
              {t('dispatchSettings.defaultDelegate')}
              <small>{t('dispatchSettings.defaultDelegateHint')}</small>
            </span>
            <button
              type="button"
              className="personal-switch"
              role="switch"
              aria-label={t('dispatchSettings.defaultDelegate')}
              aria-checked={settings.defaultDelegate}
              data-testid="dispatch-settings-default-delegate"
              disabled={saving}
              onClick={() => handleDefaultDelegateToggle(!settings.defaultDelegate)}
            >
              <span />
            </button>
          </div>

          <div className="personal-setting-line">
            <span>
              {t('dispatchSettings.autoDispatch')}
              <small>{t('dispatchSettings.autoDispatchHint')}</small>
            </span>
            <button
              type="button"
              className="personal-switch"
              role="switch"
              aria-label={t('dispatchSettings.autoDispatch')}
              aria-checked={settings.autoDispatch}
              data-testid="dispatch-settings-auto-dispatch"
              disabled={saving}
              onClick={() => handleAutoDispatchToggle(!settings.autoDispatch)}
            >
              <span />
            </button>
          </div>

          <div className="personal-setting-line">
            <span>
              {t('dispatchSettings.autoApprove')}
              <small>{t('dispatchSettings.autoApproveHint')}</small>
            </span>
            <button
              type="button"
              className="personal-switch"
              role="switch"
              aria-label={t('dispatchSettings.autoApprove')}
              aria-checked={settings.autoApprove}
              data-testid="dispatch-settings-auto-approve"
              disabled={saving}
              onClick={() => handleAutoApproveToggle(!settings.autoApprove)}
            >
              <span />
            </button>
          </div>

          {hasSavedGlobal && (
            <div className="dispatch-settings-reset-row">
              <button
                type="button"
                className="ghost dispatch-settings-reset-btn"
                data-testid="dispatch-settings-reset"
                disabled={saving}
                onClick={handleResetGlobal}
              >
                {t('dispatchSettings.resetGlobal')}
              </button>
            </div>
          )}

          {threadOverrides.length > 0 && (
            <div className="dispatch-settings-threads" data-testid="dispatch-settings-threads">
              <div className="dispatch-settings-head">
                <h3 className="dispatch-settings-subhead">{t('dispatchSettings.threadOverrides')}</h3>
                <p className="dispatch-settings-hint">{t('dispatchSettings.threadOverridesHint')}</p>
              </div>
              <ul className="dispatch-settings-thread-list">
                {threadOverrides.map((item) => (
                  <li key={item.threadId} className="dispatch-settings-thread-row">
                    <div className="dispatch-settings-thread-info">
                      <span className="dispatch-settings-thread-title">{item.title}</span>
                      <span className="dispatch-settings-thread-meta">{item.summary}</span>
                    </div>
                    <button
                      type="button"
                      className="ghost dispatch-settings-clear-btn"
                      disabled={saving}
                      onClick={() => handleClearThread(item.threadId)}
                    >
                      {t('dispatchSettings.clear')}
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      ) : null}

      <AutoReviewSettings api={api} />

      {saving && <p className="sr-only" role="status">{t('general.saving')}</p>}
      {error && (
        <p className="panel-error" role="alert">
          {error}{' '}
          {!settings && (
            <button type="button" className="ghost" onClick={() => setRetry((n) => n + 1)}>
              {t('common.retry')}
            </button>
          )}
        </p>
      )}
    </SettingsSection>
  );
}
