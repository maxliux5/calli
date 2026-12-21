export type ApprovalUpgradeMode = 'auto_edit' | 'full_access';

/** Returns the higher permission levels a thread can upgrade to while allowing an approval once. */
export function approvalUpgradeModes(
  currentPermissionMode: string | undefined,
  supportedPermissionModes: readonly string[] | undefined,
): ApprovalUpgradeMode[] {
  if (!supportedPermissionModes?.length) return [];
  const out: ApprovalUpgradeMode[] = [];
  if (currentPermissionMode === 'ask' && supportedPermissionModes.includes('auto_edit')) out.push('auto_edit');
  if (currentPermissionMode && currentPermissionMode !== 'full_access' && supportedPermissionModes.includes('full_access')) out.push('full_access');
  return out;
}

/** Keep executable text out of the heading without losing any of the requested operation. */
export function approvalContent(title: string, command: string | null, commandTitle: string, defaultTitle: string): { title: string; detail: string | null } {
  const heading = title.trim();
  const isCommand = command !== null && heading === command.trim();
  const oversized = heading.length > 160 || /[\r\n]/.test(heading);
  return {
    title: isCommand || oversized || !heading ? command !== null ? commandTitle : defaultTitle : title,
    detail: oversized && !isCommand ? [title, command].filter(value => value !== null).join('\n\n') : command,
  };
}
