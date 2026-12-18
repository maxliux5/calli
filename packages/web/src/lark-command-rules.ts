import type { CommandThreadRule } from './api';

/**
 * Updates by the original command name, never by list index. Deleting another row while an
 * editor is open therefore cannot make the save overwrite a different command.
 * An empty original command means a new rule.
 */
export function upsertCommandRule(
  rules: CommandThreadRule[],
  originalCommand: string,
  nextRule: CommandThreadRule,
): CommandThreadRule[] {
  if (!originalCommand) return [...rules, nextRule];
  return rules.map(rule => rule.command === originalCommand ? nextRule : rule);
}

/** The editor follows its own rule; deleting another row leaves it open. */
export function nextEditingCommandAfterDelete(current: string | null, deletedCommand: string): string | null {
  return current === deletedCommand ? null : current;
}
