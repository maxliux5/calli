import { useEffect, useState } from 'react';
import type { Api, SwarmBatchView } from '../api';
import { t } from '../i18n';
import './swarm-settings.css';

function pickBatch(batches: SwarmBatchView[]): SwarmBatchView | null {
  return batches.find(batch => batch.breakerState === 'halted')
    ?? batches.find(batch => batch.breakerState === 'throttled')
    ?? batches[0]
    ?? null;
}

/** A single quiet line in the topic title area; it renders nothing when no batch needs attention. */
export function SwarmStatusLine({ api, threadId }: { api: Api; threadId: string }) {
  const [batch, setBatch] = useState<SwarmBatchView | null>(null);
  const [busy, setBusy] = useState(false);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (api.demo) return;
    let live = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let loading = false;
    let active = false;
    setBatch(null);
    const load = async () => {
      if (!live || loading) return;
      loading = true;
      try {
        const view = await api.swarmBatches(threadId);
        active = view.active.length > 0;
        if (live) setBatch(pickBatch(view.active));
      } catch {
        // The settings page exposes detailed errors. A transient status poll must not disturb chat.
      } finally {
        loading = false;
        if (live) timer = setTimeout(load, active ? 1800 : 4000);
      }
    };
    void load();
    return () => {
      live = false;
      if (timer) clearTimeout(timer);
    };
    // `batch` intentionally is not a dependency: each poll schedules the next one from the
    // latest closure, while an explicit action remounts this polling loop through `attempt`.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api, threadId, attempt]);

  if (api.demo || !batch) return null;
  const halted = batch.breakerState === 'halted';
  const throttled = batch.breakerState === 'throttled';
  const text = halted
    ? t('swarm.statusHalted', batch.queued)
    : throttled
      ? t('swarm.statusThrottled', batch.running, batch.queued)
      : t('swarm.statusRunning', batch.running, batch.total, batch.queued);
  const act = async (action: 'cancel' | 'reset') => {
    if (busy) return;
    setBusy(true);
    try {
      const next = action === 'cancel'
        ? await api.cancelSwarmBatch(threadId, batch.id)
        : await api.resetSwarmBreaker(threadId, batch.id);
      setBatch(next.queued > 0 || next.running > 0 ? next : null);
      setAttempt(value => value + 1);
    } catch {
      // Keep the last actionable status visible; the next poll retries read-only state.
    } finally {
      setBusy(false);
    }
  };

  return <div className={`swarm-status-line${halted ? ' halted' : throttled ? ' throttled' : ''}`}
    data-testid="swarm-status-line" data-batch-id={batch.id} data-breaker={batch.breakerState}
    title={batch.error?.message ?? batch.lastTrip?.message ?? undefined} role="status">
    <span className="swarm-status-text">{text}</span>
    {batch.queued > 0 && <button type="button" className="swarm-status-action" disabled={busy}
      data-testid="swarm-cancel-queued" onClick={() => void act('cancel')}>{t('swarm.cancelQueued')}</button>}
    {(halted || throttled) && <button type="button" className="swarm-status-action" disabled={busy}
      data-testid="swarm-reset-breaker" onClick={() => void act('reset')}>{t('swarm.resetBreaker')}</button>}
  </div>;
}
