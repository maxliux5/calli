import { useState, type ReactNode } from 'react';
import { t } from '../i18n';
import type { AgentNoticeEntry } from '../supervision';
import { IconBell, IconChevron } from './icons';

/** Single ordinary notices longer than this (or containing newlines) collapse to one line. */
export const NOTICE_COLLAPSE_LENGTH = 60;

function noticePreview(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

export function isLongNoticeText(text: string): boolean {
  const trimmed = text.trim();
  return trimmed.includes('\n') || trimmed.length > NOTICE_COLLAPSE_LENGTH;
}

/**
 * Renders 2+ consecutive non-confirmation `agent.notice` entries as a single collapsible pill
 * (matching the visual language of `SupervisionAnswerGroup` / `SupervisionBranchCards`).
 */
export function AgentNoticeGroup({
  entries,
  defaultOpen = false,
}: {
  entries: AgentNoticeEntry[];
  defaultOpen?: boolean;
}) {
  const [open, setOpen] = useState(defaultOpen);
  const firstPreview = noticePreview(entries[0]?.text ?? '');

  return (
    <div className={`agent-notice-card agent-notice-group${open ? ' open' : ''}`}>
      <button
        type="button"
        className="agent-notice-toggle"
        aria-expanded={open}
        aria-label={open ? t('personal.noticeGroupCollapse', entries.length) : t('personal.noticeGroupExpand', entries.length)}
        onClick={() => setOpen((value) => !value)}
      >
        <span className="agent-notice-icon" aria-hidden="true">
          <IconBell size={14} />
        </span>
        <span className="agent-notice-label">{t('personal.noticeGroup', entries.length)}</span>
        {!open && firstPreview && (
          <>
            <span className="agent-notice-sep" aria-hidden="true">·</span>
            <span className="agent-notice-preview">{firstPreview}</span>
          </>
        )}
        <span className="agent-notice-chevron" aria-hidden="true">
          <IconChevron size={12} open={open} />
        </span>
      </button>

      {open && (
        <div className="agent-notice-list">
          {entries.map((entry, idx) => (
            <div key={entry.key} className="agent-notice-row">
              <span className="agent-notice-index">{idx + 1}.</span>
              <span className="agent-notice-body">{entry.text}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

/**
 * Renders one `agent.notice` item:
 * - confirmation notices stay fully visible with their action link;
 * - short ordinary notices stay a quiet single line without extra chrome;
 * - long/multiline ordinary notices collapse to one line until opened.
 */
export function AgentNoticeItem({
  item,
  title = item.text,
  action,
  defaultOpen = false,
}: {
  item: AgentNoticeEntry;
  title?: string;
  action?: ReactNode;
  defaultOpen?: boolean;
}) {
  const [open, setOpen] = useState(defaultOpen);

  if (item.confirmation) {
    return (
      <div className="agent-notice agent-notice-inline">
        <IconBell size={14} />
        <span>
          {title ? t('personal.confirmTitle', title) : t('personal.confirm')}
          {action ? <> · {action}</> : null}
        </span>
      </div>
    );
  }

  if (!isLongNoticeText(item.text)) {
    return (
      <div className="agent-notice agent-notice-inline">
        <IconBell size={14} />
        <span>{t('personal.notice')} {item.text}</span>
      </div>
    );
  }

  const preview = noticePreview(item.text);

  return (
    <div className={`agent-notice agent-notice-card agent-notice-single${open ? ' open' : ''}`}>
      <button
        type="button"
        className="agent-notice-toggle"
        aria-expanded={open}
        aria-label={open ? t('personal.noticeSingleCollapse') : t('personal.noticeSingleExpand')}
        onClick={() => setOpen((value) => !value)}
      >
        <span className="agent-notice-icon" aria-hidden="true">
          <IconBell size={14} />
        </span>
        <span className="agent-notice-label">{t('personal.notice')}</span>
        {!open && preview && (
          <>
            <span className="agent-notice-sep" aria-hidden="true">·</span>
            <span className="agent-notice-preview">{preview}</span>
          </>
        )}
        <span className="agent-notice-chevron" aria-hidden="true">
          <IconChevron size={12} open={open} />
        </span>
      </button>

      {open && (
        <div className="agent-notice-detail">{item.text}</div>
      )}
    </div>
  );
}
