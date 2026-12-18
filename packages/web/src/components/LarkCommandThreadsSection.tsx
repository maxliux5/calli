import { useState } from 'react';
import type { CommandThreadMode, CommandThreadRule } from '../api';
import { nextEditingCommandAfterDelete, upsertCommandRule } from '../lark-command-rules';
import { t } from '../i18n';
import { IconEdit, IconPlus, IconTrash } from './icons';

const MODES: CommandThreadMode[] = ['global', 'per_chat_ttl', 'per_message'];
const RESERVED = ['/new', '/main', '/help', '/stop', '/status'];
const COMMAND_PATTERN = /^\/[A-Za-z0-9][A-Za-z0-9_-]{0,30}$/;
const FLAG_PATTERN = /^--[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/;
const MAX_RULES = 20;

interface Draft {
  command: string;
  mode: CommandThreadMode;
  group: string;
  ttlHours: string;
  resetFlag: string;
  ackText: string;
}

function newDraft(): Draft {
  return { command: '', mode: 'per_chat_ttl', group: '', ttlHours: '72', resetFlag: '--new', ackText: '' };
}

function draftOf(rule: CommandThreadRule): Draft {
  return {
    command: rule.command, mode: rule.mode, group: rule.group ?? '',
    ttlHours: String(rule.ttlHours ?? 72), resetFlag: rule.resetFlag || '--new', ackText: rule.ackText ?? '',
  };
}

function validate(draft: Draft, rules: CommandThreadRule[], originalCommand: string): string | null {
  const command = draft.command.trim().toLowerCase();
  if (!COMMAND_PATTERN.test(command)) return t('lark.commands.invalidCommand');
  if (RESERVED.includes(command)) return t('lark.commands.reserved');
  if (rules.some(rule => rule.command !== originalCommand && rule.command === command)) return t('lark.commands.duplicate');
  if (draft.group.trim().length > 64 || /[\r\n]/.test(draft.group)) return t('lark.commands.invalidGroup');
  const ttl = Number(draft.ttlHours);
  if (!Number.isInteger(ttl) || ttl < 1 || ttl > 8760) return t('lark.commands.invalidTtl');
  if (!FLAG_PATTERN.test(draft.resetFlag.trim())) return t('lark.commands.invalidFlag');
  const ack = draft.ackText.trim();
  if (ack.length > 80 || /[\r\n]/.test(ack) || ack.startsWith('/')) return t('lark.commands.invalidAck');
  return null;
}

/** Compact list plus an inline editor; all edits stay in the page draft until Save. */
export function LarkCommandThreadsSection({ value, onChange }: {
  value: CommandThreadRule[];
  onChange: (next: CommandThreadRule[]) => void;
}) {
  // '' means a new rule; otherwise this is the original stable command name, not a row index.
  const [editingCommand, setEditingCommand] = useState<string | null>(null);
  const [draft, setDraft] = useState<Draft>(newDraft);
  const [error, setError] = useState('');

  const openNew = () => {
    if (value.length >= MAX_RULES) return;
    setDraft(newDraft());
    setEditingCommand('');
    setError('');
  };
  const openEdit = (rule: CommandThreadRule) => {
    setDraft(draftOf(rule));
    setEditingCommand(rule.command);
    setError('');
  };
  const saveRule = () => {
    if (editingCommand === null) return;
    const problem = validate(draft, value, editingCommand);
    if (problem) { setError(problem); return; }
    const rule: CommandThreadRule = {
      command: draft.command.trim().toLowerCase(),
      mode: draft.mode,
      ttlHours: Number(draft.ttlHours),
      resetFlag: draft.resetFlag.trim(),
      ackText: draft.ackText.trim(),
      ...(draft.group.trim() ? { group: draft.group.trim() } : {}),
    };
    const next = upsertCommandRule(value, editingCommand, rule);
    onChange(next);
    setEditingCommand(null);
    setError('');
  };

  return <div className="lark-commands" data-testid="command-threads">
    <div className="lark-commands-head">
      <span>{t('lark.commands.title')}<small>{t('lark.commands.hint')}</small></span>
      <button type="button" className="ghost lark-command-add" data-testid="command-add"
        title={value.length >= MAX_RULES ? t('lark.commands.max') : undefined}
        disabled={value.length >= MAX_RULES} onClick={openNew}>
        <IconPlus size={14} />{t('lark.commands.add')}
      </button>
    </div>

    {value.length === 0 && <p className="lark-commands-empty">{t('lark.commands.empty')}</p>}
    {value.length > 0 && <div className="lark-command-list">
      {value.map(rule => <div className="lark-command-row" key={rule.command} data-testid="command-row">
        <code>{rule.command}</code>
        <span>{t(`lark.commands.mode.${rule.mode}`)}</span>
        {rule.group && <span className="lark-command-meta">{rule.group}</span>}
        {rule.mode === 'per_chat_ttl' && <span className="lark-command-meta">{t('lark.commands.ttlSummary', rule.ttlHours)}</span>}
        <span className="lark-command-spacer" />
        <button type="button" className="lark-icon-btn" aria-label={t('lark.commands.edit', rule.command)} onClick={() => openEdit(rule)}>
          <IconEdit size={14} />
        </button>
        <button type="button" className="lark-icon-btn" aria-label={t('lark.commands.remove', rule.command)}
          onClick={() => {
            onChange(value.filter(existing => existing.command !== rule.command));
            setEditingCommand(current => nextEditingCommandAfterDelete(current, rule.command));
          }}>
          <IconTrash size={14} />
        </button>
      </div>)}
    </div>}

    {editingCommand !== null && <div className="lark-command-form" data-testid="command-form">
      <label className="lark-command-field lark-command-name">
        <span>{t('lark.commands.command')}</span>
        <input value={draft.command} autoFocus spellCheck={false} placeholder="/swarm"
          aria-label={t('lark.commands.command')} data-testid="command-name"
          onChange={event => { setDraft({ ...draft, command: event.target.value }); setError(''); }} />
      </label>
      <div className="lark-command-field lark-command-mode">
        <span>{t('lark.commands.mode')}</span>
        <div className="lark-mode-segment" role="group" aria-label={t('lark.commands.mode')}>
          {MODES.map(mode => <button key={mode} type="button" aria-pressed={draft.mode === mode}
            className={draft.mode === mode ? 'selected' : ''}
            onClick={() => setDraft({ ...draft, mode })}>{t(`lark.commands.mode.${mode}`)}</button>)}
        </div>
      </div>
      <label className="lark-command-field">
        <span>{t('lark.commands.group')}</span>
        <input value={draft.group} maxLength={64} placeholder={t('lark.commands.groupPlaceholder')}
          aria-label={t('lark.commands.group')}
          onChange={event => { setDraft({ ...draft, group: event.target.value }); setError(''); }} />
      </label>
      {draft.mode === 'per_chat_ttl' && <label className="lark-command-field">
        <span>{t('lark.commands.ttlHours')}</span>
        <input type="number" min={1} max={8760} step={1} value={draft.ttlHours}
          aria-label={t('lark.commands.ttlHours')}
          onChange={event => { setDraft({ ...draft, ttlHours: event.target.value }); setError(''); }} />
      </label>}
      <label className="lark-command-field">
        <span>{t('lark.commands.resetFlag')}</span>
        <input value={draft.resetFlag} spellCheck={false} aria-label={t('lark.commands.resetFlag')}
          onChange={event => { setDraft({ ...draft, resetFlag: event.target.value }); setError(''); }} />
      </label>
      <label className="lark-command-field lark-command-ack">
        <span>{t('lark.commands.ackText')}</span>
        <input value={draft.ackText} maxLength={80} placeholder={t('lark.commands.ackPlaceholder')}
          aria-label={t('lark.commands.ackText')}
          onChange={event => { setDraft({ ...draft, ackText: event.target.value }); setError(''); }} />
      </label>
      {error && <p className="lark-command-error" role="alert">{error}</p>}
      <div className="lark-command-actions">
        <button type="button" className="ghost" onClick={() => { setEditingCommand(null); setError(''); }}>{t('common.cancel')}</button>
        <button type="button" className="primary" data-testid="command-rule-save" onClick={saveRule}>{t('lark.commands.saveRule')}</button>
      </div>
    </div>}
  </div>;
}
