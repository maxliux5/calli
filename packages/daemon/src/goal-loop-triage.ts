import type {
  GoalSignalSourceKind,
  GoalSuggestionPriority,
} from './goal-loop.js';

export type GoalSuggestionRisk = 'routine' | 'needs_human';
export type GoalTriageMode = 'model' | 'rule_fallback' | 'skipped';

export interface TriageCandidate {
  sourceId: string;
  sourceKind: GoalSignalSourceKind;
  sourceLabel: string;
  title: string;
  detail: string;
  evidence: string;
  priority: GoalSuggestionPriority;
  fingerprint: string;
  risk?: GoalSuggestionRisk;
  triageNote?: string;
}

export interface TriageDecision {
  index: number;
  keep: boolean;
  mergeWith?: number[];
  title?: string;
  detail?: string;
  priority?: GoalSuggestionPriority;
  risk?: GoalSuggestionRisk;
  reason?: string;
}

export interface TriageHost {
  askOnce?: (
    agent: string,
    text: string,
    opts?: { model?: string | null; title?: string; timeoutMs?: number; recordPrompt?: boolean },
  ) => Promise<string>;
  listAgents?: () => Promise<Array<{ id: string; available?: boolean; capabilities?: { modelSwitch?: boolean } }>>;
  listModels?: (agent: string) => Promise<Array<{ id: string; label?: string }>>;
  getAutotitleSettings?: () => { agent: string | null; model: string | null };
}

export interface TriageContext {
  objective: string;
  doneWhen: string;
  items: Array<{ id: string; title: string; status: string }>;
  suggestions: Array<{ title: string; status: string }>;
}

export interface TriageResult {
  accepted: TriageCandidate[];
  skippedDuplicates: number;
  filteredNoise: number;
  mergedDuplicates: number;
  triageMode: GoalTriageMode;
}

const TRIAGE_TIMEOUT_MS = 25_000;
const MAX_EXISTING_SUGGESTIONS = 30;
const MAX_EXISTING_ITEMS = 40;
const MAX_TITLE_CHARS = 240;
const MAX_DETAIL_CHARS = 4_000;
const MAX_EVIDENCE_CHARS = 2_000;
const MAX_NOTE_CHARS = 240;

const LIGHTWEIGHT_MODEL_RE = /gemini.*helium|helium|flash[_-]?lite|flash|haiku|mini|nano|lite|fast/i;
const VALID_PRIORITIES = new Set<GoalSuggestionPriority>(['high', 'medium', 'low']);
const VALID_RISKS = new Set<GoalSuggestionRisk>(['routine', 'needs_human']);

const PLACEHOLDER_MEDIA_RE = /^(?:\[(?:sticker|image|photo|video|audio|voice|file|表情|图片|视频|语音|文件|动画表情)(?::[^\]]*)?\]\s*)+$/i;
const FILLER_WORDS_RE = /^(?:ok|okay|k|kk|yes|no|yep|nope|lol|haha+|thx|thanks|ty|tks|done|got it|nice|cool|good|great|wow|pls|ping|\+\d+|1+|收到|好的|好滴|好哒|好|嗯+|哦+|噢+|啊+|哈哈+|谢谢|多谢|辛苦|辛苦了|加油|赞|牛|可以|没问题|了解|明白|知道|知道了|已阅|顶|mark|ff)$/i;

function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, Math.max(0, max - 1))}…`;
}

/** Strips invisible chars, punctuation, and whitespace for rule-based deduplication. */
export function normalizeForDedup(text: string): string {
  return text
    .normalize('NFKC')
    .replace(/[\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/g, '')
    .replace(/\[(?:image|sticker|photo|video|audio|voice|file|图片|表情|视频|语音|文件)(?::[^\]]*)?\]/gi, '')
    .toLocaleLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '');
}

/** Identifies empty text, pure stickers/media placeholders, pure emoji, or ultra-short filler chatter. */
export function isNoiseText(raw: string): boolean {
  const trimmed = raw.replace(/[\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/g, '').trim();
  if (!trimmed) return true;
  if (PLACEHOLDER_MEDIA_RE.test(trimmed)) return true;
  const cleaned = trimmed.replace(/[。．.！!？?~～…、，,；;：:()（）【】[\]]+/g, '').trim();
  if (!cleaned) return true;
  if (FILLER_WORDS_RE.test(cleaned)) return true;
  const meaningful = normalizeForDedup(cleaned);
  if (!meaningful) return true;
  // Single non-meaningful token or lone digit/letter like "a", "1", "ok"
  if (meaningful.length <= 1) return true;
  return false;
}

function mergeEvidence(primary: string, extra: string): string {
  const parts: string[] = [];
  const seen = new Set<string>();
  for (const chunk of [primary, extra]) {
    const trimmed = chunk.trim();
    if (!trimmed) continue;
    for (const part of trimmed.split(/\s*;\s*/)) {
      const p = part.trim();
      if (!p || seen.has(p)) continue;
      seen.add(p);
      parts.push(p);
    }
  }
  return clip(parts.join(' ; '), MAX_EVIDENCE_CHARS);
}

/** Stage 1: zero-token exact fingerprint dedup, noise filtering, and normalized title/body merge. */
export function rulePreFilter(
  candidates: TriageCandidate[],
  existingFingerprints: Set<string>,
): {
  survivors: TriageCandidate[];
  skippedDuplicates: number;
  filteredNoise: number;
  mergedDuplicates: number;
} {
  const seenFingerprints = new Set(existingFingerprints);
  const byNormKey = new Map<string, number>();
  const survivors: TriageCandidate[] = [];
  let skippedDuplicates = 0;
  let filteredNoise = 0;
  let mergedDuplicates = 0;

  for (const cand of candidates) {
    if (seenFingerprints.has(cand.fingerprint)) {
      skippedDuplicates += 1;
      continue;
    }

    const titleText = cand.title.trim();
    const bodyText = cand.detail.trim();
    if (isNoiseText(titleText) && isNoiseText(bodyText)) {
      filteredNoise += 1;
      continue;
    }

    seenFingerprints.add(cand.fingerprint);

    const normTitle = normalizeForDedup(titleText);
    const normBody = normalizeForDedup(bodyText);
    const normKey = `${normTitle}|${normBody.slice(0, 120)}`;
    const existingIdx = normTitle ? byNormKey.get(normKey) : undefined;
    if (existingIdx !== undefined) {
      const target = survivors[existingIdx]!;
      target.evidence = mergeEvidence(target.evidence, cand.evidence);
      mergedDuplicates += 1;
      continue;
    }

    const copy: TriageCandidate = { ...cand };
    const idx = survivors.length;
    survivors.push(copy);
    if (normTitle) byNormKey.set(normKey, idx);
  }

  return { survivors, skippedDuplicates, filteredNoise, mergedDuplicates };
}

/**
 * Selects the cheapest/fastest available agent+model for triage:
 * 1) User-configured autotitle agent/model when available.
 * 2) Any available agent exposing a lightweight model (helium/flash/haiku/mini/nano/lite/fast).
 * 3) First available agent with its default model.
 */
export async function pickTriageTarget(host: TriageHost): Promise<{ agent: string; model: string | null } | null> {
  if (!host.askOnce) return null;

  const autotitle = host.getAutotitleSettings?.();
  const agents = host.listAgents ? await host.listAgents().catch(() => []) : null;
  const available = agents ? agents.filter((a) => a.available !== false) : null;

  if (autotitle?.agent) {
    if (!available || available.some((a) => a.id === autotitle.agent)) {
      return { agent: autotitle.agent, model: autotitle.model ?? null };
    }
  }

  if (!available || available.length === 0) {
    return null;
  }

  if (host.listModels) {
    for (const agent of available) {
      if (agent.capabilities?.modelSwitch === false) continue;
      const models = await host.listModels(agent.id).catch(() => []);
      const light = models.find((m) => LIGHTWEIGHT_MODEL_RE.test(`${m.id} ${m.label ?? ''}`));
      if (light) {
        return { agent: agent.id, model: light.id };
      }
    }
  }

  const lightAgent = available.find((a) => LIGHTWEIGHT_MODEL_RE.test(a.id));
  return { agent: (lightAgent ?? available[0]!).id, model: null };
}

export function buildTriagePrompt(ctx: TriageContext, candidates: TriageCandidate[]): string {
  const existingItems = ctx.items.slice(0, MAX_EXISTING_ITEMS)
    .map((i) => `- [${i.status}] ${clip(i.title, 120)}`);
  const recentSuggestions = ctx.suggestions.slice(0, MAX_EXISTING_SUGGESTIONS)
    .map((s) => `- [${s.status}] ${clip(s.title, 120)}`);
  const formattedCandidates = candidates.map((c, index) => ({
    index,
    sourceKind: c.sourceKind,
    sourceLabel: c.sourceLabel,
    title: clip(c.title, 180),
    detail: clip(c.detail, 400),
    evidence: clip(c.evidence, 200),
    priority: c.priority,
  }));

  return [
    '你是 Goal Loop 的外部信号去噪初筛器。请对照长期目标过滤无关噪音、合并本批语义重复项、并与已有 Todo/建议去重。',
    '',
    '## 长期目标',
    `Objective: ${clip(ctx.objective, 600)}`,
    ...(ctx.doneWhen ? [`Done when: ${clip(ctx.doneWhen, 400)}`] : []),
    '',
    '## 已有 Todo',
    ...(existingItems.length ? existingItems : ['（无）']),
    '',
    '## 最近 30 条已有建议',
    ...(recentSuggestions.length ? recentSuggestions : ['（无）']),
    '',
    '## 本次待筛候选（JSON）',
    JSON.stringify(formattedCandidates, null, 2),
    '',
    '## 判定规则',
    '1. keep=false：与长期目标无关的闲聊/水话、纯情绪/贴纸、或与已有 Todo/建议语义重复。',
    '2. mergeWith：同一批次内表述不同但指向同一问题/需求的其它候选 index 数组，合并到当前保留项，被合并项不要再单独输出。',
    '3. risk：涉及 UI 审美、方向/架构取舍、权限/线上/不可逆高风险操作标为 "needs_human"；常规修复/补测/小改动标为 "routine"。',
    '4. title/detail：精炼成可直接放进建议池的中文短标题与说明（英文提交标题可保留关键信息）。',
    '5. 只输出严格 JSON 对象，不要工具调用，不要多余解释：',
    '{"decisions":[{"index":0,"keep":true,"mergeWith":[2],"title":"精炼标题","detail":"精炼说明","priority":"high","risk":"routine","reason":"简短理由"}]}',
  ].join('\n');
}

function extractJsonObject(reply: string): string | null {
  const trimmed = reply.trim();
  if (!trimmed) return null;

  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)\s*```/i);
  if (fenced && fenced[1]) {
    const inner = fenced[1].trim();
    if (inner.startsWith('{') && inner.endsWith('}')) return inner;
  }

  const start = trimmed.indexOf('{');
  const end = trimmed.lastIndexOf('}');
  if (start >= 0 && end > start) {
    return trimmed.slice(start, end + 1);
  }
  return null;
}

/** Tolerant parser extracting `{ decisions: [...] }` from plain JSON or fenced code blocks. */
export function parseTriageDecisions(reply: string): TriageDecision[] | null {
  const raw = extractJsonObject(reply);
  if (!raw) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const decisionsRaw = (parsed as { decisions?: unknown }).decisions;
  if (!Array.isArray(decisionsRaw)) return null;

  const out: TriageDecision[] = [];
  for (const entry of decisionsRaw) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const obj = entry as Record<string, unknown>;
    if (typeof obj.index !== 'number' || !Number.isInteger(obj.index)) continue;
    if (typeof obj.keep !== 'boolean') continue;
    const decision: TriageDecision = { index: obj.index, keep: obj.keep };
    if (Array.isArray(obj.mergeWith)) {
      decision.mergeWith = obj.mergeWith.filter((n): n is number => typeof n === 'number' && Number.isInteger(n));
    }
    if (typeof obj.title === 'string' && obj.title.trim()) decision.title = clip(obj.title.trim(), MAX_TITLE_CHARS);
    if (typeof obj.detail === 'string' && obj.detail.trim()) decision.detail = clip(obj.detail.trim(), MAX_DETAIL_CHARS);
    if (typeof obj.priority === 'string' && VALID_PRIORITIES.has(obj.priority as GoalSuggestionPriority)) {
      decision.priority = obj.priority as GoalSuggestionPriority;
    }
    if (typeof obj.risk === 'string' && VALID_RISKS.has(obj.risk as GoalSuggestionRisk)) {
      decision.risk = obj.risk as GoalSuggestionRisk;
    }
    if (typeof obj.reason === 'string' && obj.reason.trim()) {
      decision.reason = clip(obj.reason.trim(), MAX_NOTE_CHARS);
    }
    out.push(decision);
  }
  return out;
}

function applyDecisions(
  candidates: TriageCandidate[],
  decisions: TriageDecision[],
): { accepted: TriageCandidate[]; filteredNoise: number; mergedDuplicates: number } {
  const consumed = new Set<number>();
  const accepted: TriageCandidate[] = [];
  let filteredNoise = 0;
  let mergedDuplicates = 0;

  const ordered = [
    ...decisions.filter((d) => d.keep),
    ...decisions.filter((d) => !d.keep),
  ];

  for (const decision of ordered) {
    const idx = decision.index;
    if (idx < 0 || idx >= candidates.length) continue;
    if (consumed.has(idx)) continue;
    consumed.add(idx);

    if (!decision.keep) {
      filteredNoise += 1;
      continue;
    }

    const base = candidates[idx]!;
    let evidence = base.evidence;
    if (decision.mergeWith?.length) {
      for (const mergeIdx of decision.mergeWith) {
        if (mergeIdx === idx || mergeIdx < 0 || mergeIdx >= candidates.length) continue;
        if (consumed.has(mergeIdx)) continue;
        consumed.add(mergeIdx);
        evidence = mergeEvidence(evidence, candidates[mergeIdx]!.evidence);
        mergedDuplicates += 1;
      }
    }

    accepted.push({
      ...base,
      title: decision.title ?? base.title,
      detail: decision.detail ?? base.detail,
      priority: decision.priority ?? base.priority,
      evidence,
      risk: decision.risk ?? base.risk ?? 'routine',
      ...(decision.reason ? { triageNote: decision.reason } : {}),
    });
  }

  // Never drop candidates the model silently omitted.
  for (let i = 0; i < candidates.length; i++) {
    if (!consumed.has(i)) {
      accepted.push({ ...candidates[i]! });
    }
  }

  return { accepted, filteredNoise, mergedDuplicates };
}

/**
 * Two-stage triage pipeline:
 * 1. Deterministic 0-token dedup + noise filtering.
 * 2. Cheap/fast model semantic filtering, in-batch merging, and risk routing.
 * Gracefully degrades to `rule_fallback` on any model unavailability, error, timeout, or bad JSON.
 */
export async function triageCandidates(
  candidates: TriageCandidate[],
  ctx: TriageContext,
  existingFingerprints: Set<string>,
  host: TriageHost,
  opts: { timeoutMs?: number } = {},
): Promise<TriageResult> {
  const pre = rulePreFilter(candidates, existingFingerprints);
  if (pre.survivors.length === 0) {
    return {
      accepted: [],
      skippedDuplicates: pre.skippedDuplicates,
      filteredNoise: pre.filteredNoise,
      mergedDuplicates: pre.mergedDuplicates,
      triageMode: 'skipped',
    };
  }

  if (!host.askOnce) {
    return {
      accepted: pre.survivors,
      skippedDuplicates: pre.skippedDuplicates,
      filteredNoise: pre.filteredNoise,
      mergedDuplicates: pre.mergedDuplicates,
      triageMode: 'rule_fallback',
    };
  }

  let target: { agent: string; model: string | null } | null = null;
  try {
    target = await pickTriageTarget(host);
  } catch {
    target = null;
  }
  if (!target) {
    return {
      accepted: pre.survivors,
      skippedDuplicates: pre.skippedDuplicates,
      filteredNoise: pre.filteredNoise,
      mergedDuplicates: pre.mergedDuplicates,
      triageMode: 'rule_fallback',
    };
  }

  try {
    const prompt = buildTriagePrompt(ctx, pre.survivors);
    const reply = await host.askOnce(target.agent, prompt, {
      model: target.model,
      title: 'Goal Loop Triage',
      timeoutMs: opts.timeoutMs ?? TRIAGE_TIMEOUT_MS,
      recordPrompt: false,
    });
    const decisions = parseTriageDecisions(reply);
    if (!decisions || (decisions.length === 0 && pre.survivors.length > 0)) {
      return {
        accepted: pre.survivors,
        skippedDuplicates: pre.skippedDuplicates,
        filteredNoise: pre.filteredNoise,
        mergedDuplicates: pre.mergedDuplicates,
        triageMode: 'rule_fallback',
      };
    }

    const applied = applyDecisions(pre.survivors, decisions);
    return {
      accepted: applied.accepted,
      skippedDuplicates: pre.skippedDuplicates,
      filteredNoise: pre.filteredNoise + applied.filteredNoise,
      mergedDuplicates: pre.mergedDuplicates + applied.mergedDuplicates,
      triageMode: 'model',
    };
  } catch {
    return {
      accepted: pre.survivors,
      skippedDuplicates: pre.skippedDuplicates,
      filteredNoise: pre.filteredNoise,
      mergedDuplicates: pre.mergedDuplicates,
      triageMode: 'rule_fallback',
    };
  }
}
