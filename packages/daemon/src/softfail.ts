import { createHash } from 'node:crypto';

/**
 * Deterministic progress observation. No model call, no timer and no storage: the tracker only
 * keeps a bounded amount of per-session state in memory and reports signals to the caller.
 */

export const SOFTFAIL_MAX_SESSIONS = 512;
export const TOOL_LOOP_CONSECUTIVE = 4;
export const TOOL_LOOP_WINDOW_SIZE = 16;
export const TOOL_LOOP_WINDOW_COUNT = 5;
export const ZERO_PROGRESS_TURNS = 4;

export type SoftFailSignal = 'tool_loop' | 'zero_progress';
export type SoftFailActor = 'worker' | 'main' | 'leader';

/** Persisted event name. Kept here so the observation-only feature needs no shared event-schema edit. */
export const SOFTFAIL_SIGNAL_EVENT_TYPE = 'softfail.signal';

export interface SoftFailToolCall {
  name: string;
  input?: unknown;
  id?: string | null;
  /** Failed calls never count as file-change progress, but can still participate in loop detection. */
  failed?: boolean;
  /** The call produced a concrete diff or wrote a file. */
  fileChanges?: boolean;
}

export interface SoftFailTurnObservation {
  sessionId: string;
  machineId?: string | null;
  turnId?: string | null;
  actor?: SoftFailActor;
  isMain?: boolean;
  isLeader?: boolean;
  readOnly?: boolean;
  planMode?: boolean;
  researchReadonlyAuto?: boolean;
  review?: boolean;
  /** The turn ended while an approval/question/plan request was still waiting for a person. */
  waitingUser?: boolean;
  /** False for failed, cancelled or otherwise unfinished turns. */
  completed?: boolean;
  error?: boolean;
  /** Internal housekeeping turns (auto-compaction, control prompts, imports) are not work. */
  internal?: boolean;
  hasFileChanges?: boolean;
  tools?: SoftFailToolCall[];
}

export interface SoftFailSignalEvent {
  signal: SoftFailSignal;
  reason: string;
  streak: number;
  episode: number;
}

export interface SoftFailResult {
  /** The same hub turn was observed before; counters were not advanced twice. */
  duplicate: boolean;
  /** Newly activated signals. An active signal is emitted only once per episode. */
  signals: SoftFailSignalEvent[];
  active: SoftFailSignal[];
  zeroProgress: number;
  consecutiveToolCalls: number;
}

interface SessionState {
  lastTurnId: string | null;
  lastToolHash: string;
  consecutive: number;
  window: string[];
  zeroProgress: number;
  toolLoopActive: boolean;
  zeroProgressActive: boolean;
}

export interface SoftFailTrackerOptions {
  maxSessions?: number;
}

const FILE_CHANGE_TOOL_RE = /(?:^|[._:-])(?:edit|write|patch|apply_patch|multiedit|create_file|write_file|edit_file|delete_file|patch_file|replace_file_content|multi_replace_file_content|write_to_file|str_replace|str_replace_editor|notebookedit)(?:$|[._:-])|^(?:edit|write|patch)$/i;

function emptyState(): SessionState {
  return {
    lastTurnId: null,
    lastToolHash: '',
    consecutive: 0,
    window: [],
    zeroProgress: 0,
    toolLoopActive: false,
    zeroProgressActive: false,
  };
}

function stableValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stableValue);
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return Object.keys(record).sort().reduce<Record<string, unknown>>((out, key) => {
      const next = record[key];
      if (next !== undefined && typeof next !== 'function') out[key] = stableValue(next);
      return out;
    }, {});
  }
  if (typeof value === 'bigint') return value.toString();
  return value;
}

/** SHA-256 of the normalized tool name and recursively key-sorted JSON arguments. */
export function canonicalToolHash(name: string, input?: unknown): string {
  const tool = name.trim().toLowerCase().replace(/\s+/g, ' ');
  let serialized: string;
  try {
    serialized = JSON.stringify(stableValue(input ?? null));
  } catch {
    serialized = String(input ?? '');
  }
  if (serialized.length > 64 * 1024) serialized = serialized.slice(0, 64 * 1024);
  return createHash('sha256').update(tool).update('\0').update(serialized).digest('hex');
}

/** True when a tool name denotes a file mutation, even if this adapter omitted diff metadata. */
export function isFileChangeTool(name: string): boolean {
  const normalized = name.trim().replace(/^mcp__[^_]+__/, '');
  return FILE_CHANGE_TOOL_RE.test(normalized);
}

function toolProgress(tool: SoftFailToolCall): boolean {
  return tool.failed !== true && (tool.fileChanges === true || isFileChangeTool(tool.name));
}

export class SoftFailTracker {
  private readonly maxSessions: number;
  private readonly sessions = new Map<string, SessionState>();
  private episode = 0;

  constructor(options: SoftFailTrackerOptions = {}) {
    this.maxSessions = Number.isInteger(options.maxSessions) && (options.maxSessions ?? 0) > 0
      ? options.maxSessions!
      : SOFTFAIL_MAX_SESSIONS;
  }

  get size(): number {
    return this.sessions.size;
  }

  has(sessionId: string, machineId?: string | null): boolean {
    return this.sessions.has(this.key(sessionId, machineId));
  }

  reset(sessionId: string, machineId?: string | null): void {
    this.sessions.delete(this.key(sessionId, machineId));
  }

  clear(): void {
    this.sessions.clear();
  }

  observe(observation: SoftFailTurnObservation): SoftFailResult {
    const sessionId = observation.sessionId?.trim();
    if (!sessionId) return { duplicate: false, signals: [], active: [], zeroProgress: 0, consecutiveToolCalls: 0 };
    const state = this.entry(this.key(sessionId, observation.machineId));
    const turnId = observation.turnId ?? null;
    if (turnId && state.lastTurnId === turnId) {
      return this.result(state, true, []);
    }
    state.lastTurnId = turnId;

    const tools = observation.tools ?? [];
    const explicitDiff = observation.hasFileChanges === true;
    let toolLoop = false;
    let toolReason = '';
    let toolStreak = 0;

    if (explicitDiff) this.resetToolLoop(state);

    for (const tool of tools) {
      if (!tool || typeof tool.name !== 'string') continue;
      const hash = canonicalToolHash(tool.name, tool.input);
      // A new successful file-changing call breaks a read/test polling streak. Repeated identical
      // edits retain their hash and can still trip the loop signal.
      if (toolProgress(tool) && hash !== state.lastToolHash && !state.window.includes(hash)) {
        this.resetToolLoop(state);
      }
      if (hash === state.lastToolHash) state.consecutive++;
      else {
        state.lastToolHash = hash;
        state.consecutive = 1;
      }
      state.window.push(hash);
      if (state.window.length > TOOL_LOOP_WINDOW_SIZE) {
        state.window.splice(0, state.window.length - TOOL_LOOP_WINDOW_SIZE);
      }

      if (state.consecutive >= TOOL_LOOP_CONSECUTIVE && state.consecutive > toolStreak) {
        toolLoop = true;
        toolStreak = state.consecutive;
        toolReason = `tool_loop:${state.consecutive}_consecutive`;
      } else {
        const count = state.window.filter(item => item === hash).length;
        if (count >= TOOL_LOOP_WINDOW_COUNT && count > toolStreak) {
          toolLoop = true;
          toolStreak = count;
          toolReason = `tool_loop:${count}_in_${TOOL_LOOP_WINDOW_SIZE}`;
        }
      }
    }

    const hasProgress = explicitDiff || tools.some(toolProgress);
    const actor = observation.actor ?? (observation.isMain ? 'main' : observation.isLeader ? 'leader' : 'worker');
    const exempt = actor !== 'worker'
      || observation.isMain === true
      || observation.isLeader === true
      || observation.readOnly === true
      || observation.planMode === true
      || observation.researchReadonlyAuto === true
      || observation.review === true
      || observation.internal === true;
    const finished = observation.completed !== false && observation.error !== true;

    if (hasProgress) {
      state.zeroProgress = 0;
      state.zeroProgressActive = false;
    } else if (exempt) {
      // Main/supervision and read-only checker turns are not expected to mutate files.
      state.zeroProgress = 0;
      state.zeroProgressActive = false;
    } else if (observation.waitingUser !== true && finished) {
      state.zeroProgress++;
    }

    const fresh: SoftFailSignalEvent[] = [];
    if (toolLoop && !state.toolLoopActive) {
      state.toolLoopActive = true;
      fresh.push(this.event('tool_loop', toolReason || 'tool_loop', Math.max(toolStreak, state.consecutive)));
    } else if (!toolLoop && finished && !observation.error) {
      state.toolLoopActive = false;
    }

    if (state.zeroProgress >= ZERO_PROGRESS_TURNS && !state.zeroProgressActive && !toolLoop) {
      state.zeroProgressActive = true;
      fresh.push(this.event(
        'zero_progress',
        `zero_progress:${state.zeroProgress}_turns`,
        state.zeroProgress,
      ));
    }

    return this.result(state, false, fresh);
  }

  private event(signal: SoftFailSignal, reason: string, streak: number): SoftFailSignalEvent {
    this.episode++;
    return { signal, reason, streak, episode: this.episode };
  }

  private result(state: SessionState, duplicate: boolean, signals: SoftFailSignalEvent[]): SoftFailResult {
    return {
      duplicate,
      signals,
      active: [
        ...(state.toolLoopActive ? ['tool_loop' as const] : []),
        ...(state.zeroProgressActive ? ['zero_progress' as const] : []),
      ],
      zeroProgress: state.zeroProgress,
      consecutiveToolCalls: state.consecutive,
    };
  }

  private key(sessionId: string, machineId?: string | null): string {
    return `${(machineId ?? '').trim()}\0${sessionId}`;
  }

  private entry(key: string): SessionState {
    const existing = this.sessions.get(key);
    if (existing) {
      // Refresh insertion order for LRU eviction.
      this.sessions.delete(key);
      this.sessions.set(key, existing);
      return existing;
    }
    if (this.sessions.size >= this.maxSessions) {
      const oldest = this.sessions.keys().next().value;
      if (oldest !== undefined) this.sessions.delete(oldest);
    }
    const state = emptyState();
    this.sessions.set(key, state);
    return state;
  }

  private resetToolLoop(state: SessionState): void {
    state.lastToolHash = '';
    state.consecutive = 0;
    state.window = [];
    state.toolLoopActive = false;
  }
}
