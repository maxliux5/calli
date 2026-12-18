import { useId, useLayoutEffect, useRef, useState } from 'react';
import type { AttachedContextItem, MessageOrigin } from '../api';
import { t } from '../i18n';
import { pauseBottomPinning, revealBelowHeader, resumeBottomPinning } from '../scroll-anchor';
import { IconChevron, IconClock, IconQuote, IconSideChat, IconTerminal, IconTray, IconWaveform } from './icons';

export type OriginUserItem = {
  origin?: MessageOrigin;
  voice?: boolean;
  fromTerminal?: boolean;
  scheduled?: boolean;
  channel?: { kind: string };
};

/** Older stored turns only carry the individual flags; new turns carry `origin`. */
export function originForUserItem(item: OriginUserItem): MessageOrigin | undefined {
  if (item.origin) return item.origin;
  if (item.fromTerminal) return { kind: 'terminal' };
  if (item.scheduled) return { kind: 'schedule' };
  if (item.voice) return { kind: 'voice' };
  if (item.channel?.kind === 'lark') return { kind: 'lark' };
  if (item.channel) return { kind: 'channel' };
  return undefined;
}

export function originName(origin: MessageOrigin | undefined): string {
  switch (origin?.kind) {
    case 'lark': return t('origin.lark');
    case 'schedule': return t('origin.schedule');
    case 'voice': return t('origin.voice');
    case 'terminal': return t('origin.terminal');
    case 'channel': return t('origin.channel');
    default: return t('origin.external');
  }
}

function OriginIcon({ kind, size }: { kind: MessageOrigin['kind']; size: number }) {
  if (kind === 'schedule') return <IconClock size={size} />;
  if (kind === 'voice') return <IconWaveform size={size} />;
  if (kind === 'terminal') return <IconTerminal size={size} />;
  if (kind === 'channel') return <IconTray size={size} />;
  return <IconSideChat size={size} />;
}

export function OriginMark({ origin }: { origin: MessageOrigin }) {
  return (
    <span className={`message-origin${origin.kind === 'schedule' || origin.kind === 'terminal' ? ' term-chip' : ''}`} data-origin={origin.kind}>
      <OriginIcon kind={origin.kind} size={12} />
      <span>{t('origin.from', originName(origin))}</span>
    </span>
  );
}

export function UserOrigin({ item }: { item: OriginUserItem }) {
  const origin = originForUserItem(item);
  return origin ? <span className="user-message-origin"><OriginMark origin={origin} /></span> : null;
}

export function contextItemTitle(item: AttachedContextItem): string {
  return item.kind === 'lark_research' ? t('origin.contextLarkResearch') : item.label;
}

export function ContextGroup({ items, origin }: { items: AttachedContextItem[]; origin?: MessageOrigin }) {
  const [open, setOpen] = useState(false);
  const id = useId();
  const toggleRef = useRef<HTMLButtonElement>(null);
  const revealPending = useRef(false);
  const name = originName(origin);
  const summary = items.length === 1
    ? t('origin.contextSingle', name)
    : t('origin.contextMany', items.length);

  useLayoutEffect(() => {
    if (!revealPending.current) return;
    const toggle = toggleRef.current;
    const scroller = toggle?.closest<HTMLElement>('.scroller');
    if (!toggle || !scroller) return;
    const adjust = () => revealBelowHeader(scroller, toggle);
    adjust();
    let frame = requestAnimationFrame(() => {
      adjust();
      frame = requestAnimationFrame(() => {
        adjust();
        resumeBottomPinning(scroller);
        scroller.dispatchEvent(new Event('scroll'));
      });
    });
    return () => cancelAnimationFrame(frame);
  }, [open]);

  return (
    <div className={`message-context-group${open ? ' open' : ''}`} data-testid="message-context-group">
      <button
        type="button"
        className="message-context-toggle"
        ref={toggleRef}
        aria-expanded={open}
        aria-controls={id}
        onClick={event => {
          const scroller = event.currentTarget.closest<HTMLElement>('.scroller');
          if (scroller) pauseBottomPinning(scroller);
          revealPending.current = true;
          setOpen(value => !value);
        }}
      >
        <IconQuote size={13} />
        <span>{summary}</span>
        <IconChevron size={12} open={open} />
      </button>
      {open && (
        <div id={id} className="message-context-details" data-testid="message-context-details">
          {items.map((item, index) => (
            <section key={`${item.label}:${index}`} className="message-context-item">
              <h3>{contextItemTitle(item)}</h3>
              <p>{item.text}</p>
            </section>
          ))}
        </div>
      )}
    </div>
  );
}
