import { t } from '../i18n';

/**
 * Quiet top notice in Feishu settings:
 * - On a silenced node directly opened in a browser (`managedByHub: true`), explains that the hub owns Feishu.
 * - On the hub while browsing a remote host (`remoteHostLabel`), clarifies that these settings govern all hosts.
 */
export function LarkHubNotice({ managedByHub, remoteHostLabel }: { managedByHub?: boolean; remoteHostLabel?: string | null }) {
  if (managedByHub) {
    return (
      <p className="lark-hub-note managed" role="status" data-testid="lark-managed-by-hub">
        {t('lark.unified.managedByHub')}
      </p>
    );
  }
  if (remoteHostLabel) {
    return (
      <p className="lark-hub-note" role="note" data-testid="lark-hub-banner">
        {t('lark.unified.hubManagedBanner')}
      </p>
    );
  }
  return null;
}
