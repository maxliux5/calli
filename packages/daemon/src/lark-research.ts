import type { Store } from './store.js';
import type { ThreadManager } from './threads.js';
import type { PushService } from './push.js';
import type { StoredEvent } from './events.js';
import { turnAnswer } from './coordination.js';
import { turnOutcome } from './lifecycle.js';
import {
  buildResearchPrompt,
  formatResearchDisplayText,
  type LarkResearchContext,
  type LarkResearchImage,
  type LarkResearchStart,
} from './channels/lark-self-trigger.js';

const MAX_CARD_ANSWER_CHARS = 1800;
const clip = (text: string, max: number) => [...text.trim()].slice(0, max).join('');

type Job = { context: LarkResearchContext; threadId: string; turnId: string | null; settled: boolean };

/** Owns only the first turn of each visible research thread and its single completion card. */
export class LarkResearchCoordinator {
  private readonly jobs = new Map<string, Job>();
  private readonly unsubscribe: () => void;
  private stopped = false;

  constructor(
    private readonly store: Pick<Store, 'listTurnEvents'>,
    private readonly manager: Pick<ThreadManager, 'personal' | 'listAgents' | 'createThread' | 'canSeeImages' | 'checkImages' | 'startTurn' | 'subscribe'> & Partial<Pick<ThreadManager, 'lark' | 'workdirsConfig'>>,
    private readonly push: Pick<PushService, 'sendResearchBrief'>,
    private readonly onError?: (code: string) => void,
  ) {
    this.unsubscribe = manager.subscribe(event => {
      try { this.onEvent(event); }
      catch { this.noteError('research_push_failed'); }
    });
  }

  dispose(): void {
    this.stopped = true;
    this.unsubscribe();
  }

  async start(context: LarkResearchContext): Promise<LarkResearchStart | null> {
    if (this.stopped) throw new Error('lark_disabled');
    const settings = await this.manager.personal.resolvedSettings();
    if (!settings.agent || !settings.directory) throw new Error('personal_agent_unavailable');
    const agents = await this.manager.listAgents();
    const agent = agents.find(item => item.id === settings.agent);
    if (!agent || agent.available === false) throw new Error('personal_agent_unavailable');
    const configuredCwd = this.manager.lark?.settings().selfTriggers.cwd ?? null;
    const useScratch = !configuredCwd && Boolean(this.manager.workdirsConfig?.().scratch);
    const thread = await this.manager.createThread({
      agent: settings.agent,
      cwd: configuredCwd ?? (useScratch ? '' : settings.directory),
      ...(useScratch ? { scratch: true } : {}),
      title: context.title,
      model: settings.model,
    });
    const job: Job = { context, threadId: thread.id, turnId: null, settled: false };
    this.jobs.set(thread.id, job);
    try {
      let modelSupportsImages = false;
      if (context.imageCount > 0) {
        try { modelSupportsImages = await this.manager.canSeeImages(settings.agent, settings.model); }
        catch { modelSupportsImages = false; }
      }
      const images: LarkResearchImage[] = [];
      if (modelSupportsImages) {
        for (const image of context.images) {
          try {
            await this.manager.checkImages(settings.agent, settings.model, [{ data: image.data }]);
            images.push(image);
          } catch { /* Skip an invalid picture without blocking the textual investigation. */ }
        }
      }
      const promptContext = { ...context, images };
      const result = await this.manager.startTurn(thread.id, {
        text: buildResearchPrompt(promptContext, modelSupportsImages),
        displayText: formatResearchDisplayText(promptContext),
        ...(images.length ? { images: images.map(image => ({ data: image.data })) } : {}),
        proactive: true,
      }, undefined, false, undefined, turnId => { job.turnId = turnId; });
      if (!('turnId' in result)) throw new Error('research_start_failed');
      job.turnId = result.turnId;
      // A very fast turn can finish before startTurn resolves. Re-read its terminal event.
      this.recoverTerminal(job);
      return { threadId: thread.id, turnId: result.turnId };
    } catch (error) {
      this.jobs.delete(thread.id);
      if (error instanceof Error && /^(?:personal|research|lark)_[a-z_]+$/.test(error.message)) throw error;
      throw new Error('research_start_failed');
    }
  }

  private onEvent(event: StoredEvent): void {
    if (this.stopped || !event.threadId) return;
    const job = this.jobs.get(event.threadId);
    if (!job || job.settled) return;
    if (job.turnId && event.turnId && event.turnId !== job.turnId) return;
    if (!job.turnId && event.turnId) job.turnId = event.turnId;
    if (!turnOutcome(event)) return;
    this.settle(job, event);
  }

  private recoverTerminal(job: Job): void {
    if (!job.turnId) return;
    try {
      const events = this.store.listTurnEvents(job.threadId, job.turnId);
      const terminal = [...events].reverse().find(event => event.turnId === job.turnId && turnOutcome(event));
      if (terminal) this.settle(job, terminal);
    } catch { this.noteError('research_push_failed'); }
  }

  private noteError(code: string): void {
    try { this.onError?.(code); } catch { /* Status reporting must never break turn delivery. */ }
  }

  private settle(job: Job, event: StoredEvent): void {
    if (job.settled) return;
    const outcome = turnOutcome(event);
    if (!outcome) return;
    job.settled = true;
    this.jobs.delete(job.threadId);
    if (outcome.outcome !== 'ok') {
      if (outcome.outcome === 'error' || outcome.outcome === 'interrupted') this.noteError('research_turn_failed');
      return;
    }
    const turnId = job.turnId;
    if (!turnId) return;
    const events = this.store.listTurnEvents(job.threadId, turnId);
    const answer = clip(turnAnswer(events, turnId, Number.MAX_SAFE_INTEGER), MAX_CARD_ANSWER_CHARS)
      || '调研已完成，打开线程查看结论与依据。';
    this.push.sendResearchBrief(`lark-self-trigger:${job.threadId}:${turnId}`, job.context.title, answer, job.threadId);
  }
}
