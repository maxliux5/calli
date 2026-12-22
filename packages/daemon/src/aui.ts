/**
 * Declarative lightweight AUI (Agent UI) schema validation and response normalization.
 * Zero arbitrary JS/HTML execution: strictly allowlisted component blocks rendered by the host UI.
 */
import { randomUUID } from 'node:crypto';
import { basename, isAbsolute } from 'node:path';
import { HttpError } from './errors.js';
import type { GoalSignalSourceConfig, GoalSignalSourceKind } from './goal-loop.js';

export type AuiSurface = 'inline' | 'modal';
export type AuiIntent = 'reply' | 'goal_loop_create';

export interface AuiOption {
  value: string;
  label: string;
  description?: string;
}

export type AuiBlock =
  | { type: 'callout'; tone?: 'info' | 'warn'; text: string }
  | { type: 'text'; name: string; label: string; placeholder?: string; value?: string; required?: boolean }
  | { type: 'textarea'; name: string; label: string; placeholder?: string; value?: string; rows?: number; required?: boolean }
  | { type: 'select'; name: string; label: string; options: AuiOption[]; value?: string; required?: boolean }
  | { type: 'multiselect'; name: string; label: string; options: AuiOption[]; values?: string[] }
  | { type: 'toggle'; name: string; label: string; description?: string; checked?: boolean }
  | { type: 'list'; name: string; label: string; items?: string[]; placeholder?: string; addLabel?: string };

export interface AuiCardSpec {
  id: string;
  title: string;
  subtitle?: string;
  surface: AuiSurface;
  intent: AuiIntent;
  submitLabel?: string;
  cancelLabel?: string;
  blocks: AuiBlock[];
}

export interface AuiResolution {
  cardId: string;
  action: 'submit' | 'cancel';
  values?: Record<string, unknown>;
  summary?: string;
  goalLoopStatus?: string;
}

export interface GoalLoopDraftFromAui {
  objective: string;
  doneWhen: string;
  todos: string[];
  autoAdvance: boolean;
  startNow: boolean;
  sources: Array<{ kind: GoalSignalSourceKind; label: string; config: GoalSignalSourceConfig }>;
}

const VALID_SURFACES = new Set<AuiSurface>(['inline', 'modal']);
const VALID_INTENTS = new Set<AuiIntent>(['reply', 'goal_loop_create']);
const VALID_CALLOUT_TONES = new Set<'info' | 'warn'>(['info', 'warn']);
const VALID_BLOCK_TYPES = new Set<AuiBlock['type']>(['callout', 'text', 'textarea', 'select', 'multiselect', 'toggle', 'list']);
const VALID_SOURCE_KINDS = new Set<GoalSignalSourceKind>(['trace_rsi', 'git_repo', 'feishu_chat', 'webhook', 'manual']);
const FIELD_NAME_RE = /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/;

const MAX_TITLE = 120;
const MAX_SUBTITLE = 240;
const MAX_ACTION_LABEL = 40;
const MAX_BLOCKS = 24;
const MAX_OPTIONS = 20;
const MAX_LABEL = 120;
const MAX_PLACEHOLDER = 200;
const MAX_DESCRIPTION = 300;
const MAX_CALLOUT = 1000;
const MAX_TEXT_VALUE = 2000;
const MAX_TEXTAREA_VALUE = 8000;
const MAX_OPTION_VALUE = 200;
const MAX_OPTION_LABEL = 120;
const MAX_LIST_ITEMS = 50;
const MAX_LIST_ITEM_LEN = 300;
const MAX_ADD_LABEL = 40;
const MAX_ROWS = 12;
const MAX_SUMMARY = 140;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function asString(value: unknown, field: string, max: number, required = false): string | undefined {
  if (value === undefined || value === null) {
    if (required) throw new HttpError(400, `${field} is required`);
    return undefined;
  }
  if (typeof value !== 'string') throw new HttpError(400, `${field} must be a string`);
  const trimmed = value.trim();
  if (required && !trimmed) throw new HttpError(400, `${field} cannot be empty`);
  if (trimmed.length > max) throw new HttpError(400, `${field} exceeds ${max} characters`);
  return trimmed;
}

function asRawString(value: unknown, field: string, max: number): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') throw new HttpError(400, `${field} must be a string`);
  if (value.length > max) throw new HttpError(400, `${field} exceeds ${max} characters`);
  return value;
}

function parseFieldName(raw: unknown, seen: Set<string>, index: number): string {
  if (typeof raw !== 'string' || !FIELD_NAME_RE.test(raw)) {
    throw new HttpError(400, `blocks[${index}].name must match ${FIELD_NAME_RE.source}`);
  }
  if (seen.has(raw)) {
    throw new HttpError(400, `duplicate block name: ${raw}`);
  }
  seen.add(raw);
  return raw;
}

function parseOptions(raw: unknown, index: number): AuiOption[] {
  if (!Array.isArray(raw)) throw new HttpError(400, `blocks[${index}].options must be an array`);
  if (raw.length === 0) throw new HttpError(400, `blocks[${index}].options cannot be empty`);
  if (raw.length > MAX_OPTIONS) throw new HttpError(400, `blocks[${index}].options exceeds ${MAX_OPTIONS} items`);
  const seenValues = new Set<string>();
  return raw.map((opt, j) => {
    if (!isPlainObject(opt)) throw new HttpError(400, `blocks[${index}].options[${j}] must be an object`);
    const value = asString(opt.value, `blocks[${index}].options[${j}].value`, MAX_OPTION_VALUE, true)!;
    if (seenValues.has(value)) throw new HttpError(400, `blocks[${index}].options has duplicate value: ${value}`);
    seenValues.add(value);
    const label = asString(opt.label, `blocks[${index}].options[${j}].label`, MAX_OPTION_LABEL, true)!;
    const description = asString(opt.description, `blocks[${index}].options[${j}].description`, MAX_DESCRIPTION, false);
    return { value, label, ...(description ? { description } : {}) };
  });
}

function parseListItems(raw: unknown, field: string): string[] {
  if (!Array.isArray(raw)) throw new HttpError(400, `${field} must be an array of strings`);
  if (raw.length > MAX_LIST_ITEMS) throw new HttpError(400, `${field} exceeds ${MAX_LIST_ITEMS} items`);
  const out: string[] = [];
  for (let i = 0; i < raw.length; i++) {
    const entry = raw[i];
    if (typeof entry !== 'string') throw new HttpError(400, `${field}[${i}] must be a string`);
    const trimmed = entry.trim();
    if (!trimmed) continue;
    if (trimmed.length > MAX_LIST_ITEM_LEN) throw new HttpError(400, `${field}[${i}] exceeds ${MAX_LIST_ITEM_LEN} characters`);
    out.push(trimmed);
  }
  return out;
}

/** Validates an untrusted AUI card spec against the strict allowlist and assigns a server UUID. */
export function validateAuiCardSpec(raw: unknown): AuiCardSpec {
  if (!isPlainObject(raw)) throw new HttpError(400, 'AUI card spec must be an object');
  const title = asString(raw.title, 'title', MAX_TITLE, true)!;
  const subtitle = asString(raw.subtitle, 'subtitle', MAX_SUBTITLE, false);
  const surfaceRaw = raw.surface ?? 'inline';
  if (typeof surfaceRaw !== 'string' || !VALID_SURFACES.has(surfaceRaw as AuiSurface)) {
    throw new HttpError(400, `unsupported surface: ${String(surfaceRaw)}`);
  }
  const intentRaw = raw.intent ?? 'reply';
  if (typeof intentRaw !== 'string' || !VALID_INTENTS.has(intentRaw as AuiIntent)) {
    throw new HttpError(400, `unsupported intent: ${String(intentRaw)}`);
  }
  const submitLabel = asString(raw.submitLabel, 'submitLabel', MAX_ACTION_LABEL, false);
  const cancelLabel = asString(raw.cancelLabel, 'cancelLabel', MAX_ACTION_LABEL, false);
  if (!Array.isArray(raw.blocks)) throw new HttpError(400, 'blocks must be an array');
  if (raw.blocks.length === 0 || raw.blocks.length > MAX_BLOCKS) {
    throw new HttpError(400, `blocks length must be between 1 and ${MAX_BLOCKS}`);
  }

  const seenNames = new Set<string>();
  const blocks: AuiBlock[] = raw.blocks.map((entry, idx) => {
    if (!isPlainObject(entry)) throw new HttpError(400, `blocks[${idx}] must be an object`);
    const type = entry.type;
    if (typeof type !== 'string' || !VALID_BLOCK_TYPES.has(type as AuiBlock['type'])) {
      throw new HttpError(400, `unsupported block type: ${String(type)}`);
    }
    switch (type as AuiBlock['type']) {
      case 'callout': {
        const toneRaw = entry.tone ?? 'info';
        if (typeof toneRaw !== 'string' || !VALID_CALLOUT_TONES.has(toneRaw as 'info' | 'warn')) {
          throw new HttpError(400, `blocks[${idx}].tone must be info or warn`);
        }
        const text = asString(entry.text, `blocks[${idx}].text`, MAX_CALLOUT, true)!;
        return { type: 'callout', tone: toneRaw as 'info' | 'warn', text };
      }
      case 'text': {
        const name = parseFieldName(entry.name, seenNames, idx);
        const label = asString(entry.label, `blocks[${idx}].label`, MAX_LABEL, true)!;
        const placeholder = asString(entry.placeholder, `blocks[${idx}].placeholder`, MAX_PLACEHOLDER, false);
        const value = asRawString(entry.value, `blocks[${idx}].value`, MAX_TEXT_VALUE);
        if (entry.required !== undefined && typeof entry.required !== 'boolean') {
          throw new HttpError(400, `blocks[${idx}].required must be a boolean`);
        }
        return {
          type: 'text',
          name,
          label,
          ...(placeholder ? { placeholder } : {}),
          ...(value !== undefined ? { value } : {}),
          ...(entry.required ? { required: true } : {}),
        };
      }
      case 'textarea': {
        const name = parseFieldName(entry.name, seenNames, idx);
        const label = asString(entry.label, `blocks[${idx}].label`, MAX_LABEL, true)!;
        const placeholder = asString(entry.placeholder, `blocks[${idx}].placeholder`, MAX_PLACEHOLDER, false);
        const value = asRawString(entry.value, `blocks[${idx}].value`, MAX_TEXTAREA_VALUE);
        if (entry.required !== undefined && typeof entry.required !== 'boolean') {
          throw new HttpError(400, `blocks[${idx}].required must be a boolean`);
        }
        let rows: number | undefined;
        if (entry.rows !== undefined) {
          if (typeof entry.rows !== 'number' || !Number.isFinite(entry.rows) || entry.rows < 1 || entry.rows > MAX_ROWS) {
            throw new HttpError(400, `blocks[${idx}].rows must be between 1 and ${MAX_ROWS}`);
          }
          rows = Math.round(entry.rows);
        }
        return {
          type: 'textarea',
          name,
          label,
          ...(placeholder ? { placeholder } : {}),
          ...(value !== undefined ? { value } : {}),
          ...(rows !== undefined ? { rows } : {}),
          ...(entry.required ? { required: true } : {}),
        };
      }
      case 'select': {
        const name = parseFieldName(entry.name, seenNames, idx);
        const label = asString(entry.label, `blocks[${idx}].label`, MAX_LABEL, true)!;
        const options = parseOptions(entry.options, idx);
        const allowed = new Set(options.map((o) => o.value));
        const value = asString(entry.value, `blocks[${idx}].value`, MAX_OPTION_VALUE, false);
        if (value !== undefined && !allowed.has(value)) {
          throw new HttpError(400, `blocks[${idx}].value is not in options`);
        }
        if (entry.required !== undefined && typeof entry.required !== 'boolean') {
          throw new HttpError(400, `blocks[${idx}].required must be a boolean`);
        }
        return {
          type: 'select',
          name,
          label,
          options,
          ...(value !== undefined ? { value } : {}),
          ...(entry.required ? { required: true } : {}),
        };
      }
      case 'multiselect': {
        const name = parseFieldName(entry.name, seenNames, idx);
        const label = asString(entry.label, `blocks[${idx}].label`, MAX_LABEL, true)!;
        const options = parseOptions(entry.options, idx);
        const allowed = new Set(options.map((o) => o.value));
        let values: string[] | undefined;
        if (entry.values !== undefined) {
          if (!Array.isArray(entry.values)) throw new HttpError(400, `blocks[${idx}].values must be an array`);
          if (entry.values.length > MAX_OPTIONS) throw new HttpError(400, `blocks[${idx}].values exceeds ${MAX_OPTIONS}`);
          const dedup: string[] = [];
          for (const v of entry.values) {
            if (typeof v !== 'string' || !allowed.has(v)) {
              throw new HttpError(400, `blocks[${idx}].values contains unknown option: ${String(v)}`);
            }
            if (!dedup.includes(v)) dedup.push(v);
          }
          values = dedup;
        }
        return {
          type: 'multiselect',
          name,
          label,
          options,
          ...(values !== undefined ? { values } : {}),
        };
      }
      case 'toggle': {
        const name = parseFieldName(entry.name, seenNames, idx);
        const label = asString(entry.label, `blocks[${idx}].label`, MAX_LABEL, true)!;
        const description = asString(entry.description, `blocks[${idx}].description`, MAX_DESCRIPTION, false);
        if (entry.checked !== undefined && typeof entry.checked !== 'boolean') {
          throw new HttpError(400, `blocks[${idx}].checked must be a boolean`);
        }
        return {
          type: 'toggle',
          name,
          label,
          ...(description ? { description } : {}),
          ...(entry.checked !== undefined ? { checked: entry.checked } : {}),
        };
      }
      case 'list': {
        const name = parseFieldName(entry.name, seenNames, idx);
        const label = asString(entry.label, `blocks[${idx}].label`, MAX_LABEL, true)!;
        const items = entry.items === undefined ? undefined : parseListItems(entry.items, `blocks[${idx}].items`);
        const placeholder = asString(entry.placeholder, `blocks[${idx}].placeholder`, MAX_PLACEHOLDER, false);
        const addLabel = asString(entry.addLabel, `blocks[${idx}].addLabel`, MAX_ADD_LABEL, false);
        return {
          type: 'list',
          name,
          label,
          ...(items !== undefined ? { items } : {}),
          ...(placeholder ? { placeholder } : {}),
          ...(addLabel ? { addLabel } : {}),
        };
      }
    }
  });

  return {
    id: randomUUID(),
    title,
    ...(subtitle ? { subtitle } : {}),
    surface: surfaceRaw as AuiSurface,
    intent: intentRaw as AuiIntent,
    ...(submitLabel ? { submitLabel } : {}),
    ...(cancelLabel ? { cancelLabel } : {}),
    blocks,
  };
}

/** Validates submitted form values against the card's declared blocks and drops undeclared keys. */
export function validateAuiResponse(card: AuiCardSpec, rawValues: unknown): Record<string, unknown> {
  if (rawValues !== undefined && rawValues !== null && !isPlainObject(rawValues)) {
    throw new HttpError(400, 'values must be an object');
  }
  const input = (rawValues ?? {}) as Record<string, unknown>;
  const out: Record<string, unknown> = {};

  for (const block of card.blocks) {
    if (block.type === 'callout') continue;
    const val = input[block.name];
    switch (block.type) {
      case 'text': {
        if (val === undefined || val === null) {
          if (block.required) throw new HttpError(400, `${block.label} is required`);
          out[block.name] = '';
          break;
        }
        if (typeof val !== 'string') throw new HttpError(400, `${block.label} must be a string`);
        const trimmed = val.trim();
        if (trimmed.length > MAX_TEXT_VALUE) throw new HttpError(400, `${block.label} exceeds ${MAX_TEXT_VALUE} characters`);
        if (block.required && !trimmed) throw new HttpError(400, `${block.label} is required`);
        out[block.name] = trimmed;
        break;
      }
      case 'textarea': {
        if (val === undefined || val === null) {
          if (block.required) throw new HttpError(400, `${block.label} is required`);
          out[block.name] = '';
          break;
        }
        if (typeof val !== 'string') throw new HttpError(400, `${block.label} must be a string`);
        const trimmed = val.trim();
        if (trimmed.length > MAX_TEXTAREA_VALUE) throw new HttpError(400, `${block.label} exceeds ${MAX_TEXTAREA_VALUE} characters`);
        if (block.required && !trimmed) throw new HttpError(400, `${block.label} is required`);
        out[block.name] = trimmed;
        break;
      }
      case 'select': {
        const allowed = new Set(block.options.map((o) => o.value));
        if (val === undefined || val === null || val === '') {
          if (block.required) throw new HttpError(400, `${block.label} is required`);
          out[block.name] = '';
          break;
        }
        if (typeof val !== 'string' || !allowed.has(val)) {
          throw new HttpError(400, `${block.label} has an invalid option`);
        }
        out[block.name] = val;
        break;
      }
      case 'multiselect': {
        const allowed = new Set(block.options.map((o) => o.value));
        if (val === undefined || val === null) {
          out[block.name] = [];
          break;
        }
        if (!Array.isArray(val)) throw new HttpError(400, `${block.label} must be an array`);
        const dedup: string[] = [];
        for (const entry of val) {
          if (typeof entry !== 'string' || !allowed.has(entry)) {
            throw new HttpError(400, `${block.label} contains an invalid option`);
          }
          if (!dedup.includes(entry)) dedup.push(entry);
        }
        out[block.name] = dedup;
        break;
      }
      case 'toggle': {
        if (val === undefined || val === null) {
          out[block.name] = Boolean(block.checked);
          break;
        }
        if (typeof val !== 'boolean') throw new HttpError(400, `${block.label} must be a boolean`);
        out[block.name] = val;
        break;
      }
      case 'list': {
        if (val === undefined || val === null) {
          out[block.name] = [];
          break;
        }
        out[block.name] = parseListItems(val, block.label);
        break;
      }
    }
  }
  return out;
}

function clipSummary(text: string): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  return clean.length <= MAX_SUMMARY ? clean : `${clean.slice(0, MAX_SUMMARY - 1)}…`;
}

function optionLabel(options: AuiOption[], value: string): string {
  return options.find((o) => o.value === value)?.label ?? value;
}

function parseSourceEntry(
  raw: unknown,
  threadCwd?: string,
): { kind: GoalSignalSourceKind; label: string; config: GoalSignalSourceConfig } | null {
  if (isPlainObject(raw)) {
    const kind = typeof raw.kind === 'string' ? raw.kind.trim() : '';
    if (!VALID_SOURCE_KINDS.has(kind as GoalSignalSourceKind)) return null;
    const label = typeof raw.label === 'string' && raw.label.trim() ? raw.label.trim().slice(0, MAX_LABEL) : kind;
    const config = isPlainObject(raw.config) ? (raw.config as GoalSignalSourceConfig) : {};
    if (kind === 'git_repo' && (!config.path || typeof config.path !== 'string' || !isAbsolute(config.path))) {
      return null;
    }
    if (kind === 'feishu_chat' && (!config.chatId || typeof config.chatId !== 'string' || !config.chatId.trim())) {
      return null;
    }
    return { kind: kind as GoalSignalSourceKind, label, config };
  }
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('{')) {
    try {
      return parseSourceEntry(JSON.parse(trimmed), threadCwd);
    } catch {
      return null;
    }
  }
  if (trimmed === 'trace_rsi') {
    return { kind: 'trace_rsi', label: '近 24h Trace 复盘', config: { hours: 24 } };
  }
  if (trimmed === 'git_repo') {
    if (!threadCwd || !isAbsolute(threadCwd)) return null;
    return { kind: 'git_repo', label: basename(threadCwd) || 'Git 仓库', config: { path: threadCwd, sinceDays: 7, maxItems: 10 } };
  }
  const firstColon = trimmed.indexOf(':');
  if (firstColon === -1) return null;
  const kind = trimmed.slice(0, firstColon).trim();
  const rest = trimmed.slice(firstColon + 1).trim();
  if (!rest || !VALID_SOURCE_KINDS.has(kind as GoalSignalSourceKind)) return null;

  if (kind === 'feishu_chat') {
    const secondColon = rest.indexOf(':');
    const chatId = (secondColon === -1 ? rest : rest.slice(0, secondColon)).trim();
    const label = (secondColon === -1 ? '' : rest.slice(secondColon + 1)).trim() || chatId;
    if (!chatId) return null;
    return { kind: 'feishu_chat', label: label.slice(0, MAX_LABEL), config: { chatId } };
  }
  if (kind === 'git_repo') {
    // Support `git_repo:/abs/path:label` without breaking simple colons inside label.
    const secondColon = rest.indexOf(':');
    const path = (secondColon === -1 ? rest : rest.slice(0, secondColon)).trim();
    const label = (secondColon === -1 ? '' : rest.slice(secondColon + 1)).trim() || basename(path) || 'Git 仓库';
    if (!path || !isAbsolute(path)) return null;
    return { kind: 'git_repo', label: label.slice(0, MAX_LABEL), config: { path, sinceDays: 7, maxItems: 10 } };
  }
  if (kind === 'trace_rsi') {
    const secondColon = rest.indexOf(':');
    const firstPart = (secondColon === -1 ? rest : rest.slice(0, secondColon)).trim();
    const secondPart = (secondColon === -1 ? '' : rest.slice(secondColon + 1)).trim();
    const asHours = /^\d+$/.test(firstPart) ? Math.max(1, Math.min(720, Number(firstPart))) : null;
    if (asHours !== null) {
      return {
        kind: 'trace_rsi',
        label: (secondPart || `近 ${asHours}h Trace 复盘`).slice(0, MAX_LABEL),
        config: { hours: asHours },
      };
    }
    return { kind: 'trace_rsi', label: rest.slice(0, MAX_LABEL), config: { hours: 24 } };
  }
  if (kind === 'webhook' || kind === 'manual') {
    return { kind, label: rest.slice(0, MAX_LABEL), config: {} };
  }
  return null;
}

/** Extracts normalized Goal Loop creation parameters from validated AUI response values. */
export function extractGoalLoopDraft(values: Record<string, unknown>, threadCwd?: string): GoalLoopDraftFromAui {
  const rawObjective = values.objective ?? values.goal ?? values.title;
  const objective = typeof rawObjective === 'string' ? rawObjective.trim() : '';
  if (!objective) {
    throw new HttpError(400, 'objective is required for goal_loop_create');
  }
  const rawDone = values.doneWhen ?? values.done_when ?? values.criteria;
  const doneWhen = typeof rawDone === 'string' ? rawDone.trim() : '';

  const rawTodos = values.todos ?? values.items;
  let todos: string[] = [];
  if (Array.isArray(rawTodos)) {
    todos = rawTodos.map((item) => (typeof item === 'string' ? item.trim() : '')).filter(Boolean);
  } else if (typeof rawTodos === 'string') {
    todos = rawTodos
      .split('\n')
      .map((line) => line.replace(/^[-*]\s*(?:\[[ xX]\]\s*)?/, '').trim())
      .filter(Boolean);
  }

  const rawAuto = values.autoAdvance ?? values.auto_advance;
  const autoAdvance = typeof rawAuto === 'boolean' ? rawAuto : true;
  const rawStart = values.startNow ?? values.start_now;
  const startNow = typeof rawStart === 'boolean' ? rawStart : true;

  const rawSources = values.sources;
  const sourcesList = Array.isArray(rawSources) ? rawSources : rawSources ? [rawSources] : [];
  const sources: GoalLoopDraftFromAui['sources'] = [];
  for (const entry of sourcesList) {
    const parsed = parseSourceEntry(entry, threadCwd);
    if (parsed) sources.push(parsed);
  }

  return { objective, doneWhen, todos, autoAdvance, startNow, sources };
}

/** Concise one-line summary for the collapsed resolved card pill in the timeline. */
export function summarizeAuiResolution(card: AuiCardSpec, values: Record<string, unknown>): string {
  if (card.intent === 'goal_loop_create') {
    const objective = String(values.objective ?? values.goal ?? values.title ?? '').trim();
    const todos = Array.isArray(values.todos) ? values.todos : Array.isArray(values.items) ? values.items : [];
    const todoPart = todos.length > 0 ? ` · ${todos.length} 条 Todo` : '';
    return clipSummary(objective ? `${objective}${todoPart}` : `${todos.length} 条 Todo`);
  }
  const parts: string[] = [];
  for (const block of card.blocks) {
    if (block.type === 'callout') continue;
    const val = values[block.name];
    if (val === undefined || val === null || val === '') continue;
    if (block.type === 'text' || block.type === 'textarea') {
      parts.push(`${block.label}: ${String(val)}`);
    } else if (block.type === 'select') {
      parts.push(`${block.label}: ${optionLabel(block.options, String(val))}`);
    } else if (block.type === 'multiselect' && Array.isArray(val) && val.length > 0) {
      parts.push(`${block.label}: ${val.map((v) => optionLabel(block.options, String(v))).join(', ')}`);
    } else if (block.type === 'toggle') {
      parts.push(`${block.label}: ${val ? '开' : '关'}`);
    } else if (block.type === 'list' && Array.isArray(val) && val.length > 0) {
      parts.push(`${block.label}: ${val.length} 项`);
    }
    if (parts.length >= 2) break;
  }
  return clipSummary(parts.join(' · '));
}

/** Formats a submitted `intent: 'reply'` card as readable text to send back to the agent. */
export function formatAuiReplyText(card: AuiCardSpec, values: Record<string, unknown>): string {
  const lines: string[] = [`已提交表单：${card.title}`];
  for (const block of card.blocks) {
    if (block.type === 'callout') continue;
    const val = values[block.name];
    if (block.type === 'toggle') {
      lines.push(`- ${block.label}：${val ? '是' : '否'}`);
    } else if (block.type === 'select' && typeof val === 'string' && val) {
      lines.push(`- ${block.label}：${optionLabel(block.options, val)}`);
    } else if (block.type === 'multiselect' && Array.isArray(val) && val.length > 0) {
      lines.push(`- ${block.label}：${val.map((v) => optionLabel(block.options, String(v))).join('、')}`);
    } else if (block.type === 'list' && Array.isArray(val) && val.length > 0) {
      lines.push(`- ${block.label}：${val.join('；')}`);
    } else if ((block.type === 'text' || block.type === 'textarea') && typeof val === 'string' && val) {
      lines.push(`- ${block.label}：${val}`);
    }
  }
  return lines.join('\n');
}
