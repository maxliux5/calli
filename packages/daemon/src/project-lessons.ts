import { createHash, randomUUID } from 'node:crypto';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
} from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { turnAnswer } from './coordination.js';
import { HttpError } from './errors.js';
import type { StoredEvent } from './events.js';
import type { Store, ThreadRecord } from './store.js';
import type { ThreadManager } from './threads.js';
import { AuthoritativeUrlIndex, guardOutboundUrls } from './url-query-guard.js';
import { askedText } from './util.js';
import { findCheckout, worktreeRepoMain } from './worktrees.js';

/**
 * Project-level lessons learned only when a supervised branch needed rework and was accepted.
 * Records live under the hub's data directory, never in the business repository. The JSONL file
 * is append-only: a repeated lesson is a newer version with the same id, and deletion is a
 * tombstone that permanently rejects the same text unless the store is removed by hand.
 */

export const PROJECT_LESSONS_DIR = 'project-lessons';
export const PROJECT_LESSONS_SETTINGS_KEY = 'projectLessons.settings';
export const PROJECT_LESSONS_LEARNED_KEY = 'projectLessons.learned';

export const LESSON_KINDS = ['repeated_mistake', 'missing_context', 'wasted_step', 'improvement'] as const;
export type LessonKind = (typeof LESSON_KINDS)[number];

export interface ProjectLesson {
  id: string;
  type: 'lesson';
  kind: LessonKind;
  text: string;
  projectKey: string;
  projectName: string;
  seen: number;
  sources: string[];
  firstSeenAt: string;
  lastSeenAt: string;
}

export interface LessonRetirement {
  id: string;
  type: 'lesson_retired';
  targetId: string;
  text: string;
  normalizedText: string;
  retiredAt: string;
}

export type ProjectLessonRecord = ProjectLesson | LessonRetirement;

export interface LessonCandidate {
  kind: LessonKind;
  text: string;
  sameAs?: string | null;
}

export interface ProjectRef {
  /** Stable hash used as the JSONL file name; the absolute root is not persisted in the record. */
  key: string;
  name: string;
  /** Absolute main-checkout or normalized fallback path, used only while resolving. */
  root: string;
}

export interface ProjectLessonsSettings {
  enabled: boolean;
}

export interface ProjectLessonView extends ProjectLesson {
  projectKey: string;
  projectName: string;
}

export interface ProjectLessonSummary {
  projectKey: string;
  projectName: string;
  count: number;
}

export interface ProjectLessonsView {
  enabled: boolean;
  lessons: ProjectLessonView[];
  projects: ProjectLessonSummary[];
  /** Present when the request selected one project by cwd or key. */
  project?: { projectKey: string; projectName: string } | null;
}

interface LessonState {
  records: ProjectLessonRecord[];
  active: ProjectLesson[];
  tombstones: LessonRetirement[];
  projectName: string;
}

interface AcceptanceEvidence {
  turns: number;
  task: string;
  corrections: string[];
  errors: string[];
  rejections: string[];
  takeover: boolean;
  note: string | null;
  lastAnswer: string;
  /** Empty means the acceptance was clean enough that no model call is allowed. */
  friction: string[];
}

const DEFAULT_SETTINGS: ProjectLessonsSettings = { enabled: true };
const MAX_TEXT_CODE_POINTS = 200;
const MAX_SOURCES = 5;
const LEARNED_MEMORY_LIMIT = 5000;
const PROMPT_ACTIVE_LESSONS = 12;
const PROMPT_TOMBSTONES = 12;
const INJECTED_LESSONS = 6;
const INJECTION_CHAR_LIMIT = 1200;
const ASK_TIMEOUT_MS = 30_000;
const MAX_JSONL_BYTES = 8 * 1024 * 1024;

const clip = (text: string, max: number): string => {
  const points = [...text];
  return points.length > max ? `${points.slice(0, max).join('')}…` : text;
};

const oneLine = (text: string): string => text.replace(/\s+/g, ' ').trim();

/** Lesson text stays within the 200-character limit including its ellipsis. */
const clipLessonText = (text: string): string => {
  const points = [...text];
  return points.length > MAX_TEXT_CODE_POINTS
    ? `${points.slice(0, MAX_TEXT_CODE_POINTS - 1).join('')}…`
    : text;
};

/** Same letters and digits, ignoring case, punctuation and whitespace. */
export function normalizeLessonText(text: string): string {
  return text.normalize('NFKC').toLocaleLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
}

/**
 * Candidates carrying credentials, private home paths or long opaque secrets are dropped rather
 * than masked: a lesson that needs such a value is not reusable guidance.
 */
export function containsSensitiveLesson(text: string): boolean {
  if (/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/i.test(text)) return true;
  if (/\bBearer\s+[A-Za-z0-9._~+/=-]{12,}/i.test(text)) return true;
  if (/\b(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|cli_[A-Za-z0-9]{16,}|eyJ[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,})\b/.test(text)) return true;
  if (/(?:password|passwd|pwd|secret|api[_-]?key|(?:access[_-]?|refresh[_-]?|auth[_-]?)?token|private[_-]?key|cookie|密码|口令|密钥|私钥|令牌)\s*[:=]\s*["']?[^\s"'`,;，。}\]]{6,}/i.test(text)) return true;
  // Personal home directories, including numbered data-disk home paths, Windows profiles and common
  // credential directories reachable through "~".
  if (/\/(?:home|root|Users|data\d+\/home)\/[^/\s"'`)）,，]+|[A-Za-z]:\\Users\\[^\\\s"'`)]+|~\/\.(?:ssh|aws|gnupg|kube|config|netrc|npmrc)(?:\/|$)/i.test(text)) return true;
  // Long opaque credentials. Ordinary words, URLs and paths do not form a 40+ character token.
  if (/(?<![A-Za-z0-9_./-])[A-Za-z0-9+_=-]{40,}={0,2}(?![A-Za-z0-9_./-])/.test(text)) return true;
  return false;
}

/** Parses the model's strict JSON array, tolerating a Markdown fence or a wrapper object. */
export function parseLessonCandidates(reply: string): LessonCandidate[] {
  const trimmed = reply.trim();
  if (!trimmed) return [];
  const start = trimmed.indexOf('[');
  const end = trimmed.lastIndexOf(']');
  let value: unknown;
  try {
    if (start >= 0 && end > start) value = JSON.parse(trimmed.slice(start, end + 1));
    else {
      const objectStart = trimmed.indexOf('{');
      const objectEnd = trimmed.lastIndexOf('}');
      if (objectStart < 0 || objectEnd <= objectStart) return [];
      value = JSON.parse(trimmed.slice(objectStart, objectEnd + 1));
    }
  } catch {
    return [];
  }
  if (value && !Array.isArray(value) && typeof value === 'object') {
    value = (value as { lessons?: unknown }).lessons;
  }
  if (!Array.isArray(value)) return [];
  const out: LessonCandidate[] = [];
  for (const item of value.slice(0, 3)) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const raw = item as Record<string, unknown>;
    const kind = raw.kind;
    if (typeof kind !== 'string' || !LESSON_KINDS.includes(kind as LessonKind)) continue;
    if (typeof raw.text !== 'string') continue;
    const text = clipLessonText(oneLine(raw.text));
    if (!text) continue;
    const sameRaw = raw.same_as ?? raw.sameAs;
    out.push({
      kind: kind as LessonKind,
      text,
      ...(typeof sameRaw === 'string' && sameRaw.trim() ? { sameAs: sameRaw.trim() } : {}),
    });
  }
  return out;
}

function canonicalExistingPath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

/** Stable project ownership: the main git checkout, otherwise the normalized working directory. */
export async function resolveProjectRef(cwd: string, preferredMain?: string | null): Promise<ProjectRef> {
  const candidates = [preferredMain, cwd].filter((value): value is string => Boolean(value && value.trim()));
  let root = '';
  for (const candidate of candidates) {
    const direct = worktreeRepoMain(candidate);
    if (direct) {
      root = canonicalExistingPath(direct);
      break;
    }
    const checkout = await findCheckout(candidate).catch(() => null);
    if (checkout) {
      root = canonicalExistingPath(checkout.main);
      break;
    }
  }
  if (!root) root = canonicalExistingPath(cwd || preferredMain || '');
  if (!root) throw new HttpError(400, 'a project cwd is required');
  const key = createHash('sha256').update(root).digest('hex').slice(0, 24);
  return { key, name: basename(root) || root, root };
}

export class ProjectLessons {
  private readonly dir: string;
  private readonly projectCache = new Map<string, Promise<ProjectRef>>();
  private readonly pending = new Set<Promise<unknown>>();
  private readonly aborts = new Set<AbortController>();
  private disposed = false;

  constructor(
    private readonly store: Store,
    private readonly manager: Pick<ThreadManager, 'askOnce' | 'hasAgent' | 'listAgents'>,
  ) {
    this.dir = join(store.dataDir, PROJECT_LESSONS_DIR);
  }

  settings(): ProjectLessonsSettings {
    const raw = this.store.hubSetting<Partial<ProjectLessonsSettings> | null>(PROJECT_LESSONS_SETTINGS_KEY, null);
    return { enabled: typeof raw?.enabled === 'boolean' ? raw.enabled : DEFAULT_SETTINGS.enabled };
  }

  saveSettings(input: unknown): ProjectLessonsSettings {
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new HttpError(400, 'invalid project lessons settings');
    const raw = input as { enabled?: unknown; projectLessons?: { enabled?: unknown } };
    const enabled = typeof raw.enabled === 'boolean'
      ? raw.enabled
      : raw.projectLessons && typeof raw.projectLessons.enabled === 'boolean'
        ? raw.projectLessons.enabled
        : null;
    if (enabled === null) throw new HttpError(400, 'enabled must be a boolean');
    const next = { enabled };
    this.store.saveHubSetting(PROJECT_LESSONS_SETTINGS_KEY, next);
    return next;
  }

  /** Starts background extraction and tracks it for shutdown and deterministic tests. */
  learnFromAcceptance(ownerId: string, target: ThreadRecord, note: string | null): Promise<{ learned: number; skipped: string }> {
    const task = this.extractFromAcceptance(ownerId, target, note);
    this.pending.add(task);
    void task.finally(() => this.pending.delete(task)).catch(() => undefined);
    return task;
  }

  async flushPending(): Promise<void> {
    while (this.pending.size) await Promise.allSettled([...this.pending]);
  }

  dispose(): void {
    this.disposed = true;
    for (const controller of this.aborts) controller.abort();
    this.aborts.clear();
  }

  /** Compact prompt block for a newly dispatched branch. Empty when disabled or nothing matches. */
  async dispatchBlock(cwd: string, preferredMain?: string | null): Promise<string> {
    if (!this.settings().enabled) return '';
    const project = await this.project(cwd, preferredMain).catch(() => null);
    if (!project) return '';
    const state = this.readState(project);
    if (!state.active.length) return '';
    const sorted = [...state.active].sort((a, b) => b.seen - a.seen || Date.parse(b.lastSeenAt) - Date.parse(a.lastSeenAt));
    const lines: string[] = [];
    let chars = 0;
    for (const lesson of sorted) {
      if (lines.length >= INJECTED_LESSONS) break;
      const line = `- ${lesson.text}`;
      if (chars + line.length > INJECTION_CHAR_LIMIT) break;
      lines.push(line);
      chars += line.length + 1;
    }
    if (!lines.length) return '';
    return [
      '<calli-project-lessons>',
      '以下是该项目从已验收的返工任务中沉淀的教训；与当前任务相关时遵守，任务本身的明确要求优先。',
      ...lines,
      '</calli-project-lessons>',
    ].join('\n');
  }

  async list(selection: { cwd?: string | null; project?: string | null } = {}): Promise<ProjectLessonsView> {
    const enabled = this.settings().enabled;
    if (selection.cwd || selection.project) {
      const project = selection.project
        ? this.projectFromKey(selection.project)
        : await this.project(selection.cwd!);
      const state = this.readState(project);
      const name = state.projectName || project.name;
      return {
        enabled,
        lessons: state.active.map((lesson) => ({ ...lesson, projectKey: project.key, projectName: name })),
        projects: [{ projectKey: project.key, projectName: name, count: state.active.length }],
        project: { projectKey: project.key, projectName: name },
      };
    }
    const lessons: ProjectLessonView[] = [];
    const projects: ProjectLessonSummary[] = [];
    for (const key of this.projectFiles()) {
      const state = this.readState({ key, name: key, root: '' });
      const projectName = state.projectName || key;
      projects.push({ projectKey: key, projectName, count: state.active.length });
      for (const lesson of state.active) lessons.push({ ...lesson, projectKey: key, projectName });
    }
    lessons.sort((a, b) => a.projectName.localeCompare(b.projectName) || b.seen - a.seen || Date.parse(b.lastSeenAt) - Date.parse(a.lastSeenAt));
    projects.sort((a, b) => a.projectName.localeCompare(b.projectName));
    return { enabled, lessons, projects, project: null };
  }

  /** Writes a tombstone. Without a project selector, the id is located across project files. */
  async deleteLesson(id: string, selection: { cwd?: string | null; project?: string | null } = {}): Promise<{ deleted: true; id: string; projectKey: string }> {
    if (!id || typeof id !== 'string') throw new HttpError(400, 'lesson id is required');
    let located: { project: ProjectRef; lesson: ProjectLesson } | null = null;
    if (selection.project) {
      const project = this.projectFromKey(selection.project);
      located = this.findActive(project, id);
    } else if (selection.cwd) {
      const project = await this.project(selection.cwd);
      located = this.findActive(project, id);
    } else {
      for (const key of this.projectFiles()) {
        const project = { key, name: key, root: '' };
        located = this.findActive(project, id);
        if (located) break;
      }
    }
    if (!located) throw new HttpError(404, 'lesson not found');
    const { project, lesson } = located;
    const tombstone: LessonRetirement = {
      id: randomUUID(),
      type: 'lesson_retired',
      targetId: lesson.id,
      text: lesson.text,
      normalizedText: normalizeLessonText(lesson.text),
      retiredAt: new Date().toISOString(),
    };
    this.append(project.key, tombstone);
    return { deleted: true, id, projectKey: project.key };
  }

  /** Applies model candidates now; exposed for deterministic tests and background extraction. */
  async recordCandidates(
    cwdOrProject: string | ProjectRef,
    candidates: LessonCandidate[],
    sourceThreadId: string,
  ): Promise<{ written: number; merged: number; rejected: number }> {
    const project = typeof cwdOrProject === 'string' ? await this.project(cwdOrProject) : cwdOrProject;
    const state = this.readState(project);
    const now = new Date().toISOString();
    const urlIndex = this.sourceUrlIndex(sourceThreadId);
    let written = 0;
    let merged = 0;
    let rejected = 0;
    for (const candidate of candidates.slice(0, 3)) {
      let text = clipLessonText(oneLine(candidate.text));
      if (urlIndex.size > 0 && text.includes('http')) {
        const guarded = guardOutboundUrls(text, urlIndex);
        if (guarded.text !== text) {
          // Restoring a business query may make the URL longer than the prose cap. Do not clip it
          // a second time and recreate the truncated link this guard just repaired.
          text = guarded.text;
        }
        if (guarded.restored || guarded.ambiguous) {
          console.warn(`[url-guard] lessons restored=${guarded.restored} ambiguous=${guarded.ambiguous}`);
        }
      }
      const normalized = normalizeLessonText(text);
      if (!text || !normalized || containsSensitiveLesson(text)) {
        rejected += 1;
        continue;
      }
      const deleted = state.tombstones.some((tombstone) =>
        candidate.sameAs === tombstone.targetId
        || candidate.sameAs === tombstone.id
        || normalized === tombstone.normalizedText
        || normalized === normalizeLessonText(tombstone.text));
      if (deleted) {
        rejected += 1;
        continue;
      }
      const sameAs = candidate.sameAs
        ? state.active.find((lesson) => lesson.id === candidate.sameAs)
        : null;
      const duplicate = sameAs
        ?? state.active
          .filter((lesson) => normalizeLessonText(lesson.text) === normalized)
          .sort((a, b) => b.seen - a.seen || Date.parse(b.lastSeenAt) - Date.parse(a.lastSeenAt))[0]
        ?? null;
      if (duplicate) {
        if (!duplicate.sources.includes(sourceThreadId)) {
          const next: ProjectLesson = {
            ...duplicate,
            seen: duplicate.seen + 1,
            sources: [...duplicate.sources, sourceThreadId].slice(-MAX_SOURCES),
            lastSeenAt: now,
          };
          this.append(project.key, next);
          this.replaceActive(state, next);
          merged += 1;
        }
        continue;
      }
      const lesson: ProjectLesson = {
        id: randomUUID(),
        type: 'lesson',
        kind: candidate.kind,
        text,
        projectKey: project.key,
        projectName: state.projectName || project.name,
        seen: 1,
        sources: [sourceThreadId],
        firstSeenAt: now,
        lastSeenAt: now,
      };
      this.append(project.key, lesson);
      state.records.push(lesson);
      state.active.push(lesson);
      written += 1;
    }
    return { written, merged, rejected };
  }

  // ---- Internal -----------------------------------------------------------

  private async extractFromAcceptance(ownerId: string, target: ThreadRecord, note: string | null): Promise<{ learned: number; skipped: string }> {
    if (!this.settings().enabled) return { learned: 0, skipped: 'disabled' };
    const evidence = this.collectEvidence(ownerId, target, note);
    if (!evidence.friction.length) return { learned: 0, skipped: 'no_friction' };
    if (!this.claim(target.id)) return { learned: 0, skipped: 'already_learned' };
    if (this.disposed) return { learned: 0, skipped: 'disposed' };

    const project = await this.project(target.cwd, target.worktree?.of ?? null);
    if (this.disposed) return { learned: 0, skipped: 'disposed' };
    const state = this.readState(project);
    const controller = new AbortController();
    this.aborts.add(controller);
    try {
      const agent = await this.learningAgent(target);
      const prompt = this.buildPrompt(evidence, state);
      const reply = await this.manager.askOnce(agent.agent, prompt, {
        ...(agent.model ? { model: agent.model } : {}),
        title: '项目教训提炼',
        timeoutMs: ASK_TIMEOUT_MS,
        recordPrompt: false,
        signal: controller.signal,
      });
      const candidates = parseLessonCandidates(reply);
      if (!candidates.length) return { learned: 0, skipped: 'empty' };
      if (this.disposed) return { learned: 0, skipped: 'disposed' };
      const result = await this.recordCandidates(project, candidates, target.id);
      return { learned: result.written + result.merged, skipped: result.written + result.merged ? '' : 'all_rejected' };
    } catch {
      return { learned: 0, skipped: 'model_failed' };
    } finally {
      this.aborts.delete(controller);
    }
  }

  private collectEvidence(ownerId: string, target: ThreadRecord, note: string | null): AcceptanceEvidence {
    const starts = this.store.listEventsOfType(target.id, 'turn.started');
    const turnCount = starts.filter((event) => event.turnId).length;
    const corrections = starts.slice(1).map((event) =>
      clip(oneLine(askedText(String(event.data.displayText ?? event.data.text ?? ''))), 800)).filter(Boolean);
    const errors = this.store.listEventsOfType(target.id, 'turn.error').map((event) =>
      clip(oneLine(String(event.data.message ?? event.data.error ?? event.data.code ?? 'turn error')), 500));

    const requests = new Map<string, Array<{ optionId: string; name: string; kind: string }>>();
    for (const event of this.store.listEventsOfType(target.id, 'approval.request')) {
      const approvalId = String(event.data.approvalId ?? '');
      const options = Array.isArray(event.data.options) ? event.data.options as Array<Record<string, unknown>> : [];
      requests.set(approvalId, options.map((option) => ({
        optionId: String(option.optionId ?? ''),
        name: String(option.name ?? option.optionId ?? ''),
        kind: String(option.kind ?? ''),
      })));
    }
    const rejections: string[] = [];
    for (const event of this.store.listEventsOfType(target.id, 'approval.resolved')) {
      const decision = event.data.decision as { optionId?: unknown; cancelled?: unknown } | undefined;
      if (!decision || decision.cancelled || typeof decision.optionId !== 'string') continue;
      const option = requests.get(String(event.data.approvalId ?? ''))?.find((item) => item.optionId === decision.optionId);
      const rejected = option
        ? option.kind.startsWith('reject') || /(?:reject|deny|decline|拒绝|不允许|取消)/i.test(`${option.optionId} ${option.name}`)
        : /(?:reject|deny|decline|拒绝)/i.test(decision.optionId);
      if (rejected) rejections.push(clip(option?.name ?? decision.optionId, 200));
    }

    const ownerActions = this.store.listEventsOfType(ownerId, 'supervision.action')
      .filter((event) => event.data.targetId === target.id);
    const says = ownerActions
      .filter((event) => event.data.action === 'say')
      .map((event) => clip(oneLine(String(event.data.text ?? '')), 800))
      .filter(Boolean);
    const takeover = ownerActions.some((event) => event.data.action === 'branch' && event.data.wake === 'continued')
      || (target.forkKind === 'handoff' && Boolean(target.forkedFrom));

    const task = clip(oneLine(askedText(String(starts[0]?.data.displayText ?? starts[0]?.data.text ?? target.title))), 1500);
    const lastTurn = this.store.listTurns(target.id).at(-1);
    const lastAnswer = lastTurn
      ? clip(turnAnswer(this.store.listTurnEvents(target.id, lastTurn.turnId), lastTurn.turnId, 2000), 2000)
      : '';
    const friction: string[] = [];
    if (turnCount >= 2) friction.push(`该分支共有 ${turnCount} 轮交互`);
    if (says.length) friction.push('主对话曾打回或追改');
    if (errors.length) friction.push('发生过运行错误');
    if (rejections.length) friction.push('发生过审批拒绝');
    if (takeover) friction.push('该分支由接手继续产生');
    if (note && /(?:返工|修复|修补|P0|故障|回归|打回)/i.test(note) && turnCount >= 2) friction.push('验收备注包含纠偏摘要');

    return {
      turns: turnCount,
      task,
      corrections: [...says, ...corrections].slice(0, 8),
      errors: errors.slice(0, 5),
      rejections: rejections.slice(0, 5),
      takeover,
      note,
      lastAnswer,
      friction,
    };
  }

  private buildPrompt(evidence: AcceptanceEvidence, state: LessonState): string {
    const active = [...state.active]
      .sort((a, b) => Date.parse(b.lastSeenAt) - Date.parse(a.lastSeenAt))
      .slice(0, PROMPT_ACTIVE_LESSONS)
      .map((lesson) => ({ id: lesson.id, kind: lesson.kind, text: lesson.text }));
    const deleted = [...state.tombstones]
      .sort((a, b) => Date.parse(a.retiredAt) - Date.parse(b.retiredAt))
      .slice(-PROMPT_TOMBSTONES)
      .map((tombstone) => ({ id: tombstone.id, targetId: tombstone.targetId, text: tombstone.text }));
    return [
      '你负责为一个软件项目提炼“下次派发同类任务时怎么做更好”的一句话教训。',
      '只依据下面已验收任务的事实，不猜测、不编造；没有可复用内容就返回 []，宁缺毋滥。',
      '最多 3 条，每条使用与任务相同的语言，是一句不超过 200 字、可执行的做法；不要复盘过程，不要提具体人名、密钥、Token、个人路径或长凭据。',
      'kind 只能是 repeated_mistake、missing_context、wasted_step、improvement。',
      '如果新教训与某条已有有效教训重复，填 same_as 为那条的 id；否则省略 same_as。',
      '已删除教训禁止以任何措辞重新提出。',
      '只输出严格 JSON 数组，不要 Markdown 代码块，不要解释。',
      '',
      '<accepted-task-evidence>',
      `任务目标：${evidence.task}`,
      `交互轮数：${evidence.turns}`,
      evidence.note ? `验收备注：${evidence.note}` : '',
      evidence.corrections.length ? `打回/追改/后续输入：\n${evidence.corrections.map((text) => `- ${text}`).join('\n')}` : '',
      evidence.errors.length ? `错误：\n${evidence.errors.map((text) => `- ${text}`).join('\n')}` : '',
      evidence.rejections.length ? `被拒绝的审批：${evidence.rejections.join('；')}` : '',
      evidence.takeover ? '该分支经历过接手继续。' : '',
      evidence.lastAnswer ? `末轮回答节选：\n${evidence.lastAnswer}` : '',
      '</accepted-task-evidence>',
      '',
      `<active-lessons>${JSON.stringify(active)}</active-lessons>`,
      `<deleted-lessons>${JSON.stringify(deleted)}</deleted-lessons>`,
    ].filter(Boolean).join('\n');
  }

  private async learningAgent(target: ThreadRecord): Promise<{ agent: string; model: string | null }> {
    const autotitle = this.store.hubSetting<{ agent?: unknown; model?: unknown }>('autotitle', {});
    if (typeof autotitle.agent === 'string' && autotitle.agent && this.manager.hasAgent(autotitle.agent)) {
      return { agent: autotitle.agent, model: typeof autotitle.model === 'string' ? autotitle.model : null };
    }
    if (this.manager.hasAgent(target.agent)) return { agent: target.agent, model: null };
    const agents = await this.manager.listAgents();
    const chosen = agents.find((agent) => agent.available) ?? agents[0];
    if (!chosen) throw new Error('no agent available for project lesson extraction');
    return { agent: chosen.id, model: null };
  }

  private claim(threadId: string): boolean {
    const all = this.store.hubSetting<Record<string, string>>(PROJECT_LESSONS_LEARNED_KEY, {});
    if (all[threadId]) return false;
    all[threadId] = new Date().toISOString();
    const entries = Object.entries(all);
    const bounded = entries.length > LEARNED_MEMORY_LIMIT ? Object.fromEntries(entries.slice(-LEARNED_MEMORY_LIMIT)) : all;
    this.store.saveHubSetting(PROJECT_LESSONS_LEARNED_KEY, bounded);
    return true;
  }

  private async project(cwd: string, preferredMain?: string | null): Promise<ProjectRef> {
    const key = `${preferredMain ?? ''}\0${cwd}`;
    let pending = this.projectCache.get(key);
    if (!pending) {
      pending = resolveProjectRef(cwd, preferredMain);
      this.projectCache.set(key, pending);
      if (this.projectCache.size > 200) {
        const oldest = this.projectCache.keys().next().value;
        if (oldest) this.projectCache.delete(oldest);
      }
    }
    return pending;
  }

  private projectFromKey(key: string): ProjectRef {
    if (!/^[a-f0-9]{24}$/.test(key)) throw new HttpError(400, 'invalid project key');
    return { key, name: key, root: '' };
  }

  private fileFor(key: string): string {
    return join(this.dir, `${key}.jsonl`);
  }

  private projectFiles(): string[] {
    if (!existsSync(this.dir)) return [];
    try {
      return readdirSync(this.dir)
        .filter((name) => /^[a-f0-9]{24}\.jsonl$/.test(name))
        .map((name) => name.slice(0, -'.jsonl'.length));
    } catch {
      return [];
    }
  }

  private append(key: string, record: ProjectLessonRecord): void {
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    appendFileSync(this.fileFor(key), `${JSON.stringify(record)}\n`, { mode: 0o600 });
  }

  /** Full URLs from the accepted work's own turn context; never reads another thread's links. */
  private sourceUrlIndex(threadId: string): AuthoritativeUrlIndex {
    const index = new AuthoritativeUrlIndex(500);
    if (!threadId) return index;
    try {
      const rows = this.store.db.prepare(`SELECT data FROM events
        WHERE thread_id = ?
          AND type IN ('turn.started', 'tool.start', 'tool.end', 'agent.notice',
                       'message.replace', 'input.request', 'plan.updated')
        ORDER BY seq DESC LIMIT 500`).all(threadId) as Array<{ data?: string }>;
      for (const row of rows) if (typeof row.data === 'string') index.add(row.data);
    } catch {
      // Lessons remain writable when context cannot be read.
    }
    return index;
  }

  private readState(project: ProjectRef): LessonState {
    const file = this.fileFor(project.key);
    const records: ProjectLessonRecord[] = [];
    if (existsSync(file)) {
      let raw = readFileSync(file, 'utf8');
      if (Buffer.byteLength(raw, 'utf8') > MAX_JSONL_BYTES) {
        raw = raw.slice(-MAX_JSONL_BYTES);
        const firstNewline = raw.indexOf('\n');
        if (firstNewline >= 0) raw = raw.slice(firstNewline + 1);
      }
      for (const line of raw.split('\n')) {
        if (!line.trim()) continue;
        try {
          const value = JSON.parse(line) as Partial<ProjectLessonRecord>;
          if (value.type === 'lesson' && typeof value.id === 'string' && typeof value.text === 'string') {
            records.push(value as ProjectLesson);
          } else if (value.type === 'lesson_retired' && typeof value.targetId === 'string' && typeof value.text === 'string') {
            records.push(value as LessonRetirement);
          }
        } catch {
          // A torn final line must not hide earlier valid records.
        }
      }
    }
    const versions = new Map<string, ProjectLesson>();
    const tombstones: LessonRetirement[] = [];
    let projectName = '';
    for (const record of records) {
      if (record.type === 'lesson') {
        versions.set(record.id, record);
        if (record.projectName) projectName = record.projectName;
      } else {
        tombstones.push(record);
      }
    }
    const retired = new Set(tombstones.map((tombstone) => tombstone.targetId));
    const active = [...versions.values()].filter((lesson) => !retired.has(lesson.id));
    return { records, active, tombstones, projectName };
  }

  private replaceActive(state: LessonState, next: ProjectLesson): void {
    const index = state.active.findIndex((lesson) => lesson.id === next.id);
    if (index >= 0) state.active[index] = next;
    else state.active.push(next);
  }

  private findActive(project: ProjectRef, id: string): { project: ProjectRef; lesson: ProjectLesson } | null {
    const state = this.readState(project);
    const lesson = state.active.find((item) => item.id === id);
    return lesson ? { project, lesson } : null;
  }
}
