import { readdir } from 'node:fs/promises';
import { basename, isAbsolute } from 'node:path';
import type { LarkResearchContext, LarkSelfTriggerRouteRule, LarkSelfTriggerSettings } from './channels/lark-self-trigger.js';

export interface ResearchRoute {
  hostId: string;
  hostLabel: string;
  cwd: string | null;
  agent: string | null;
  reason: string;
  fallbackNote?: string;
}

export interface ResearchRouteHostInfo {
  id: string;
  label: string;
  status?: 'connecting' | 'online' | 'offline';
}

export interface ResearchRouteHosts {
  list(): ResearchRouteHostInfo[];
  call<T = unknown>(id: string, method: string, path: string, body?: unknown): Promise<T>;
}

export interface ResearchRouteDirectory {
  name: string;
  path: string;
}

export interface ResearchRouteMachine {
  hostId: string;
  hostLabel: string;
  directories: ResearchRouteDirectory[];
}

export interface ResearchRouteManager {
  workdirsConfig?(): { workdirs?: string[] };
  askOnce?(agent: string, text: string, opts?: { title?: string; timeoutMs?: number }): Promise<string>;
  listAgents?(): Promise<Array<{ id: string; available?: boolean }>>;
  personal?: { resolvedSettings(): Promise<{ agent?: string | null }> };
}

export type ResearchRouteCache = Map<string, { at: number; directories: ResearchRouteDirectory[] }>;

export interface ResolveResearchRouteOptions {
  context: LarkResearchContext;
  settings: LarkSelfTriggerSettings | (() => LarkSelfTriggerSettings);
  hosts?: ResearchRouteHosts | null;
  manager?: ResearchRouteManager | null;
  /** Local personal agent used only by the lightweight classifier. */
  localAgent?: string | null;
  cache?: ResearchRouteCache;
  now?: () => number;
  discoveryTtlMs?: number;
  discoveryTimeoutMs?: number;
  modelTimeoutMs?: number;
}

const DEFAULT_DISCOVERY_TTL_MS = 60_000;
const DEFAULT_DISCOVERY_TIMEOUT_MS = 5_000;
const DEFAULT_MODEL_TIMEOUT_MS = 15_000;
const MAX_ROOTS = 3;
const MAX_MACHINE_DIRECTORIES = 120;
const GENERIC_NAMES = new Set([
  'code', 'codes', 'src', 'tmp', 'temp', 'work', 'workspace', 'workspaces', 'project', 'projects',
  'repo', 'repos', 'repository', 'git', 'home', 'dev', 'downloads', 'documents', 'desktop', 'main',
  'master', 'test', 'tests', 'demo', 'demos', 'app', 'apps',
]);

const clip = (value: unknown, max: number) => [...String(value ?? '').replace(/\s+/g, ' ').trim()].slice(0, max).join('');
const normalizeName = (value: string) => value.toLocaleLowerCase().replace(/_+/g, '-').replace(/-+/g, '-');
const trailingSlash = (value: string) => value.replace(/\/+$/, '');

export function researchRouteSearchText(context: Pick<LarkResearchContext, 'trigger' | 'parent' | 'before' | 'links'>): string {
  return [
    context.trigger.chatName,
    context.parent?.chatName,
    context.parent?.text,
    ...context.before.flatMap(message => [message.chatName, message.text]),
    context.trigger.text,
    ...context.links,
  ].filter(Boolean).join('\n');
}

/** Rules are ordered: the first rule containing any of its keywords wins. */
export function matchResearchRouteRule(
  rules: readonly LarkSelfTriggerRouteRule[] | undefined,
  text: string,
): { rule: LarkSelfTriggerRouteRule; keyword: string } | null {
  const haystack = text.toLocaleLowerCase();
  for (const rule of rules ?? []) {
    for (const keyword of rule.keywords) {
      const needle = keyword.toLocaleLowerCase();
      if (needle && haystack.includes(needle)) return { rule, keyword };
    }
  }
  return null;
}

/** Unique repository directory names are deterministic routing signals. */
export function matchRepositoryRoute(
  machines: readonly ResearchRouteMachine[],
  text: string,
): { hostId: string; cwd: string; name: string } | null {
  const haystack = normalizeName(text);
  const mentionsHost = (machine: ResearchRouteMachine) => [machine.hostId, machine.hostLabel]
    .some(value => value && haystack.includes(value.toLocaleLowerCase()));
  const matches: Array<{ hostId: string; cwd: string; name: string; length: number }> = [];
  for (const machine of machines) {
    for (const directory of machine.directories) {
      const name = directory.name || basename(directory.path);
      const folded = normalizeName(name);
      if ([...folded].length < 3 || GENERIC_NAMES.has(folded) || !haystack.includes(folded)) continue;
      matches.push({ hostId: machine.hostId, cwd: directory.path, name, length: [...folded].length });
    }
  }
  if (!matches.length) return null;
  const byName = new Map<string, typeof matches>();
  for (const match of matches) {
    const key = normalizeName(match.name);
    const list = byName.get(key) ?? [];
    list.push(match);
    byName.set(key, list);
  }
  const unique: typeof matches = [];
  for (const group of byName.values()) {
    const hosts = new Set(group.map(match => match.hostId));
    if (hosts.size > 1) {
      const mentioned = group.filter(match => {
        const machine = machines.find(item => item.hostId === match.hostId);
        return machine ? mentionsHost(machine) : false;
      });
      if (new Set(mentioned.map(match => match.hostId)).size !== 1) continue;
      unique.push(...mentioned);
      continue;
    }
    unique.push(...group);
  }
  if (!unique.length) return null;
  unique.sort((a, b) => b.length - a.length || a.cwd.localeCompare(b.cwd));
  const best = unique[0];
  const tie = unique.find(match => match.length === best.length && match.hostId !== best.hostId);
  if (tie) return null;
  const sameHost = unique.filter(match => match.hostId === best.hostId && match.length === best.length);
  sameHost.sort((a, b) => a.cwd.length - b.cwd.length || a.cwd.localeCompare(b.cwd));
  return { hostId: best.hostId, cwd: sameHost[0].cwd, name: best.name };
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, fallback: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    return await Promise.race([
      promise,
      new Promise<T>(resolve => { timer = setTimeout(() => resolve(fallback), timeoutMs); }),
    ]);
  } catch {
    return fallback;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export class ResearchRouteResolver {
  private readonly cache: ResearchRouteCache;
  private readonly now: () => number;
  private readonly discoveryTtlMs: number;
  private readonly discoveryTimeoutMs: number;
  private readonly modelTimeoutMs: number;

  constructor(private readonly options: Omit<ResolveResearchRouteOptions, 'context'>) {
    this.cache = options.cache ?? new Map();
    this.now = options.now ?? Date.now;
    this.discoveryTtlMs = options.discoveryTtlMs ?? DEFAULT_DISCOVERY_TTL_MS;
    this.discoveryTimeoutMs = options.discoveryTimeoutMs ?? DEFAULT_DISCOVERY_TIMEOUT_MS;
    this.modelTimeoutMs = options.modelTimeoutMs ?? DEFAULT_MODEL_TIMEOUT_MS;
  }

  async resolve(context: LarkResearchContext): Promise<ResearchRoute> {
    const configured = typeof this.options.settings === 'function' ? this.options.settings() : this.options.settings;
    const settings = configured ?? { enabled: false, phrases: [], pollIntervalSec: 15 };
    const text = researchRouteSearchText(context);
    const rule = matchResearchRouteRule(settings.routes, text);
    if (rule) {
      return this.select(rule.rule.hostId, rule.rule.cwd ?? null, rule.rule.agent ?? null,
        `命中关键词「${rule.keyword}」`, settings);
    }
    const target = settings.targetHost ?? 'auto';
    if (target !== 'auto') {
      return this.select(target, settings.cwd ?? null, null, '固定目标机器', settings);
    }
    const hosts = this.options.hosts;
    const onlineRemote = (hosts?.list() ?? []).filter(host => host.status === 'online');
    if (!onlineRemote.length) return this.local(settings.cwd ?? null, null, '没有在线远端机器，使用本机');

    const machines = await this.discoverMachines(onlineRemote);
    const repository = matchRepositoryRoute(machines, text);
    if (repository) {
      const label = this.label(repository.hostId);
      return {
        hostId: repository.hostId,
        hostLabel: label,
        cwd: repository.cwd,
        agent: null,
        reason: `匹配仓库目录 ${repository.name}`,
      };
    }
    const model = await this.classifyWithModel(context, machines, onlineRemote, settings);
    if (model) return model;
    return this.local(settings.cwd ?? null, null, '自动判断未得到可靠结果，使用本机');
  }

  private local(cwd: string | null, agent: string | null, reason: string): ResearchRoute {
    return { hostId: 'local', hostLabel: '本机', cwd, agent, reason };
  }

  private label(hostId: string): string {
    if (hostId === 'local') return '本机';
    const host = this.options.hosts?.list().find(item => item.id === hostId);
    return host?.label || hostId;
  }

  private select(hostId: string, cwd: string | null, agent: string | null, reason: string, settings: LarkSelfTriggerSettings): ResearchRoute {
    if (hostId === 'local') return this.local(cwd ?? settings.cwd ?? null, agent, reason);
    const host = this.options.hosts?.list().find(item => item.id === hostId);
    if (!host || host.status !== 'online') {
      const label = host?.label || hostId;
      return {
        ...this.local(settings.cwd ?? null, null, '目标机器不可用，回退本机'),
        fallbackNote: `原目标机器「${label}」当前离线/不可达，已自动回退本机调研`,
      };
    }
    return { hostId, hostLabel: host.label || hostId, cwd, agent, reason };
  }

  private async discoverMachines(onlineRemote: ResearchRouteHostInfo[]): Promise<ResearchRouteMachine[]> {
    const ids = ['local', ...onlineRemote.map(host => host.id)];
    const directories = await Promise.all(ids.map(async hostId => ({
      hostId,
      directories: await this.discover(hostId),
    })));
    return directories.map(item => ({
      hostId: item.hostId,
      hostLabel: this.label(item.hostId),
      directories: item.directories,
    }));
  }

  private async discover(hostId: string): Promise<ResearchRouteDirectory[]> {
    const cached = this.cache.get(hostId);
    const now = this.now();
    if (cached && now - cached.at >= 0 && now - cached.at < this.discoveryTtlMs) return cached.directories;
    const work = hostId === 'local' ? this.discoverLocal() : this.discoverRemote(hostId);
    const directories = await withTimeout(work, this.discoveryTimeoutMs, []);
    this.cache.set(hostId, { at: now, directories });
    return directories;
  }

  private validRoots(value: unknown): string[] {
    if (!Array.isArray(value)) return [];
    return [...new Set(value.filter((root): root is string => typeof root === 'string' && isAbsolute(root) && root.length <= 500))].slice(0, MAX_ROOTS);
  }

  private async discoverLocal(): Promise<ResearchRouteDirectory[]> {
    const roots = this.validRoots(this.options.manager?.workdirsConfig?.().workdirs);
    const found: ResearchRouteDirectory[] = [];
    for (const root of roots) {
      found.push({ name: basename(root), path: root });
      try {
        const entries = await readdir(root, { withFileTypes: true });
        for (const entry of entries) {
          if (found.length >= MAX_MACHINE_DIRECTORIES) break;
          if (entry.name.startsWith('.') || entry.name === 'node_modules' || !entry.isDirectory()) continue;
          found.push({ name: entry.name, path: `${trailingSlash(root)}/${entry.name}` });
        }
      } catch { /* An unreadable root contributes only its own name. */ }
    }
    return found.slice(0, MAX_MACHINE_DIRECTORIES);
  }

  private async discoverRemote(hostId: string): Promise<ResearchRouteDirectory[]> {
    const hosts = this.options.hosts;
    if (!hosts) return [];
    const config = await hosts.call<{ workdirs?: unknown }>(hostId, 'GET', '/api/config');
    const roots = this.validRoots(config?.workdirs);
    const lists = await Promise.all(roots.map(root => hosts.call<{ directories?: Array<{ name?: unknown; path?: unknown }> }>(
      hostId, 'GET', `/api/project-directories?path=${encodeURIComponent(root)}`,
    ).catch(() => null)));
    const found: ResearchRouteDirectory[] = [];
    for (const [index, root] of roots.entries()) {
      found.push({ name: basename(root), path: root });
      const listed = lists[index];
      for (const directory of listed?.directories ?? []) {
        if (typeof directory?.name !== 'string' || typeof directory?.path !== 'string' || !isAbsolute(directory.path)) continue;
        found.push({ name: directory.name, path: directory.path });
        if (found.length >= MAX_MACHINE_DIRECTORIES) break;
      }
      if (found.length >= MAX_MACHINE_DIRECTORIES) break;
    }
    return found.slice(0, MAX_MACHINE_DIRECTORIES);
  }

  private async classifyWithModel(
    context: LarkResearchContext,
    machines: readonly ResearchRouteMachine[],
    onlineRemote: readonly ResearchRouteHostInfo[],
    settings: LarkSelfTriggerSettings,
  ): Promise<ResearchRoute | null> {
    const manager = this.options.manager;
    if (!manager?.askOnce) return null;
    let agent = this.options.localAgent;
    if (!agent) {
      try { agent = (await manager.personal?.resolvedSettings())?.agent ?? null; }
      catch { agent = null; }
    }
    if (!agent) {
      try {
        const agents = await manager.listAgents?.();
        agent = agents?.find(item => item.available !== false)?.id ?? null;
      } catch { agent = null; }
    }
    if (!agent) return null;
    const summary = clip([
      context.trigger.chatName,
      context.parent?.text,
      ...context.before.slice(-5).map(message => message.text),
      context.trigger.text,
      ...context.links,
    ].filter(Boolean).join('\n'), 6000);
    const payload = {
      machines: machines.map(machine => ({
        hostId: machine.hostId,
        label: machine.hostLabel,
        directories: machine.directories.map(directory => directory.path).slice(0, 80),
      })),
      message: summary,
    };
    const prompt = [
      'Route a read-only Lark research task to exactly one Calli machine.',
      'Use the repository names, machine labels and message content. Do not invent a directory.',
      'Return one line of JSON only: {"hostId":"local|id","cwd":null|"/absolute/discovered/path","reason":"short reason"}.',
      `Online remote machines: ${onlineRemote.map(host => host.id).join(', ')}`,
      JSON.stringify(payload),
    ].join('\n');
    const raw = await withTimeout(
      manager.askOnce(agent, prompt, { title: '[调研] 选择目标机器', timeoutMs: this.modelTimeoutMs }),
      this.modelTimeoutMs,
      '',
    );
    if (!raw) return null;
    let parsed: { hostId?: unknown; cwd?: unknown; reason?: unknown };
    try {
      parsed = JSON.parse(raw.trim().replace(/^```(?:json)?\s*|\s*```$/g, '')) as typeof parsed;
    } catch { return null; }
    if (!parsed || typeof parsed.hostId !== 'string') return null;
    const machine = machines.find(item => item.hostId === parsed.hostId);
    if (!machine) return null;
    let cwd: string | null = null;
    if (parsed.cwd !== null && parsed.cwd !== undefined && parsed.cwd !== '') {
      if (typeof parsed.cwd !== 'string' || !isAbsolute(parsed.cwd)) return null;
      const wanted = trailingSlash(parsed.cwd);
      if (!machine.directories.some(directory => trailingSlash(directory.path) === wanted)) return null;
      cwd = parsed.cwd;
    }
    const reason = typeof parsed.reason === 'string' && parsed.reason.trim() ? clip(parsed.reason, 80) : '模型自动选择';
    if (parsed.hostId === 'local') return this.local(cwd ?? settings.cwd ?? null, null, reason);
    return { hostId: parsed.hostId, hostLabel: machine.hostLabel, cwd, agent: null, reason };
  }
}

export async function resolveResearchRoute(options: ResolveResearchRouteOptions): Promise<ResearchRoute> {
  const { context, ...resolverOptions } = options;
  return new ResearchRouteResolver(resolverOptions).resolve(context);
}
