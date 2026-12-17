/**
 * Names shared by generated branches, worktree directories, scratch folders and automatic titles.
 * Pure functions only: callers decide which source has priority and where the result is used.
 */

/** The eight work categories used across branches and directories. */
export const WORK_CATEGORIES = ['feat', 'fix', 'refactor', 'perf', 'test', 'docs', 'chore', 'automation'] as const;
export type WorkCategory = (typeof WORK_CATEGORIES)[number];

/** Longest semantic part of a branch name. */
export const MAX_BRANCH_SLUG = 40;

const CATEGORY_SET = new Set<string>(WORK_CATEGORIES);
const AUTOMATION_MARKER = /\[Automation\]/gi;

export function isWorkCategory(value: unknown): value is WorkCategory {
  return typeof value === 'string' && CATEGORY_SET.has(value);
}

/** A leading `<category>/` when it is one of the eight supported categories. */
export function explicitWorkCategory(text: unknown): WorkCategory | null {
  const split = splitExplicitCategory(text);
  return split?.category ?? null;
}

/** Splits a leading `<category>/<rest>` off the text. */
export function splitExplicitCategory(text: unknown): { category: WorkCategory; rest: string } | null {
  if (typeof text !== 'string') return null;
  const value = text.replace(AUTOMATION_MARKER, ' ').trim();
  const match = /^([a-z]+)\/(.+)$/i.exec(value);
  if (!match || !isWorkCategory(match[1].toLowerCase())) return null;
  return { category: match[1].toLowerCase() as WorkCategory, rest: match[2] };
}

/**
 * Turns a title, tag or task text into the ASCII kebab-case part of a name. Text with no ASCII
 * letters or digits (for example a Chinese title) yields an empty string so the caller can keep
 * the short-id placeholder until an English name is available.
 */
export function slugifyBranchName(text: string): string {
  let value = String(text ?? '').normalize('NFKD').replace(AUTOMATION_MARKER, ' ');
  // Decorative labels carry no meaning for the branch: "# 任务卡 1:", "[调研]", "Re:".
  for (let i = 0; i < 3; i++) {
    const next = value
      .replace(/^\s*calli\//i, '')
      .replace(/^\s*#\s*(?:任务卡|task(?:\s+card)?)\s*\d+\s*[:：\-–—]?\s*/i, '')
      .replace(/^\s*\[[^\]]{1,30}\]\s*/, '')
      .replace(/^\s*(?:re|fw|fwd)\s*:\s*/i, '');
    if (next === value) break;
    value = next;
  }
  value = value
    .replace(/[̀-ͯ]/g, '')
    .replace(/&/g, ' and ')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase();
  let slug = value.replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  if (slug.length > MAX_BRANCH_SLUG) {
    slug = slug.slice(0, MAX_BRANCH_SLUG);
    const lastWord = slug.lastIndexOf('-');
    if (lastWord >= 32) slug = slug.slice(0, lastWord);
    slug = slug.replace(/-+$/g, '');
  }
  // The character whitelist already excludes these; keep the ref-format rules explicit.
  if (!slug || slug === '.' || slug === '..' || slug.includes('..') || slug.includes('@{') || slug.endsWith('.lock')) return '';
  return slug;
}

/** The first candidate that contains an ASCII slug, so a Chinese tag does not hide an English task. */
export function firstBranchSlug(...candidates: unknown[]): string {
  for (const candidate of candidates) {
    if (typeof candidate !== 'string') continue;
    const slug = slugifyBranchName(candidate);
    if (slug) return slug;
  }
  return '';
}

/** The first usable slug, with an explicit category prefix removed so it is not duplicated. */
export function firstWorkSlug(...candidates: unknown[]): string {
  for (const candidate of candidates) {
    if (typeof candidate !== 'string') continue;
    const explicit = splitExplicitCategory(candidate);
    const slug = slugifyBranchName(explicit ? explicit.rest : candidate);
    if (slug) return slug;
  }
  return '';
}

interface CategoryContext {
  branchName?: unknown;
  forkTag?: unknown;
  title?: unknown;
  firstMessage?: unknown;
  text?: unknown;
  name?: unknown;
  task?: unknown;
  scheduled?: boolean;
  schedule?: unknown;
  proactive?: boolean;
  automation?: boolean;
  purpose?: unknown;
  source?: unknown;
  category?: unknown;
  kind?: unknown;
}

const TEXT_FIELDS = ['branchName', 'forkTag', 'title', 'firstMessage', 'text', 'name', 'task'] as const;

// English alternatives require a non-letter before the stem, so "prefix" is not a fix task.
const KEYWORDS: Array<[WorkCategory, RegExp]> = [
  ['fix', /修复|修好|报错|故障|崩溃|异常|错位|裁切|漏回|(?:^|[^a-z])(?:fix|bug|bugfix|hotfix)/i],
  ['refactor', /重构|整理|清理|拆解|(?:^|[^a-z])(?:refactor|cleanup)/i],
  ['perf', /性能|提速|延迟|耗时|压降|(?:^|[^a-z])(?:perf|latency|speedup)/i],
  ['test', /测试|单测|回归|覆盖率|(?:^|[^a-z])(?:test|spec|e2e)/i],
  ['docs', /文档|方案|说明|周报|炼化|(?:^|[^a-z])(?:docs?|readme|rfc)/i],
  ['automation', /定时|巡检|自动|日报|(?:^|[^a-z])(?:cron|daily|automation|schedule)/i],
  ['feat', /新增|支持|实现|功能|接入|升级|(?:^|[^a-z])(?:feat|feature|add)/i],
];

function contextOf(input: unknown): CategoryContext | null {
  return input && typeof input === 'object' && !Array.isArray(input) ? input as CategoryContext : null;
}

/**
 * Infers a category without applying the chore fallback. Explicit prefixes win, then automation
 * sources, then the keyword rules in their documented priority order.
 */
export function inferWorkCategory(...inputs: unknown[]): WorkCategory | null {
  const texts: string[] = [];
  const explicit: WorkCategory[] = [];
  let scheduled = false;
  let proactive = false;
  let automation = false;
  for (const input of inputs) {
    const context = contextOf(input);
    if (context) {
      for (const field of TEXT_FIELDS) {
        const value = context[field];
        if (typeof value === 'string') texts.push(value);
      }
      if (isWorkCategory(context.category)) explicit.push(context.category);
      scheduled ||= context.scheduled === true || Boolean(context.schedule)
        || context.source === 'schedule' || context.source === 'scheduled' || context.source === 'scheduler';
      proactive ||= context.proactive === true || context.source === 'proactive'
        || context.kind === 'proactive' || context.kind === 'sandbox';
      automation ||= context.automation === true || context.purpose === 'automation' || context.source === 'automation';
    } else if (typeof input === 'string') {
      const source = input.trim().toLowerCase();
      if (source === 'proactive' || source === 'sandbox') proactive = true;
      else if (source === 'scheduled' || source === 'schedule' || source === 'cron') scheduled = true;
      else texts.push(input);
    }
  }

  // 1. An explicit category on any naming input wins over the source and keyword rules.
  if (explicit.length) return explicit[0];
  for (const text of texts) {
    const explicit = explicitWorkCategory(text);
    if (explicit) return explicit;
  }
  // 2. Scheduled runs, proactive sandboxes and the visible automation marker are automation.
  if (scheduled || proactive || automation || texts.some(text => /^\s*\[Automation\]/i.test(text))) return 'automation';
  // 3. Keyword heuristics, in the same order as the shared category convention.
  const joined = texts.join('\n');
  for (const [category, pattern] of KEYWORDS) if (pattern.test(joined)) return category;
  return null;
}

/** Classifies generated work; anything with no usable signal is chore. */
export function classifyWorkCategory(...inputs: unknown[]): WorkCategory {
  return inferWorkCategory(...inputs) ?? 'chore';
}

/** Adds the visible automation marker exactly once, removing markers already present in the text. */
export function formatAutomationTitle(base: string): string {
  const text = String(base ?? '').replace(AUTOMATION_MARKER, ' ').replace(/\s+/g, ' ').trim();
  return text ? `[Automation] ${text}` : '[Automation]';
}
