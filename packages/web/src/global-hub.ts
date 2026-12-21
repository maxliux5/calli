import { useEffect, useState } from 'react';
import type {
  AgentInfo,
  Api,
  FeishuStatus,
  HostInfo,
  PushConnectionStatus,
  PushStatus,
  Thread,
  TodoThread,
} from './api';

import { looksLikeExtensionRoute } from './extensions/routes';

export const TODOS_HASH = '#/todos';
export const DESK_HASH = '#/desk';
export const SKILLS_HASH = '#/skills';
export const TEAMS_HASH = '#/teams';
export const AGENTS_HASH = '#/agents';
export const MCP_HASH = '#/mcp';
export const SCHEDULES_HASH = '#/schedules';
export const ACTIVITY_HASH = '#/activity';
export const OBSERVABILITY_HASH = '#/observability';
export const MACHINES_HASH = '#/machines';
export const EXTENSIONS_HASH = '#/extensions';
export const CORE_ROUTES = [
  '#/settings', AGENTS_HASH, TEAMS_HASH, TODOS_HASH, DESK_HASH, SKILLS_HASH,
  MCP_HASH, SCHEDULES_HASH, ACTIVITY_HASH, OBSERVABILITY_HASH, MACHINES_HASH, EXTENSIONS_HASH,
];
export const larkSettingsAlias = (path: string) => (path === 'push' || path === 'feishu' ? 'lark' : path);

export type MainView = 'settings' | 'agents' | 'teams' | 'thread' | 'todos' | 'desk' | 'schedules' | 'activity' | 'observability' | 'machines' | 'skills' | 'mcp' | 'extensions' | 'ext';

export function quotaAccount(path: string): string | undefined {
  if (!path.startsWith('quota/')) return undefined;
  try { return decodeURIComponent(path.slice('quota/'.length)); } catch { return path.slice('quota/'.length); }
}

/** The page an address opens; null for a thread view. */
export function viewForHash(hash: string, connected: boolean): MainView | null {
  if (hash.startsWith('#/schedules/')) return 'schedules';
  if (hash.startsWith('#/machines/')) return 'machines';
  if (hash === '#/settings' || hash.startsWith('#/settings/')) return 'settings';
  if (isThreadHash(hash)) return null;
  if (hash === DESK_HASH || hash.startsWith(`${DESK_HASH}/`)) return 'desk';
  switch (hash) {
    case TODOS_HASH: return 'todos';
    case SCHEDULES_HASH: return 'schedules';
    case ACTIVITY_HASH: return 'activity';
    case OBSERVABILITY_HASH: return connected ? 'observability' : null;
    case MACHINES_HASH: return 'machines';
    case AGENTS_HASH: return connected ? 'agents' : null;
    case TEAMS_HASH: return connected ? 'teams' : null;
    case SKILLS_HASH: return connected ? 'skills' : null;
    case MCP_HASH: return connected ? 'mcp' : null;
    case EXTENSIONS_HASH: return 'extensions';
  }
  return looksLikeExtensionRoute(hash, CORE_ROUTES) ? 'ext' : null;
}

/**
 * Normalizes a thread/target host identifier so null, empty string and `'local'`
 * all represent the hub itself.
 */
export function normalizeTargetHostId(targetHostId?: string | null): string | null {
  if (!targetHostId || targetHostId === 'local') return null;
  return targetHostId;
}

/**
 * Determines whether opening a thread should switch machines first.
 * Returns null when no switch is needed (target omitted or already on target host).
 */
export function resolveCrossHostJump(
  currentHostId: string | null,
  targetHostId?: string | null,
): { switchTo: string | null } | null {
  if (targetHostId === undefined) return null;
  const target = normalizeTargetHostId(targetHostId);
  const current = normalizeTargetHostId(currentHostId);
  if (target === current) return null;
  return { switchTo: target };
}

/**
 * Builds a shareable hash targeting a thread on either the hub or a remote host.
 */
export function threadHostHash(id: string, targetHostId?: string | null): string {
  const target = normalizeTargetHostId(targetHostId);
  if (target) {
    return `#/host/${encodeURIComponent(target)}/thread/${encodeURIComponent(id)}`;
  }
  return `#/thread/${encodeURIComponent(id)}`;
}

/**
 * Matches either the legacy `#/thread/<id>` link or `#/host/<hostId>/thread/<id>`.
 */
export function isThreadHash(hash: string): boolean {
  return hash.startsWith('#/thread/') || /^#\/host\/[^/]+\/thread\/[^/?#]+/.test(hash);
}

/**
 * Parses `#/host/<hostId>/thread/<id>` or `#/thread/<id>?machine=<hostId>` hashes.
 */
export function parseHostThreadHash(hash: string): { id: string; machine: string | null } | null {
  if (hash.startsWith('#/host/')) {
    const match = hash.match(/^#\/host\/([^/]+)\/thread\/([^?#]+)/);
    if (!match) return null;
    try {
      return {
        machine: normalizeTargetHostId(decodeURIComponent(match[1])),
        id: decodeURIComponent(match[2]),
      };
    } catch {
      return null;
    }
  }
  if (!hash.startsWith('#/thread/')) return null;
  try {
    const [id, query] = hash.slice('#/thread/'.length).split('?');
    return {
      id: decodeURIComponent(id),
      machine: normalizeTargetHostId(new URLSearchParams(query).get('machine')),
    };
  } catch {
    return null;
  }
}

/**
 * Returns a short display label for a linked remote thread, or null for hub/local threads
 * so the list stays uncluttered.
 */
export function todoThreadHostLabel(
  thread: Pick<TodoThread, 'hostId' | 'hostLabel'>,
  hosts: ReadonlyArray<Pick<HostInfo, 'id' | 'label'>> = [],
): string | null {
  const target = normalizeTargetHostId(thread.hostId);
  if (!target) return null;
  const custom = thread.hostLabel?.trim();
  if (custom) return custom;
  const matched = hosts.find((h) => h.id === target)?.label?.trim();
  return matched || target;
}

/**
 * Checks whether any Feishu/Push status response indicates this node is silenced
 * because a hub manages Feishu push and events centrally.
 */
export function isManagedByHub(
  connection?: Pick<PushConnectionStatus, 'managedByHub'> | null,
  legacy?: Pick<FeishuStatus, 'managedByHub'> | null,
  status?: Pick<PushStatus, 'managedByHub'> | null,
): boolean {
  return Boolean(connection?.managedByHub || legacy?.managedByHub || status?.managedByHub);
}

/**
 * Keeps the hub's agents and thread list available while the user is browsing a remote host,
 * so hub-bound views (Feishu settings, Assistant, Plans) never fall back to remote empty data.
 */
export function useGlobalHubData(
  hubApi: Api,
  hostId: string | null,
  demo: boolean,
  refreshKey: number,
  localAgents: AgentInfo[],
  localThreads: Thread[],
  localThreadsKnown: boolean,
): { agents: AgentInfo[]; threads: Thread[]; threadsKnown: boolean } {
  const [remoteHubAgents, setRemoteHubAgents] = useState<AgentInfo[]>([]);
  const [remoteHubThreads, setRemoteHubThreads] = useState<Thread[]>([]);
  const [remoteHubThreadsKnown, setRemoteHubThreadsKnown] = useState(false);

  useEffect(() => {
    if (hostId === null || demo) return;
    let alive = true;
    void hubApi.agents()
      .then((list) => { if (alive) setRemoteHubAgents(list); })
      .catch(() => undefined);
    void hubApi.threads()
      .then((list) => {
        if (!alive) return;
        setRemoteHubThreads(list);
        setRemoteHubThreadsKnown(true);
      })
      .catch(() => { if (alive) setRemoteHubThreadsKnown(true); });
    return () => { alive = false; };
  }, [hubApi, hostId, demo, refreshKey]);

  if (hostId === null || demo) {
    return {
      agents: localAgents,
      threads: localThreads,
      threadsKnown: localThreadsKnown,
    };
  }
  return {
    agents: remoteHubAgents,
    threads: remoteHubThreads,
    threadsKnown: remoteHubThreadsKnown,
  };
}
