import { useId, useState } from 'react';
import type { AuiBlock, AuiCardSpec, AuiResolution, GoalLoopRecord } from '../api';
import { t } from '../i18n';
import { DialogSurface } from './Dialog';
import { IconAlert, IconCheck, IconChevron, IconClose, IconInfo, IconPlus, IconTrash } from './icons';

export type AuiRespondPayload = { action: 'submit' | 'cancel'; values?: Record<string, unknown> };
export type AuiRespondResult = { ok: true; resolution: AuiResolution; goalLoop?: GoalLoopRecord | null };

export interface AuiCardProps {
  card: AuiCardSpec;
  resolution: AuiResolution | null;
  /** Only the latest unresolved modal card auto-opens so dialogs never stack. */
  autoOpenModal?: boolean;
  onRespond: (cardId: string, payload: AuiRespondPayload) => Promise<AuiRespondResult | void>;
}

/** Builds initial form state from the declared block defaults. */
export function initialAuiValues(card: AuiCardSpec): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const block of card.blocks) {
    if (block.type === 'callout') continue;
    if (block.type === 'text' || block.type === 'textarea') out[block.name] = block.value ?? '';
    else if (block.type === 'select') out[block.name] = block.value ?? '';
    else if (block.type === 'multiselect') out[block.name] = [...(block.values ?? [])];
    else if (block.type === 'toggle') out[block.name] = Boolean(block.checked);
    else if (block.type === 'list') out[block.name] = [...(block.items ?? [])];
  }
  return out;
}

/** Returns a human-readable string for one resolved field value. */
export function formatAuiFieldValue(block: AuiBlock, value: unknown): string {
  if (block.type === 'callout') return '';
  if (block.type === 'toggle') return value ? t('aui.yes') : t('aui.no');
  if (block.type === 'select') {
    const str = typeof value === 'string' ? value : '';
    return block.options.find((o) => o.value === str)?.label ?? str;
  }
  if (block.type === 'multiselect') {
    const arr = Array.isArray(value) ? value.map(String) : [];
    return arr.map((v) => block.options.find((o) => o.value === v)?.label ?? v).join(' · ');
  }
  if (block.type === 'list') {
    const arr = Array.isArray(value) ? value.map(String).filter(Boolean) : [];
    return arr.join('\n');
  }
  return typeof value === 'string' ? value : '';
}

function validateRequired(card: AuiCardSpec, values: Record<string, unknown>): string | null {
  for (const block of card.blocks) {
    if (block.type === 'text' || block.type === 'textarea' || block.type === 'select') {
      if (!block.required) continue;
      const val = values[block.name];
      if (typeof val !== 'string' || !val.trim()) return t('aui.requiredMissing', block.label);
    }
  }
  return null;
}

function AuiListField({
  block,
  items,
  disabled,
  onChange,
}: {
  block: Extract<AuiBlock, { type: 'list' }>;
  items: string[];
  disabled: boolean;
  onChange: (next: string[]) => void;
}) {
  const [draft, setDraft] = useState('');
  const addDraft = () => {
    const text = draft.trim();
    if (!text || disabled) return;
    onChange([...items, text]);
    setDraft('');
  };
  return (
    <div className="aui-list">
      {items.length === 0 ? (
        <p className="aui-list-empty">{t('aui.emptyList')}</p>
      ) : (
        <ul className="aui-list-items">
          {items.map((item, idx) => (
            <li key={`${idx}-${item}`} className="aui-list-item">
              <span className="aui-list-text">{item}</span>
              <button
                type="button"
                className="aui-list-remove"
                disabled={disabled}
                aria-label={t('aui.removeItem')}
                title={t('aui.removeItem')}
                onClick={() => onChange(items.filter((_, j) => j !== idx))}
              >
                <IconTrash size={14} />
              </button>
            </li>
          ))}
        </ul>
      )}
      <div className="aui-list-add">
        <input
          type="text"
          className="aui-input"
          value={draft}
          disabled={disabled}
          placeholder={block.placeholder ?? t('aui.defaultListPlaceholder')}
          aria-label={block.label}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key !== 'Enter') return;
            if (e.nativeEvent.isComposing || e.keyCode === 229) return;
            e.preventDefault();
            addDraft();
          }}
        />
        <button
          type="button"
          className="aui-list-add-btn"
          disabled={disabled || !draft.trim()}
          onClick={addDraft}
        >
          <IconPlus size={14} />
          <span>{block.addLabel ?? t('aui.addItem')}</span>
        </button>
      </div>
    </div>
  );
}

/**
 * Declarative lightweight AUI card renderer supporting strictly allowlisted blocks
 * (callout, text, textarea, select, multiselect, toggle, list) with inline and modal surfaces.
 */
export function AuiCard({ card, resolution, autoOpenModal = true, onRespond }: AuiCardProps) {
  const titleId = useId();
  const [values, setValues] = useState<Record<string, unknown>>(() => initialAuiValues(card));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [modalDismissed, setModalDismissed] = useState(false);
  const [manualModalOpen, setManualModalOpen] = useState(false);

  const isModalOpen = resolution === null && card.surface === 'modal' && (manualModalOpen || (autoOpenModal && !modalDismissed));

  const setField = (name: string, next: unknown) => {
    setValues((prev) => ({ ...prev, [name]: next }));
    if (error) setError(null);
  };

  const handleSubmit = async () => {
    if (busy) return;
    const missing = validateRequired(card, values);
    if (missing) {
      setError(missing);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await onRespond(card.id, { action: 'submit', values });
      setManualModalOpen(false);
    } catch (err) {
      setError(err instanceof Error && err.message ? err.message : t('aui.submitFailed'));
    } finally {
      setBusy(false);
    }
  };

  const handleCancel = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await onRespond(card.id, { action: 'cancel' });
      setManualModalOpen(false);
    } catch (err) {
      setError(err instanceof Error && err.message ? err.message : t('aui.submitFailed'));
    } finally {
      setBusy(false);
    }
  };

  const dismissModalTemporarily = () => {
    if (busy) return;
    setManualModalOpen(false);
    setModalDismissed(true);
  };

  // Resolved state collapses to a compact single-line capsule with optional read-only expansion.
  if (resolution !== null) {
    const submitted = resolution.action === 'submit';
    const fields = card.blocks.filter((b): b is Exclude<AuiBlock, { type: 'callout' }> => b.type !== 'callout');
    return (
      <div className="aui-pill-wrap">
        <button
          type="button"
          className={`aui-pill ${submitted ? 'submitted' : 'cancelled'}`}
          aria-expanded={detailsOpen}
          onClick={() => setDetailsOpen((prev) => !prev)}
        >
          <span className="aui-pill-icon" aria-hidden="true">
            {submitted ? <IconCheck size={14} /> : <IconClose size={14} />}
          </span>
          <span className="aui-pill-badge">
            {submitted ? t('aui.submittedBadge') : t('aui.cancelledBadge')}
          </span>
          <span className="aui-pill-title">
            {card.title}
            {submitted && resolution.summary ? <span className="aui-pill-summary"> · {resolution.summary}</span> : null}
          </span>
          {submitted && fields.length > 0 && (
            <span className="aui-pill-icon" aria-hidden="true">
              <IconChevron size={14} open={detailsOpen} />
            </span>
          )}
        </button>
        {detailsOpen && submitted && fields.length > 0 && (
          <div className="aui-details" aria-label={t('aui.viewDetails')}>
            {fields.map((block) => {
              const formatted = formatAuiFieldValue(block, resolution.values?.[block.name]);
              if (!formatted) return null;
              return (
                <div key={block.name} className="aui-detail-row">
                  <span className="aui-detail-label">{block.label}</span>
                  <span className="aui-detail-value">{formatted}</span>
                </div>
              );
            })}
          </div>
        )}
      </div>
    );
  }

  const renderFormContent = () => (
    <div className="aui-blocks">
      {card.blocks.map((block, idx) => {
        switch (block.type) {
          case 'callout':
            return (
              <div key={`callout-${idx}`} className={`aui-callout${block.tone === 'warn' ? ' warn' : ''}`} role={block.tone === 'warn' ? 'alert' : undefined}>
                <span className="aui-callout-icon" aria-hidden="true">
                  {block.tone === 'warn' ? <IconAlert size={16} /> : <IconInfo size={16} />}
                </span>
                <span>{block.text}</span>
              </div>
            );
          case 'text':
            return (
              <label key={block.name} className="aui-field">
                <span className="aui-field-label">
                  <span>{block.label}</span>
                  {block.required && <span className="aui-required">{t('aui.requiredHint')}</span>}
                </span>
                <input
                  type="text"
                  className="aui-input"
                  value={typeof values[block.name] === 'string' ? (values[block.name] as string) : ''}
                  disabled={busy}
                  placeholder={block.placeholder}
                  onChange={(e) => setField(block.name, e.target.value)}
                />
              </label>
            );
          case 'textarea':
            return (
              <label key={block.name} className="aui-field">
                <span className="aui-field-label">
                  <span>{block.label}</span>
                  {block.required && <span className="aui-required">{t('aui.requiredHint')}</span>}
                </span>
                <textarea
                  className="aui-textarea"
                  rows={block.rows ?? 3}
                  value={typeof values[block.name] === 'string' ? (values[block.name] as string) : ''}
                  disabled={busy}
                  placeholder={block.placeholder}
                  onChange={(e) => setField(block.name, e.target.value)}
                />
              </label>
            );
          case 'select': {
            const current = typeof values[block.name] === 'string' ? (values[block.name] as string) : '';
            const hasDesc = block.options.some((o) => Boolean(o.description));
            return (
              <div key={block.name} className="aui-field">
                <span className="aui-field-label">
                  <span>{block.label}</span>
                  {block.required && <span className="aui-required">{t('aui.requiredHint')}</span>}
                </span>
                <div className={`aui-option-group${hasDesc ? ' vertical' : ''}`} role="radiogroup" aria-label={block.label}>
                  {block.options.map((opt) => {
                    const selected = current === opt.value;
                    return (
                      <button
                        key={opt.value}
                        type="button"
                        role="radio"
                        aria-checked={selected}
                        disabled={busy}
                        className={`${hasDesc ? 'aui-option-row' : 'aui-option-pill'}${selected ? ' selected' : ''}`}
                        onClick={() => setField(block.name, opt.value)}
                      >
                        <span className="aui-option-copy">
                          <span className="aui-option-label">{opt.label}</span>
                          {opt.description && <span className="aui-option-desc">{opt.description}</span>}
                        </span>
                      </button>
                    );
                  })}
                </div>
              </div>
            );
          }
          case 'multiselect': {
            const current = Array.isArray(values[block.name]) ? (values[block.name] as string[]) : [];
            const toggleOption = (val: string) => {
              const next = current.includes(val) ? current.filter((v) => v !== val) : [...current, val];
              setField(block.name, next);
            };
            return (
              <div key={block.name} className="aui-field">
                <span className="aui-field-label">{block.label}</span>
                <div className="aui-option-group vertical" role="group" aria-label={block.label}>
                  {block.options.map((opt) => {
                    const selected = current.includes(opt.value);
                    return (
                      <button
                        key={opt.value}
                        type="button"
                        aria-pressed={selected}
                        disabled={busy}
                        className={`aui-option-row${selected ? ' selected' : ''}`}
                        onClick={() => toggleOption(opt.value)}
                      >
                        <span className="aui-option-check" aria-hidden="true">
                          {selected ? <IconCheck size={12} /> : null}
                        </span>
                        <span className="aui-option-copy">
                          <span className="aui-option-label">{opt.label}</span>
                          {opt.description && <span className="aui-option-desc">{opt.description}</span>}
                        </span>
                      </button>
                    );
                  })}
                </div>
              </div>
            );
          }
          case 'toggle': {
            const checked = Boolean(values[block.name]);
            return (
              <button
                key={block.name}
                type="button"
                role="switch"
                aria-checked={checked}
                disabled={busy}
                className="aui-toggle-row"
                onClick={() => setField(block.name, !checked)}
              >
                <span className="aui-toggle-copy">
                  <span className="aui-toggle-label">{block.label}</span>
                  {block.description && <span className="aui-toggle-desc">{block.description}</span>}
                </span>
                <span className={`aui-switch${checked ? ' checked' : ''}`} aria-hidden="true">
                  <span className="aui-switch-thumb" />
                </span>
              </button>
            );
          }
          case 'list': {
            const items = Array.isArray(values[block.name]) ? (values[block.name] as string[]) : [];
            return (
              <div key={block.name} className="aui-field">
                <span className="aui-field-label">{block.label}</span>
                <AuiListField
                  block={block}
                  items={items}
                  disabled={busy}
                  onChange={(next) => setField(block.name, next)}
                />
              </div>
            );
          }
        }
      })}
    </div>
  );

  const renderActions = () => (
    <>
      {error && <p className="aui-error" role="alert">{error}</p>}
      <div className="aui-actions">
        <button type="button" className="aui-btn-ghost" disabled={busy} onClick={() => void handleCancel()}>
          {card.cancelLabel ?? t('aui.cancel')}
        </button>
        <button type="button" className="aui-btn-primary" disabled={busy} onClick={() => void handleSubmit()}>
          {busy ? t('aui.submitting') : (card.submitLabel ?? t('aui.submit'))}
        </button>
      </div>
    </>
  );

  if (card.surface === 'modal') {
    return (
      <>
        <div className="aui-pill-wrap">
          <button
            type="button"
            className="aui-pill pending"
            onClick={() => {
              setModalDismissed(false);
              setManualModalOpen(true);
            }}
          >
            <span className="aui-pill-icon" aria-hidden="true"><IconInfo size={14} /></span>
            <span className="aui-pill-badge">{t('aui.pendingBadge')}</span>
            <span className="aui-pill-title">{card.title}</span>
            <span className="aui-pill-cta">{t('aui.open')}</span>
          </button>
        </div>
        {isModalOpen && (
          <DialogSurface className="aui-modal" labelledBy={titleId} busy={busy} onClose={dismissModalTemporarily}>
            <div className="aui-card-head">
              <div className="aui-card-titles">
                <h2 id={titleId} className="aui-card-title">{card.title}</h2>
                {card.subtitle && <p className="aui-card-subtitle">{card.subtitle}</p>}
              </div>
              <button
                type="button"
                className="icon-btn"
                disabled={busy}
                aria-label={t('aui.close')}
                title={t('aui.close')}
                onClick={dismissModalTemporarily}
              >
                <IconClose size={16} />
              </button>
            </div>
            <div className="aui-modal-body">{renderFormContent()}</div>
            {renderActions()}
          </DialogSurface>
        )}
      </>
    );
  }

  return (
    <section className="aui-card" aria-labelledby={titleId}>
      <div className="aui-card-head">
        <div className="aui-card-titles">
          <h3 id={titleId} className="aui-card-title">{card.title}</h3>
          {card.subtitle && <p className="aui-card-subtitle">{card.subtitle}</p>}
        </div>
      </div>
      {renderFormContent()}
      {renderActions()}
    </section>
  );
}
