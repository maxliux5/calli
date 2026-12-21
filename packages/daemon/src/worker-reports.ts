import type { StoredEvent } from './events.js';
import { turnOutcome, type TurnEnd } from './lifecycle.js';
import { turnAnswer } from './coordination.js';
import { parseProgress } from './progress-report.js';
import { routerReply } from './personal-router.js';
import type { RemoteEventBridge, RemoteHostEvent } from './remote-events.js';
import type { TodoRecord } from './store.js';
import type { ThreadManager } from './threads.js';
import { needsPerson, type TodoStage } from './todo-priority.js';
import { isWorkThread, todoStage } from './todo-stage.js';

const THROTTLE_MS = 10 * 60_000;
const SUMMARY_LENGTH = 300;
const clip = (text: string) => [...text.trim()].slice(0, SUMMARY_LENGTH).join('');
/** The first line under the note's 「下一步」 heading. */
const nextStep = (note: string) => /^##\s*下一步\s*\n+\s*(\S.*)$/m.exec(note)?.[1] ?? '';

/**
 * Tells the Router when a Worker's turn leaves a matter needing the person. Only entering such a
 * stage counts, and one matter reports at most once in ten minutes. All of this is memory: a
 * restart may repeat one report, never lose a matter, since the stage itself stays on the desk.
 */
export class WorkerReports {
  private readonly stages = new Map<string, TodoStage | null>();
  private readonly reported = new Map<string, number>();
  /** Turns that ended before their thread's status was settled. */
  private readonly ended = new Map<string, StoredEvent>();
  private readonly takeovers = new Set<string>();
  private readonly reportedRequests = new Set<string>();
  private readonly reportedTurns = new Set<string>();
  private unsubscribe?: () => void;
  private unsubscribeRemote?: () => void;
  private remoteEvents?: RemoteEventBridge;

  constructor(private readonly manager: ThreadManager, private readonly now: () => number = Date.now) {}

  start(): void { this.unsubscribe = this.manager.subscribe(event => this.onEvent(event)); }
  attachRemote(bridge: RemoteEventBridge): void {
    this.unsubscribeRemote?.();
    this.remoteEvents = bridge;
    this.unsubscribeRemote = bridge.subscribe(item => this.onRemoteEvent(item));
  }
  stop(): void {
    this.unsubscribe?.();
    this.unsubscribeRemote?.();
    this.unsubscribe = undefined;
    this.unsubscribeRemote = undefined;
  }

  private get store() { return this.manager.personal.store; }

  private rememberKey(set: Set<string>, key: string): boolean {
    if (set.has(key)) return false;
    set.add(key);
    if (set.size > 500) {
      const oldest = set.values().next().value;
      if (oldest !== undefined) set.delete(oldest);
    }
    return true;
  }

  private optedOut(threadId: string): boolean {
    return this.manager.autoAdvance.override(threadId) === false;
  }

  private eligibleFollowUpThread(threadId: string): boolean {
    const thread = this.store.getThread(threadId);
    if (!thread || thread.archivedAt || this.optedOut(threadId)) return false;
    if (this.manager.personal.router.status().threadId === threadId) return false;
    if (this.manager.personal.ledger.isInternalThread(threadId)) return false;
    const team = this.manager.coordination?.metadata(threadId);
    if (team && team.rootId !== threadId) return false;
    if (this.manager.topicSupervision.isMutedChild(threadId)) return false;
    return isWorkThread(this.manager, threadId);
  }

  private async hasAssistant(): Promise<boolean> {
    const { personal } = this.manager;
    if (!personal.settings().agent && !personal.router.status().threadId) return false;
    return Boolean((await personal.resolvedSettings()).agent);
  }

  private matters(threadId: string, hostId: string | null = null): TodoRecord[] {
    if (!hostId) {
      if (!this.store.getThread(threadId) || !isWorkThread(this.manager, threadId)) return [];
      if (this.manager.topicSupervision.isMutedChild(threadId)) return [];
    }
    return this.store.listTodos().filter(todo =>
      this.store.todoThreads(todo.id).some(link => link.hostId === hostId && link.threadId === threadId),
    );
  }

  /** Receives SSE events from connected remote nodes and forwards actionable ones to the hub Router. */
  private onRemoteEvent(item: RemoteHostEvent): void {
    try {
      const { hostId, hostLabel, event } = item;
      if (!event.threadId) return;
      if (event.type === 'approval.request' || event.type === 'input.request') {
        if (event.data.autoResolved === true) return;
        void this.onRemotePendingRequest(hostId, hostLabel, event).catch(error =>
          console.error(`could not report remote pending request: ${error instanceof Error ? error.message : error}`));
        return;
      }
      if (event.type === 'turn.error' || event.type === 'turn.done') {
        if (event.data.imported || event.data.fromTerminal || event.data.control) return;
        if (event.type === 'turn.done' && event.data.stopReason === 'cancelled') return;
        void this.onRemoteTurnEnd(hostId, hostLabel, event).catch(error =>
          console.error(`could not report remote worker turn: ${error instanceof Error ? error.message : error}`));
      }
    } catch (error) {
      console.error(`could not read remote worker event: ${error instanceof Error ? error.message : error}`);
    }
  }

  private async onRemotePendingRequest(hostId: string, hostLabel: string, event: StoredEvent): Promise<void> {
    const matters = this.matters(event.threadId, hostId);
    const superagentOn = this.manager.personal.supervision.settings().enabled;
    if (!matters.length && !superagentOn) return;
    if (!await this.hasAssistant()) return;
    const requestId = String(event.data.approvalId ?? event.data.inputId ?? '');
    if (!requestId) return;
    const dedupeKey = `remote:${hostId}:${requestId}`;
    if (!this.rememberKey(this.reportedRequests, dedupeKey)) return;

    const cachedPending = this.remoteEvents?.pendingRequests(hostId, event.threadId).find(r => r.requestId === requestId);
    const kind = cachedPending?.kind ?? (event.type === 'approval.request' ? 'approval' : event.data.kind === 'plan' ? 'plan' : 'question');
    const titleText = clip(cachedPending?.title ?? String(event.data.title ?? (kind === 'approval' ? '等待批准' : kind === 'plan' ? '计划待确认' : '等你回答')));
    const options = cachedPending?.options ?? [];
    const matter = matters.find(t => !t.done && t.state !== 'done') ?? null;
    const threadTitle = this.remoteEvents?.cachedThread(hostId, event.threadId)?.thread.title ?? `${hostLabel} · ${event.threadId.slice(0, 8)}`;
    const label = kind === 'approval' ? '等待批准' : kind === 'plan' ? '计划待确认' : '等你回答';

    try {
      await this.manager.personal.router.receiveWorkerReport({
        matterId: matter?.id ?? '',
        threadId: event.threadId,
        hostId,
        hostLabel,
        ...(event.turnId ? { sourceTurnId: event.turnId } : {}),
        title: matter?.text ?? threadTitle,
        stage: 'answer',
        summary: clip(`${label}：${titleText}`),
        question: titleText,
        pendingRequest: { kind, requestId, title: titleText, options },
      });
    } catch (error) {
      this.reportedRequests.delete(dedupeKey);
      throw error;
    }
  }

  private async onRemoteTurnEnd(hostId: string, hostLabel: string, event: StoredEvent): Promise<void> {
    const matters = this.matters(event.threadId, hostId);
    const superagentOn = this.manager.personal.supervision.settings().enabled;
    if (!matters.length && !superagentOn) return;
    const turnKey = `remote:${hostId}:${event.threadId}:${event.turnId ?? event.seq}`;
    const matter = matters.find(t => !t.done && t.state !== 'done') ?? null;
    const cached = this.remoteEvents?.cachedThread(hostId, event.threadId)?.thread;
    const thread = cached ?? await this.remoteEvents?.getThread(hostId, event.threadId, { fresh: true }).catch(() => null);
    const threadTitle = thread?.title ?? `${hostLabel} · ${event.threadId.slice(0, 8)}`;

    let stage: 'answer' | 'review' | 'blocked' | null = null;
    let summary = '';
    let question: string | undefined;
    if (event.type === 'turn.error') {
      stage = 'blocked';
      summary = clip(`失败：${String(event.data.message ?? '')}`);
    } else {
      const fresh = await this.remoteEvents?.getThread(hostId, event.threadId, { fresh: true }).catch(() => thread);
      const report = fresh?.report && fresh.report.by !== 'user' ? fresh.report : null;
      if (report?.stage === 'blocked') {
        stage = 'answer';
        summary = clip(report.note || '远端工作需要你的决策');
        question = summary;
      } else if (report?.stage === 'review') {
        stage = 'review';
        summary = clip(report.note || '远端工作待验收');
      } else {
        const events = event.turnId
          ? await this.remoteEvents?.listThreadEvents(hostId, event.threadId, { tail: true, fresh: true }).catch(() => [])
          : [];
        const answer = event.turnId && events?.length ? turnAnswer(events, event.turnId).trim() : '';
        const progress = answer ? parseProgress(answer) : null;
        if (progress?.stage === 'blocked') {
          stage = 'answer';
          summary = clip(answer || progress.note);
          question = clip(progress.note);
        } else if (progress?.stage === 'review') {
          stage = 'review';
          summary = clip(answer || progress.note);
        }
      }
    }
    if (!stage) return;
    if (!await this.hasAssistant()) return;
    if (!this.rememberKey(this.reportedTurns, turnKey)) return;

    try {
      await this.manager.personal.router.receiveWorkerReport({
        matterId: matter?.id ?? '',
        threadId: event.threadId,
        hostId,
        hostLabel,
        ...(event.turnId ? { sourceTurnId: event.turnId } : {}),
        ...(superagentOn && event.turnId ? { resultRefs: [`turn:${event.threadId}:${event.turnId}`] } : {}),
        title: matter?.text ?? threadTitle,
        stage,
        summary,
        ...(question ? { question } : {}),
      });
    } catch (error) {
      this.reportedTurns.delete(turnKey);
      throw error;
    }
  }

  /** Runs inside the event loop of a live turn, so it must never throw into it. */
  private onEvent(event: StoredEvent): void {
    try {
      if (event.type === 'approval.request' || event.type === 'input.request') {
        void this.onPendingRequest(event).catch(error =>
          console.error(`could not report pending request: ${error instanceof Error ? error.message : error}`));
        return;
      }
      if (event.type === 'turn.started') {
        if (event.data.control || event.data.imported || event.data.fromTerminal) return;
        if (event.turnId && typeof event.data.assistantSay === 'string') this.takeovers.add(event.turnId);
        this.ended.delete(event.threadId);
        // The stage this turn started from is what its ending is compared with.
        for (const todo of this.matters(event.threadId)) this.stages.set(todo.id, todoStage(this.manager, todo));
        return;
      }
      if (turnOutcome(event)) {
        if (!event.data.imported && !event.data.fromTerminal && !event.data.control) this.ended.set(event.threadId, event);
        return;
      }
      if (event.type !== 'thread.updated') return;
      const ended = this.ended.get(event.threadId);
      if (!ended) return;
      // A turn's ending is announced before the thread leaves 'running'.
      if (this.store.getThread(event.threadId)?.status === 'running') return;
      this.ended.delete(event.threadId);
      void this.settle(ended).catch(error => console.error(`could not report a worker's turn: ${error instanceof Error ? error.message : error}`));
    } catch (error) {
      console.error(`could not read a worker's turn: ${error instanceof Error ? error.message : error}`);
    }
  }

  private async onPendingRequest(event: StoredEvent): Promise<void> {
    if (!event.threadId || !this.manager.personal.supervision.settings().enabled) return;
    if (!this.eligibleFollowUpThread(event.threadId)) return;
    const turnStart = event.turnId ? this.store.listTurnEvents(event.threadId, event.turnId).find(item => item.type === 'turn.started') : undefined;
    if (turnStart && (turnStart.data.background || turnStart.data.control || turnStart.data.imported || turnStart.data.fromTerminal)) return;

    const requestId = String(event.data.approvalId ?? event.data.inputId ?? '');
    if (!requestId) return;
    let pendingRequest: NonNullable<import('./personal-router.js').WorkerReport['pendingRequest']> | null = null;
    if (event.type === 'approval.request') {
      const approval = this.manager.pendingApprovals(event.threadId).find(a => a.approvalId === requestId);
      if (!approval) return;
      pendingRequest = {
        kind: 'approval',
        requestId: approval.approvalId,
        title: clip(approval.title),
        options: approval.options.map(o => ({ id: o.optionId, label: o.name, ...(o.kind ? { kind: o.kind } : {}) })),
      };
    } else {
      const input = this.manager.pendingInputs(event.threadId).find(i => i.inputId === requestId);
      if (!input) return;
      const firstQ = input.request.questions[0];
      const kind = input.request.kind === 'plan' ? 'plan' : 'question';
      pendingRequest = {
        kind,
        requestId: input.inputId,
        title: clip(firstQ?.question || firstQ?.header || (kind === 'plan' ? '计划待确认' : '等待回答')),
        options: (firstQ?.options ?? []).map(o => ({ id: o.label, label: o.label })),
      };
    }
    if (!await this.hasAssistant()) return;
    if (!this.rememberKey(this.reportedRequests, requestId)) return;

    const thread = this.store.getThread(event.threadId);
    if (!thread) return;
    const matter = this.matters(event.threadId).find(t => !t.done && t.state !== 'done') ?? null;
    const label = pendingRequest.kind === 'approval' ? '等待批准' : pendingRequest.kind === 'plan' ? '计划待确认' : '等你回答';
    try {
      await this.manager.personal.router.receiveWorkerReport({
        matterId: matter?.id ?? '',
        threadId: event.threadId,
        ...(event.turnId ? { sourceTurnId: event.turnId } : {}),
        title: matter?.text ?? thread.title,
        stage: 'answer',
        summary: clip(`${label}：${pendingRequest.title}`),
        question: pendingRequest.title,
        pendingRequest,
      });
    } catch (error) {
      this.reportedRequests.delete(requestId);
      throw error;
    }
  }

  private async settle(event: StoredEvent): Promise<void> {
    // A proactive turn's result (ready, failed) is recorded just after its ending.
    await this.manager.personal.proactive.flush();
    const outcome = turnOutcome(event)!;
    // Update the task ledger first so validation state & capture reflect the settled turn.
    this.manager.personal.ledger.onTurnSettled(event.threadId, event.turnId ?? null, outcome);
    const superagentOn = this.manager.personal.supervision.settings().enabled;
    const turnStart = event.turnId ? this.store.listTurnEvents(event.threadId, event.turnId).find(item => item.type === 'turn.started') : undefined;
    const dispatchRunId = typeof turnStart?.data.dispatchRunId === 'string' ? turnStart.data.dispatchRunId : null;
    const runs = this.manager.personal.proactive.runs();
    const dispatch = dispatchRunId
      ? runs.find(run => run.id === dispatchRunId && run.kind === 'dispatch' && run.status === 'answered')
      : [...runs].reverse().find(run => run.kind === 'dispatch' && run.status === 'answered' && run.threadId === event.threadId);
    const takeover = event.turnId ? this.takeovers.delete(event.turnId) : false;
    if (dispatch || takeover) {
      if (this.optedOut(event.threadId) || !this.worthSaying(event.threadId, outcome) || !event.turnId) return;
      const events = this.store.voiceAnswerEvents(event.threadId, event.turnId);
      const answer = turnAnswer(events, event.turnId).trim();
      const progress = parseProgress(answer);
      const stage = outcome.outcome === 'error' ? 'blocked' : progress?.stage === 'blocked' ? 'answer'
        : progress?.stage === 'review' ? 'review' : 'progress';
      const title = this.store.getTodo((dispatch?.matterId ?? ''))?.text ?? dispatch?.title ?? this.store.getThread(event.threadId)!.title;
      const resultRefs = superagentOn ? [`turn:${event.threadId}:${event.turnId}`] : undefined;
      await this.manager.personal.router.receiveWorkerReport({ matterId: (dispatch?.matterId ?? ''), threadId: event.threadId, title, stage,
        summary: clip(outcome.outcome === 'error' ? `失败：${outcome.message ?? ''}` : answer),
        ...(stage === 'answer' ? { question: progress!.note } : {}),
        ...(outcome.outcome === 'error' && !superagentOn ? { pushed: true } : {}),
        ...(this.store.listTurnEvents(event.threadId, event.turnId).some(item => item.type === 'agent.notice') ? { notified: true } : {}),
        ...(superagentOn ? { sourceTurnId: event.turnId, resultRefs } : {}),
      });
      return;
    }
    let reported = false;
    for (const todo of this.matters(event.threadId)) {
      const stage = todoStage(this.manager, todo);
      const previous = this.stages.get(todo.id);
      this.stages.set(todo.id, stage);
      if (!needsPerson(stage) || stage === previous || !this.worthSaying(event.threadId, outcome)) continue;
      if (this.optedOut(event.threadId)) continue;
      await this.report(todo, stage, event, outcome);
      reported = true;
    }
    // Under auto follow-up, report direct/unarchived work sessions whose turn ended in blocked/review/error.
    if (!superagentOn || reported || !event.turnId) return;
    if (!this.eligibleFollowUpThread(event.threadId) || !this.worthSaying(event.threadId, outcome)) return;
    if (outcome.outcome === 'error' && this.manager.autoRetryView(event.threadId)) return;
    const thread = this.store.getThread(event.threadId);
    if (!thread) return;
    const answer = outcome.outcome === 'error' ? '' : turnAnswer(this.store.voiceAnswerEvents(event.threadId, event.turnId), event.turnId).trim();
    const freshReport = thread.report && !thread.report.by && turnStart && thread.report.at >= turnStart.ts ? thread.report : null;
    const progress = freshReport ?? (answer ? parseProgress(answer) : null);
    const stage: 'answer' | 'review' | 'blocked' | null = outcome.outcome === 'error'
      ? 'blocked'
      : progress?.stage === 'blocked'
        ? 'answer'
        : progress?.stage === 'review'
          ? 'review'
          : null;
    if (!stage) return;
    if (!await this.hasAssistant()) return;
    const turnKey = `${event.threadId}:${event.turnId}`;
    if (!this.rememberKey(this.reportedTurns, turnKey)) return;
    const matter = this.matters(event.threadId).find(t => !t.done && t.state !== 'done') ?? null;
    const notified = this.store.listTurnEvents(event.threadId, event.turnId).some(item => item.type === 'agent.notice');
    try {
      await this.manager.personal.router.receiveWorkerReport({
        matterId: matter?.id ?? '',
        threadId: event.threadId,
        sourceTurnId: event.turnId,
        resultRefs: [`turn:${event.threadId}:${event.turnId}`],
        title: matter?.text ?? thread.title,
        stage,
        summary: clip(outcome.outcome === 'error' ? `失败：${outcome.message ?? ''}` : answer || progress?.note || ''),
        ...(stage === 'answer' && progress?.note ? { question: clip(progress.note) } : {}),
        ...(notified ? { notified: true } : {}),
      });
    } catch (error) {
      this.reportedTurns.delete(turnKey);
      throw error;
    }
  }

  private worthSaying(threadId: string, outcome: TurnEnd): boolean {
    // The person stopped it, or a restart did: nobody needs telling.
    if (outcome.outcome === 'cancelled' || outcome.outcome === 'interrupted') return false;
    if (outcome.code !== 'plan_exhausted') return true;
    // Handover or the quota watch is about to carry this on by itself.
    const { autoHandover } = this.manager.threadView(threadId);
    return !autoHandover?.enabled && !autoHandover?.resume && !this.manager.autoHandover.settings().resume;
  }

  private async report(todo: TodoRecord, stage: 'answer' | 'review' | 'blocked', event: StoredEvent, outcome: TurnEnd): Promise<void> {
    // A matter can exist on the plan page alone: never conjure a Router nobody set up.
    const { personal } = this.manager;
    if (!personal.settings().agent && !personal.router.status().threadId) return;
    if (!(await personal.resolvedSettings()).agent) return;
    const at = this.now();
    if (at - (this.reported.get(todo.id) ?? -Infinity) < THROTTLE_MS) return;
    this.reported.set(todo.id, at);
    const turnEvents = event.turnId ? this.store.listTurnEvents(event.threadId, event.turnId) : [];
    const said = event.turnId ? routerReply(this.store.voiceAnswerEvents(event.threadId, event.turnId)) : null;
    const summary = outcome.outcome === 'error' ? `失败：${outcome.message ?? ''}` : said ?? nextStep(this.store.todoNote(todo.id).text);
    const notified = turnEvents.some(item => item.type === 'agent.notice');
    const superagentOn = this.manager.personal.supervision.settings().enabled;
    const resultRefs = superagentOn && event.turnId ? [`turn:${event.threadId}:${event.turnId}`] : undefined;
    await this.manager.personal.router.receiveWorkerReport({
      matterId: todo.id, title: todo.text, stage, summary: clip(summary),
      ...(stage === 'answer' && todo.waitingOn ? { question: todo.waitingOn } : {}),
      ...(stage === 'blocked' && outcome.outcome === 'error' && !superagentOn ? { pushed: true } : {}),
      ...(notified ? { notified: true } : {}),
      ...(superagentOn && event.turnId ? { threadId: event.threadId, sourceTurnId: event.turnId, resultRefs } : {}),
    }).catch(error => {
      // Not delivered, so not reported: the next ending may try again.
      this.reported.delete(todo.id);
      throw error;
    });
  }
}
