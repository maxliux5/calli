import type { LarkMentionDraftSettings, MentionDraftPermissionMode } from './api';

export const MENTION_PERMISSION_MODES: readonly MentionDraftPermissionMode[] = [
  'readonly_auto',
  'ask',
  'auto_edit',
  'full_access',
];

/** Older daemons omit the field; the same safe default applies when the stored value is unknown. */
export function mentionPermissionMode(value: unknown): MentionDraftPermissionMode {
  return typeof value === 'string' && MENTION_PERMISSION_MODES.includes(value as MentionDraftPermissionMode)
    ? value as MentionDraftPermissionMode
    : 'readonly_auto';
}

/** No request when the displayed value is already the chosen one. */
export function mentionPermissionChange(
  current: Pick<LarkMentionDraftSettings, 'permissionMode'>,
  next: MentionDraftPermissionMode,
): Partial<LarkMentionDraftSettings> | undefined {
  return mentionPermissionMode(current.permissionMode) === next ? undefined : { permissionMode: next };
}
