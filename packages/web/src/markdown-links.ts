import type { Root, Content, PhrasingContent } from 'mdast';

/**
 * Punctuation that closes a URL in prose but never belongs to one: full-width marks (this
 * remark-gfm swallows whole Chinese sentences into literal autolinks) and the ASCII tail.
 */
// Full-width punctuation as escapes, so the source itself stays free of interface text.
const CJK_STOP = '\uff08\uff09\uff3b\uff3d\u3010\u3011\u300a\u300b\u3008\u3009\u300c\u300d\u300e\u300f'
  + '\uff1a\uff0c\u3002\uff1b\uff01\uff1f\u3001\u00b7\u2026\u2014\uff5e\u201c\u201d\u2018\u2019';
const TRAILING_JUNK = new Set([...'.,;:!?<>']);
const CLOSE_TO_OPEN: Record<string, string> = { ')': '(', ']': '[', '}': '{' };
const OPEN_BRACKETS = new Set(['(', '[', '{']);

function hasMoreCloses(text: string, close: string, open: string): boolean {
  let balance = 0;
  for (const ch of text) {
    if (ch === open) balance += 1;
    else if (ch === close) balance -= 1;
  }
  return balance < 0;
}

type TextNode = Extract<PhrasingContent, { type: 'text' }>;

const asText = (node: PhrasingContent): TextNode | null => (node.type === 'text' ? (node as TextNode) : null);
const firstStop = (value: string) => {
  let at = value.length;
  for (const mark of CJK_STOP) {
    const i = value.indexOf(mark);
    if (i >= 0 && i < at) at = i;
  }
  return at;
};

/** The URL with the prose junk autolinking added cut off, plus the junk itself. */
export function splitAddress(value: string): [string, string] {
  let kept = value;
  // Emphasis markers and full-width punctuation are never part of an address here.
  const star = kept.indexOf('*');
  if (star > 0) kept = kept.slice(0, star);
  const stop = firstStop(kept);
  if (stop > 0 && stop < kept.length) kept = kept.slice(0, stop);
  while (kept.length > 1) {
    const last = kept[kept.length - 1]!;
    const open = CLOSE_TO_OPEN[last];
    if (TRAILING_JUNK.has(last) || OPEN_BRACKETS.has(last) || (open && hasMoreCloses(kept, last, open))) {
      kept = kept.slice(0, -1);
      continue;
    }
    break;
  }
  return [kept, value.slice(kept.length)];
}

export interface TextPart {
  kind: 'text' | 'url';
  value: string;
}

// Match ASCII HTTP(S) addresses only; stop at whitespace, delimiters, and non-ASCII prose (CJK, full-width marks, emoji).
const PLAIN_URL = /(?<![A-Za-z0-9])https?:\/\/[^\s<>"'`\u0080-\uffff]+/gi;

function isValidHttpUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return (parsed.protocol === 'http:' || parsed.protocol === 'https:') && Boolean(parsed.hostname);
  } catch {
    return false;
  }
}

/**
 * Splits plain text into literal segments and safe HTTP(S) URLs using the same tail-trimming
 * rules as markdown autolinks, without interpreting any markdown syntax.
 */
export function splitPlainUrls(text: string): TextPart[] {
  if (!text) return [];
  if (!/https?:\/\//i.test(text)) return [{ kind: 'text', value: text }];
  const parts: TextPart[] = [];
  let at = 0;
  for (const match of text.matchAll(PLAIN_URL)) {
    const start = match.index!;
    const [kept] = splitAddress(match[0]);
    if (!isValidHttpUrl(kept)) continue;
    if (start > at) parts.push({ kind: 'text', value: text.slice(at, start) });
    parts.push({ kind: 'url', value: kept });
    at = start + kept.length;
  }
  if (parts.length === 0) return [{ kind: 'text', value: text }];
  if (at < text.length) parts.push({ kind: 'text', value: text.slice(at) });
  return parts;
}

/**
 * GFM's literal autolinks swallow what follows a URL: markdown emphasis markers, CJK
 * punctuation, even whole Chinese sentences end up percent-encoded inside the link,
 * leaving broken addresses and visible `**` markers in the text. This trims that junk
 * off and hands it back to the paragraph, so an emphasised address followed by CJK
 * punctuation renders as a bold link plus plain text.
 */
export function trimAutolinkJunk() {
  return (tree: Root, file: { toString(): string }) => {
    walk(tree, String(file));
  };
}

function walk(node: Content | Root, source: string) {
  const children = 'children' in node ? (node.children as Content[]) : undefined;
  if (!children) return;
  const next: Content[] = [];
  for (let i = 0; i < children.length; i++) {
    const child = children[i];
    walk(child, source);
    if (child.type === 'link' && child.children.length === 1) {
      const text = asText(child.children[0]);
      const start = child.position?.start.offset;
      const end = child.position?.end.offset;
      // Only bare GFM URLs may have swallowed prose; explicit links have their own boundaries.
      const raw = start !== undefined && end !== undefined ? source.slice(start, end) : '';
      if (text && /^(?:https?:\/\/|www\.)/i.test(raw) && raw === text.value) {
        const [kept, junk] = splitAddress(text.value);
        if (kept !== text.value) {
          child.url = /^www\./i.test(kept) ? `http://${kept}` : kept;
          text.value = kept;
          // `**address**（…）` lost its closing markers to the autolink: pair them up again
          // as real emphasis instead of leaving literal `**` in the text.
          const before = next.length ? asText(next[next.length - 1] as PhrasingContent) : null;
          const after = junk.startsWith('**') && before && before.value.endsWith('**');
          if (after) {
            before.value = before.value.slice(0, -2);
            next[next.length - 1] = before;
            next.push({ type: 'strong', children: [child] } as Content);
            next.push({ type: 'text', value: junk.slice(2) });
            continue;
          }
          next.push(child);
          if (junk) next.push({ type: 'text', value: junk });
          continue;
        }
      }
    }
    next.push(child);
  }
  (node as { children: Content[] }).children = next;
}

/**
 * What a message needs to know to turn its mentions of other threads into jump links: the threads
 * the person can navigate to, by id and by exact title. Titles repeat (the autotitle scratch
 * threads for one), so a title alone is never enough — the parenthesised id prefix must agree with
 * the same thread.
 */
export interface ThreadLinkIndex {
  titles: Map<string, { id: string; title: string }[]>;
  ids: Map<string, { id: string; title: string }>;
}

export function threadLinkIndex(threads: Array<{ id: string; title: string }>): ThreadLinkIndex {
  const index: ThreadLinkIndex = { titles: new Map(), ids: new Map() };
  for (const thread of threads) {
    if (!thread.id || !thread.title) continue;
    const known = { id: thread.id.toLowerCase(), title: thread.title };
    index.ids.set(known.id, known);
    const titled = index.titles.get(thread.title);
    if (titled) titled.push(known);
    else index.titles.set(thread.title, [known]);
  }
  return index;
}

/** A title in corner brackets with a short id in parentheses after it, as the assistant writes it. */
const TITLE_REF = /「([^」]{1,200}?)」[（(]([0-9a-fA-F]{6,36})[）)]/g;
/** A whole thread id in prose, as the daemon's own protocol messages quote them. */
const WHOLE_ID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;

function threadLink(index: ThreadLinkIndex, id: string, label: string): PhrasingContent {
  const thread = index.ids.get(id);
  return { type: 'link', url: `thread://${id}`, title: thread?.title, children: [{ type: 'text', value: label }] };
}

/** Splits one text node into text and jump links for every thread mention it carries. */
function linkMentions(value: string, index: ThreadLinkIndex): PhrasingContent[] | null {
  const found: Array<{ at: number; end: number; node: PhrasingContent }> = [];
  for (const match of value.matchAll(TITLE_REF)) {
    // The title must belong to a thread whose id also starts with the quoted prefix; anything
    // else (a document, a PR) keeps its plain text.
    const ref = match[2]!.toLowerCase();
    const candidates = (index.titles.get(match[1]!) ?? []).filter(thread => thread.id.startsWith(ref));
    if (candidates.length === 1) found.push({ at: match.index!, end: match.index! + match[0].length, node: threadLink(index, candidates[0]!.id, match[0]) });
  }
  for (const match of value.matchAll(WHOLE_ID)) {
    const id = match[0].toLowerCase();
    if (index.ids.has(id)) found.push({ at: match.index!, end: match.index! + match[0].length, node: threadLink(index, id, match[0]) });
  }
  return found.length ? cutAt(value, found) : null;
}

/** One text node cut at the places found in it, each place's own node between the cuts. */
function cutAt(value: string, found: Array<{ at: number; end: number; node: PhrasingContent }>): PhrasingContent[] | null {
  found.sort((a, b) => a.at - b.at);
  const out: PhrasingContent[] = [];
  let at = 0;
  for (const item of found) {
    if (item.at < at) continue; // inside an earlier match: that one stands
    if (item.at > at) out.push({ type: 'text', value: value.slice(at, item.at) });
    out.push(item.node);
    at = item.end;
  }
  if (at < value.length) out.push({ type: 'text', value: value.slice(at) });
  return out;
}

/**
 * Rewrites the plain text of an answer wherever `replace` finds something in it. The words of a
 * link are left alone, since they already go somewhere, and code is not prose: neither is looked at.
 */
function textLinks(replace: (value: string) => PhrasingContent[] | null) {
  const descend = (node: Content | Root) => {
    const children = 'children' in node ? (node.children as Content[]) : undefined;
    if (!children) return;
    for (const child of children) {
      if (child.type === 'link' || child.type === 'linkReference') continue;
      descend(child);
    }
    const next: Content[] = [];
    let changed = false;
    for (const child of children) {
      if (child.type === 'text') {
        const replaced = replace(child.value);
        if (replaced) { next.push(...(replaced as Content[])); changed = true; continue; }
      }
      next.push(child);
    }
    if (changed) (node as { children: Content[] }).children = next;
  };
  return () => (tree: Root) => {
    descend(tree);
  };
}

/**
 * Turns plain mentions of other threads into jump links: a corner-bracketed title with an id
 * prefix where both name the same thread, and a whole id the daemon is known to have.
 */
export function threadMentions(index: ThreadLinkIndex) {
  return textLinks((value) => linkMentions(value, index));
}

/**
 * An absolute path to a file, written straight into a sentence as agents cite what they read or
 * changed: its folders from the root, then a name with its extension, then the place in it when
 * one is written (`:12`, `:12:5`, `#L12-L20`). The slash has to start a word, so it cannot be
 * the rest of an address (`scheme://host/a/b.md`), of a relative path or of a word. A folder, a
 * route such as `/api/threads` and a name without an extension are left as they are written.
 */
const SEGMENT = String.raw`[\w.\-+@]+`;
const BARE_PATH = new RegExp(
  String.raw`(^|[^\w./@+\-~:\\])(/` + SEGMENT + String.raw`(?:/` + SEGMENT + String.raw`)+\.[A-Za-z0-9]{1,12}(?::\d+(?::\d+)?|#L\d+(?:-L?\d+)?)?)(?![\w\/-]|\.\w)`,
  'g',
);

/** Splits one text node into text and file links for every bare path it carries. */
function linkPaths(value: string): PhrasingContent[] | null {
  const found: Array<{ at: number; end: number; node: PhrasingContent }> = [];
  for (const match of value.matchAll(BARE_PATH)) {
    const path = match[2]!;
    const at = match.index! + match[1]!.length;
    found.push({ at, end: at + path.length, node: { type: 'link', url: path, children: [{ type: 'text', value: path }] } });
  }
  return found.length ? cutAt(value, found) : null;
}

/** Turns the paths an answer writes out into links, which open the file where they point. */
export function pathLinks() {
  return textLinks(linkPaths);
}
