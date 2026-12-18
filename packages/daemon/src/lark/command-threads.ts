import { HttpError } from '../errors.js';

export type CommandThreadMode = 'global' | 'per_chat_ttl' | 'per_message';

export interface CommandThreadRule {
  /** Lower-cased slash command, including the leading slash. */
  command: string;
  mode: CommandThreadMode;
  /** Optional shared scope: different commands with the same group use one thread. */
  group?: string;
  /** Session lifetime for per_chat_ttl, in hours. */
  ttlHours: number;
  /** Standalone token that forces a fresh thread. */
  resetFlag: string;
  /** Optional one-line acknowledgement sent before the turn starts. */
  ackText: string;
}

export interface ParsedCommandInvocation {
  rule: CommandThreadRule;
  /** Message text after the command and reset flag. */
  text: string;
  reset: boolean;
}

export const MAX_COMMAND_THREADS = 20;
export const DEFAULT_COMMAND_TTL_HOURS = 72;
export const MAX_COMMAND_TTL_HOURS = 8760;
export const RESERVED_COMMANDS = ['/new', '/main', '/help', '/stop', '/status'] as const;

const COMMAND_PATTERN = /^\/[A-Za-z0-9][A-Za-z0-9_-]{0,30}$/;
const RESET_FLAG_PATTERN = /^--[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/;
const MODE_VALUES: readonly CommandThreadMode[] = ['global', 'per_chat_ttl', 'per_message'];

function invalid(message: string): never {
  throw new HttpError(400, message);
}

function optionalSingleLine(value: unknown, field: string, maxLength: number): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') invalid(`${field} must be a string`);
  const text = value.trim();
  if (text.length > maxLength || /[\r\n]/.test(text)) invalid(`${field} must be one line of at most ${maxLength} characters`);
  return text;
}

/** Validates and canonicalizes the complete command list before it is persisted. */
export function normalizeCommandThreads(input: unknown): CommandThreadRule[] {
  if (!Array.isArray(input)) invalid('commandThreads must be an array');
  if (input.length > MAX_COMMAND_THREADS) invalid(`commandThreads supports at most ${MAX_COMMAND_THREADS} rules`);
  const seen = new Set<string>();
  return input.map((raw, index) => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) invalid(`commandThreads[${index}] must be an object`);
    const row = raw as Record<string, unknown>;
    if (typeof row.command !== 'string') invalid(`commandThreads[${index}].command must be a string`);
    const command = row.command.trim().toLowerCase();
    if (!COMMAND_PATTERN.test(command)) invalid(`invalid command at index ${index}`);
    if ((RESERVED_COMMANDS as readonly string[]).includes(command)) invalid(`${command} is a reserved command`);
    if (seen.has(command)) invalid(`duplicate command ${command}`);
    seen.add(command);

    const mode = row.mode === undefined ? 'per_chat_ttl' : row.mode;
    if (typeof mode !== 'string' || !MODE_VALUES.includes(mode as CommandThreadMode)) {
      invalid(`commandThreads[${index}].mode must be global, per_chat_ttl, or per_message`);
    }

    const group = optionalSingleLine(row.group, `commandThreads[${index}].group`, 64) || undefined;
    if (group && /[\u0000-\u001f\u007f]/.test(group)) invalid(`commandThreads[${index}].group is invalid`);

    const rawTtl = row.ttlHours === undefined || row.ttlHours === '' ? DEFAULT_COMMAND_TTL_HOURS : Number(row.ttlHours);
    if (!Number.isInteger(rawTtl) || rawTtl < 1 || rawTtl > MAX_COMMAND_TTL_HOURS) {
      invalid(`commandThreads[${index}].ttlHours must be an integer 1..${MAX_COMMAND_TTL_HOURS}`);
    }

    const resetFlag = row.resetFlag === undefined || row.resetFlag === null
      ? '--new'
      : typeof row.resetFlag === 'string' ? row.resetFlag.trim() : '';
    if (!RESET_FLAG_PATTERN.test(resetFlag)) invalid(`commandThreads[${index}].resetFlag must be a standalone --flag`);

    const ackText = optionalSingleLine(row.ackText, `commandThreads[${index}].ackText`, 80) ?? '';
    if (ackText.startsWith('/')) invalid(`commandThreads[${index}].ackText must not start with /`);

    return { command, mode: mode as CommandThreadMode, ...(group ? { group } : {}), ttlHours: rawTtl, resetFlag, ackText };
  });
}

/**
 * Matches a command only at the start of the message and only when followed by whitespace,
 * a colon, a newline, or the end. `/swarmish` therefore never triggers `/swarm`.
 */
export function parseCommandInvocation(text: string, rules: readonly CommandThreadRule[]): ParsedCommandInvocation | null {
  const trimmed = text.trim();
  const match = /^(\/[A-Za-z0-9][A-Za-z0-9_-]*)(?=$|[\s:：])/.exec(trimmed);
  if (!match) return null;
  const command = match[1]!.toLowerCase();
  const rule = rules.find(item => item.command === command);
  if (!rule) return null;

  let rest = trimmed.slice(match[0].length).replace(/^[\s:：]+/, '');
  let reset = false;
  const flag = rule.resetFlag;
  if (rest === flag || (rest.startsWith(flag) && /\s/.test(rest[flag.length] ?? ''))) {
    reset = true;
    rest = rest.slice(flag.length).replace(/^\s+/, '');
  }
  return { rule, text: rest.trim(), reset };
}

/** Stable scope for durable sessions. Per-message sessions never call this with a chat scope. */
export function commandRouteKey(rule: CommandThreadRule, chatId: string): string {
  const scope = rule.group || rule.command;
  return rule.mode === 'global' ? `cmd:${scope}` : `cmd_chat:${chatId}:${scope}`;
}
