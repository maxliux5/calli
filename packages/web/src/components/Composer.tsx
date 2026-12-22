import { attachedReferences, recoverNoteReferences, replaceAutomaticReference, sameReferencedMessage, referencePreview, mergeReferences, withReferences, type ContextReference, type ReferenceAction } from '../context-references';
import { parseReferenceDraft } from '../reference-drafts';
import { ReferenceChips, ReferencePicker, type ReferenceSource } from './ContextReferences';
import { useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState, useSyncExternalStore, type ClipboardEvent, type CSSProperties, type DragEvent, type KeyboardEvent, type PointerEvent as ReactPointerEvent, type ReactNode, type RefObject } from 'react';
import { flushSync } from 'react-dom';
import { ApiError, MAX_QUEUED, type AgentMention, type ModelQueue, type OutgoingImage, type QueuedMessage, type SlashCommand } from '../api';
import { commandArgHint, commandDraft, searchCommands, slashQuery, type HubAction, type MenuRow } from '../commands';
import { useIsNarrow, useIsTouch } from '../hooks';
import { DRAFTS_KEY, hasDraftContent, readDrafts, storedDraftKeys, writeDraft, type Sending } from '../drafts';
import { isOptimisticThreadId } from '../optimistic';
import { sizeLabel } from '../files';
import { mentionAt } from '../mentions';
import { MAX_IMAGES, prepareImage, restoreImage, type PreparedImage } from '../images';
import { channelRows, noteImageKey, noteImageLabel, withNotes, type Note, type NoteSource } from '../timeline';
import { pastedQuote } from '../clipboard';
import { usePendingReferences, useReferencePaste } from '../reference-input';
import { Popover } from './Popover';
import { ComposerMenu, goalMenuActions, type GoalAction, type GoalCapability, type WritingMode } from './ComposerMenu';
import { useThreadDefaultDelegate, type PersistentDelegateTarget } from './useThreadDefaultDelegate';
import { GoalCard } from './GoalCard';
import { Lightbox } from './Lightbox';
import { NoteImageThumb, type NoteImageLoaders } from './NoteImageThumb';
import { VideoPreview } from './VideoPreview';
import { isPlayable, isSupportedVideo, MAX_UPLOADS, MAX_VIDEOS, prepareFile, prepareVideo, type PreparedVideo } from '../videos';
import {
  IconArchive,
  IconAgents,
  AgentMark,
  IconClose,
  IconCheck,
  IconChevron,
  IconComputer,
  IconCopy,
  IconCube,
  IconEdit,
  IconFolder,
  IconFork,
  IconHand,
  IconHelp,
  IconImport,
  IconInfo,
  IconList,
  IconPaperclip,
  IconPen,
  IconFile,
  IconImage,
  IconPlay,
  IconPin,
  IconPlus,
  IconRefresh,
  IconSend,
  IconSearch,
  IconShield,
  IconSlash,
  IconSparkle,
  IconStop,
  IconTarget,
} from './icons';
import { t } from '../i18n';

/** A passage noted for the next message. The id ties it to its highlight in the conversation. */
export interface DraftNote extends Note {
  id: string;
  /** Draft-local PreparedImage ids bound to this note. */
  attachedImageIds?: string[];
  /** Newly attached images carried in from SelectionMenu until Composer merges them into Draft.images. */
  pendingImages?: PreparedImage[];
}

/** What is left unsent in a box: the words, noted passages and pictures. */
interface Draft {
  mentions?: AgentMention[];
  references?: ContextReference[];
  text: string;
  notes: DraftNote[];
  images: PreparedImage[];
  videos?: PreparedVideo[];
  /** The message is on its way out. See `StoredDraft.sending`. */
  sending?: Sending;
  /** A newly prepared handover should put the cursor in its input. */
  focus?: boolean;
}

/** Merges a note (with any images carried from SelectionMenu) into the draft's notes and image list. */
export function addNoteWithImages(
  currentNotes: readonly DraftNote[],
  currentImages: readonly PreparedImage[],
  incoming: DraftNote,
  maxImages = MAX_IMAGES,
  preparingCount = 0,
): {
  notes: DraftNote[];
  images: PreparedImage[];
  addedNote: boolean;
  droppedCount: number;
  rejectedUrls: string[];
} {
  const { pendingImages, ...clean } = incoming;
  const dupImage = clean.image && !clean.comment.trim()
    && currentNotes.some((existing) => existing.image && !existing.comment.trim() && noteImageKey(existing.image) === noteImageKey(clean.image!));
  if (dupImage || currentNotes.some((existing) => existing.id === clean.id)) {
    return {
      notes: [...currentNotes],
      images: [...currentImages],
      addedNote: false,
      droppedCount: 0,
      rejectedUrls: (pendingImages ?? []).filter((img) => !currentImages.some((cur) => cur.id === img.id)).map((img) => img.previewUrl),
    };
  }
  const existingIds = new Set(currentImages.map((img) => img.id));
  const incomingPending = (pendingImages ?? []).filter((img) => !existingIds.has(img.id));
  const room = Math.max(0, maxImages - currentImages.length - preparingCount);
  const accepted = incomingPending.slice(0, room);
  const dropped = incomingPending.slice(room);
  const alreadyBound = (pendingImages ?? []).filter((img) => existingIds.has(img.id)).map((img) => img.id);
  const boundIds = [...new Set([...(clean.attachedImageIds ?? []), ...alreadyBound, ...accepted.map((img) => img.id)])];
  const nextNote: DraftNote = {
    ...clean,
    ...(boundIds.length ? { attachedImageIds: boundIds } : {}),
  };
  return {
    notes: [...currentNotes, nextNote],
    images: accepted.length ? [...currentImages, ...accepted] : [...currentImages],
    addedNote: true,
    droppedCount: dropped.length,
    rejectedUrls: dropped.map((img) => img.previewUrl),
  };
}

/** Removes an image from Draft.images and strips its binding from every DraftNote. */
export function removeDraftImage(
  notes: readonly DraftNote[],
  images: readonly PreparedImage[],
  imageId: string,
): { notes: DraftNote[]; images: PreparedImage[]; removed: PreparedImage | undefined } {
  const removed = images.find((img) => img.id === imageId);
  const nextImages = images.filter((img) => img.id !== imageId);
  const nextNotes = notes.map((note) => {
    if (!note.attachedImageIds?.includes(imageId)) return note;
    const filtered = note.attachedImageIds.filter((id) => id !== imageId);
    if (filtered.length) return { ...note, attachedImageIds: filtered };
    const { attachedImageIds: _dropped, ...rest } = note;
    return rest;
  });
  return { notes: nextNotes, images: nextImages, removed };
}

/** Removes a DraftNote and any images that were bound solely to that note. */
export function removeDraftNote(
  notes: readonly DraftNote[],
  images: readonly PreparedImage[],
  targetNoteId: string,
): { notes: DraftNote[]; images: PreparedImage[]; removedImages: PreparedImage[] } {
  const target = notes.find((note) => note.id === targetNoteId);
  const nextNotes = notes.filter((note) => note.id !== targetNoteId);
  const boundToTarget = new Set(target?.attachedImageIds ?? []);
  if (boundToTarget.size === 0) {
    return { notes: nextNotes, images: [...images], removedImages: [] };
  }
  const stillBound = new Set(nextNotes.flatMap((note) => note.attachedImageIds ?? []));
  const toRemove = new Set([...boundToTarget].filter((id) => !stillBound.has(id)));
  if (toRemove.size === 0) {
    return { notes: nextNotes, images: [...images], removedImages: [] };
  }
  return {
    notes: nextNotes,
    images: images.filter((img) => !toRemove.has(img.id)),
    removedImages: images.filter((img) => toRemove.has(img.id)),
  };
}

/** Computes 1-based attachedImages indices against the final outgoing Draft.images order. */
export function resolveDraftNotesForSend(
  notes: readonly DraftNote[],
  images: readonly PreparedImage[],
): Note[] {
  const indexById = new Map<string, number>();
  images.forEach((img, idx) => indexById.set(img.id, idx + 1));
  return notes.map((note) => {
    const { id: _id, attachedImageIds, pendingImages: _pending, attachedImages: _stale, ...rest } = note;
    const attachedImages = [...new Set(
      (attachedImageIds ?? [])
        .map((imgId) => indexById.get(imgId))
        .filter((n): n is number => n !== undefined),
    )].sort((a, b) => a - b);
    return {
      ...rest,
      ...(attachedImages.length ? { attachedImages } : {}),
    };
  });
}

/** A box's content as the one text it is sent as: the notes, numbered, then the words. */
const asMessage = (text: string, notes: DraftNote[], references: ContextReference[] = [], images: PreparedImage[] = []) =>
  withNotes(resolveDraftNotesForSend(notes, images), withReferences(attachedReferences(references, notes), text));

/** How long a send may take before the button says it is still going. */
const SLOW_SEND_MS = 400;
/** How far a finger can drift and still count as tapping the mobile send button. */
const SEND_TAP_SLOP = 12;
/** Mobile browsers may deliver the compatibility click after pointerup; keep it from sending twice. */
const SEND_CLICK_SUPPRESS_MS = 500;
/** Safety timeout if a mobile IME commits silently on blur without firing compositionend. */
const IME_FALLBACK_MS = 120;
const SUPPORTS_FIELD_SIZING = typeof CSS !== 'undefined' && typeof CSS.supports === 'function' && CSS.supports('field-sizing', 'content');

/** Safari may report composition as ended on the Enter keydown that still belongs to the IME. */
export const isImeComposing = (event: Pick<KeyboardEvent<HTMLElement>, 'nativeEvent'>): boolean =>
  event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229;

export interface NoteEditSession {
  id: string | null;
  comment: string;
  canceled: boolean;
  composing: boolean;
}

export const EMPTY_NOTE_EDIT: NoteEditSession = { id: null, comment: '', canceled: false, composing: false };

export function applyNoteComment<T extends Pick<DraftNote, 'id' | 'comment'>>(
  notes: readonly T[],
  id: string,
  rawComment: string,
): { notes: T[]; changed: boolean } {
  const trimmed = rawComment.trim();
  const target = notes.find((value) => value.id === id);
  if (!target || target.comment === trimmed) return { notes: [...notes], changed: false };
  return {
    notes: notes.map((value) => (value.id === id ? { ...value, comment: trimmed } : value)),
    changed: true,
  };
}

export function beginNoteEdit<T extends Pick<DraftNote, 'id' | 'comment'>>(
  notes: readonly T[],
  session: NoteEditSession,
  targetId: string,
): { notes: T[]; changed: boolean; session: NoteEditSession } {
  const committed = session.id && session.id !== targetId
    ? applyNoteComment(notes, session.id, session.comment)
    : { notes: [...notes], changed: false };
  const target = committed.notes.find((value) => value.id === targetId);
  if (!target) return { ...committed, session: EMPTY_NOTE_EDIT };
  return {
    ...committed,
    session: { id: target.id, comment: target.comment, canceled: false, composing: false },
  };
}

export function commitNoteEditSession<T extends Pick<DraftNote, 'id' | 'comment'>>(
  notes: readonly T[],
  session: NoteEditSession,
  targetId?: string,
): { notes: T[]; changed: boolean; session: NoteEditSession } {
  if (!session.id || (targetId !== undefined && session.id !== targetId)) {
    return { notes: [...notes], changed: false, session };
  }
  if (session.canceled) {
    return { notes: [...notes], changed: false, session: EMPTY_NOTE_EDIT };
  }
  const applied = applyNoteComment(notes, session.id, session.comment);
  return { ...applied, session: EMPTY_NOTE_EDIT };
}

export function cancelNoteEditSession(session: NoteEditSession): NoteEditSession {
  return session.id ? { id: null, comment: '', canceled: true, composing: false } : EMPTY_NOTE_EDIT;
}

export function classifyNoteEditKey(
  event: Pick<KeyboardEvent<HTMLElement>, 'key' | 'nativeEvent'>,
  composing: boolean,
): 'commit' | 'cancel' | 'ignore' {
  if (composing || isImeComposing(event)) return 'ignore';
  if (event.key === 'Enter') return 'commit';
  if (event.key === 'Escape') return 'cancel';
  return 'ignore';
}

/**
 * While the thread's own agent is out of plan, bringing one other local instance in with @ hands it
 * the thread instead of asking the stranded agent to send it work.
 */
export function takeoverMention(mentions: AgentMention[], exhausted: boolean, current?: string): AgentMention | null {
  const [only] = mentions;
  return exhausted && mentions.length === 1 && only.kind === 'agent' && !only.host && only.id !== current ? only : null;
}

let noteSeq = 0;
const noteId = () => `note-${Date.now()}-${++noteSeq}`;

/**
 * Unsent drafts by thread, so what is typed in one thread stays there: switching away keeps it,
 * switching back brings it back, and another thread starts with its own. Words and notes are also
 * kept on the device and outlast a reload; pictures only last as long as the page.
 */
const drafts = new Map<string, Draft>();
const draftListeners = new Set<() => void>();
/** Live presence reported by mounted composers so the list updates before the storage debounce. */
const liveDrafts = new Map<symbol, { key: string; present: boolean }>();
let cachedDraftKeys: ReadonlySet<string> | null = null;

const storage = (): Storage | null => {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
};

function computeDraftKeys(): ReadonlySet<string> {
  const keys = new Set<string>();
  const store = storage();
  if (store) {
    for (const key of storedDraftKeys(store)) keys.add(key);
  }
  for (const [key, draft] of drafts) {
    if (hasDraftContent(draft)) keys.add(key);
  }
  const liveByKey = new Map<string, boolean>();
  for (const { key, present } of liveDrafts.values()) {
    liveByKey.set(key, (liveByKey.get(key) ?? false) || present);
  }
  for (const [key, present] of liveByKey) {
    if (present) keys.add(key);
    else keys.delete(key);
  }
  return keys;
}

function setsEqual(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a.size !== b.size) return false;
  for (const item of a) if (!b.has(item)) return false;
  return true;
}

function notifyDraftKeys(): void {
  const next = computeDraftKeys();
  if (cachedDraftKeys && setsEqual(cachedDraftKeys, next)) return;
  cachedDraftKeys = next;
  for (const listener of draftListeners) listener();
}

function getDraftKeysSnapshot(): ReadonlySet<string> {
  if (!cachedDraftKeys) cachedDraftKeys = computeDraftKeys();
  return cachedDraftKeys;
}

/** Reactive set of composer draft keys that currently hold unsent content. */
export function useDraftKeys(): ReadonlySet<string> {
  return useSyncExternalStore(
    (listener) => {
      draftListeners.add(listener);
      const onStorage = (event: StorageEvent) => {
        if (event.key === null || event.key === DRAFTS_KEY) notifyDraftKeys();
      };
      if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
        window.addEventListener('storage', onStorage);
      }
      return () => {
        draftListeners.delete(listener);
        if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
          window.removeEventListener('storage', onStorage);
        }
      };
    },
    getDraftKeysSnapshot,
    getDraftKeysSnapshot,
  );
}

function loadDraft(key: string): Draft | undefined {
  const inMemory = drafts.get(key);
  if (inMemory) return inMemory;
  const store = storage();
  const stored = store ? readDrafts(store)[key] : undefined;
  if (!stored) return undefined;
  const recovered = recoverNoteReferences(stored.notes, stored.references ?? []);
  return { text: stored.text, references: recovered.references, mentions: stored.mentions, notes: recovered.notes.map(n => ({ ...n, id: noteId() })), images: [], sending: stored.sending };
}

function keepDraft(key: string, draft: Draft | null): void {
  if (hasDraftContent(draft) && draft) drafts.set(key, draft);
  else drafts.delete(key);
  const store = storage();
  if (store) writeDraft(store, key, draft);
  notifyDraftKeys();
}

/** Restore metadata as visible attachments, including permissions owned by a quoted note. */
function messageDraft(text: string): Pick<Draft, 'text' | 'notes' | 'references'> {
  const draft = parseReferenceDraft(text);
  return { ...draft, notes: draft.notes.map(note => ({ ...note, id: noteId() })) };
}

/** Seeds a newly created thread before the composer opens it, including an immediate durable copy. */
export function prefillComposerDraft(key: string, text: string): void {
  keepDraft(key, { ...messageDraft(text), images: [], focus: true });
}

/** Workspace navigation replaces only its own visible source, before a composer can mount or reload. */
export function replaceAutomaticComposerReference(key: string, source: ContextReference | null): void {
  const saved = loadDraft(key) ?? { text: '', notes: [], images: [] };
  keepDraft(key, { ...saved, references: replaceAutomaticReference(saved.references ?? [], source) });
}

/** How long typing pauses before the draft is written down. */
const SAVE_DELAY_MS = 400;

interface Props {
  referenceSource?: ReferenceSource;
  reference?: ReferenceAction | null;
  onReferenceConsumed?: (id?: string) => void;
  /**
   * Whose draft the box holds: a thread's id, or one key for the new thread being started. Without
   * one the box keeps nothing once it is gone, as for a side chat, which is new each time.
   */
  draftKey?: string;
  /** Reusing a new-thread key for a different source invalidates old clipboard and picker work. */
  draftGeneration?: number;
  running: boolean;
  disabled?: boolean;
  /** Disables submission without blocking typing (e.g. while draft model preferences are loading). */
  sendDisabled?: boolean;
  /** Allows sending with an empty text box (e.g. handoff continuation without an extra note). */
  allowEmptySend?: boolean;
  /** Custom accessible label and tooltip for the send button. */
  sendLabel?: (hasContent: boolean) => string;
  /** Clicking '+' opens the attachment picker directly instead of the command palette. */
  directAttach?: boolean;
  /** Focus the textarea on mount on pointer devices so typing or Cmd+V paste works right away. */
  autoFocus?: boolean;
  /** Called on Escape when no popup or menu inside the composer consumed it. */
  onEscape?: () => void;
  /** Extra class name on the outer `.composer` wrapper. */
  className?: string;
  placeholder: string;
  mentionOptions?: AgentMention[];
  collaboration?: (select: (mention: AgentMention) => void, selected: AgentMention[], anchorRef: RefObject<HTMLButtonElement>, openSignal: number) => ReactNode;
  collaborationActive?: boolean;
  mentionDirectories?: string[];
  /** Browse another machine's folders for an instance there; `choose` sets that one's folder. */
  onBrowseMentionDir?: (mention: AgentMention, choose: (cwd: string) => void) => void;
  /** A control of the app's own on an agent's line, such as the model its member starts with. */
  mentionExtra?: (mention: AgentMention) => ReactNode;
  /** The mark of the agent behind a choice, for the @ list. */
  mentionIcon?: (mention: AgentMention) => string | undefined;
  onSend: (text: string, images: PreparedImage[], mentions?: AgentMention[], videos?: PreparedVideo[], references?: string[], opts?: { delegate?: boolean }) => Promise<void> | void;
  onStop: () => void;
  /** Strip above the text area: which agent and which directory. */
  header: ReactNode;
  /** Native planning is offered in the add menu only when the agent supports it. */
  planMode?: { active: boolean; disabled: boolean; onChange: (active: boolean) => void };
  /** Writing mode, offered next to plan mode. */
  writingMode?: WritingMode;
  /**
   * A band above the input, such as writing mode's stages. As a function it is handed `take`, which
   * empties the box and returns what was written, for a control that carries the draft elsewhere.
   */
  banner?: ReactNode | ((take: () => string) => ReactNode);
  /**
   * The thread's agent (`current`, shown as `from`) is out of plan: one instance brought in with @
   * takes the thread over through `go`, with what was written as its note, instead of being sent work.
   */
  takeover?: { from: string; current: string; go: (agent: string, note: string, references: string[]) => Promise<void> };
  /** Controls at the left of the bottom bar, after the add menu. */
  left: ReactNode;
  /** Controls at the right of the bottom bar, before the send button. */
  right: ReactNode;
  /** Host-owned extension actions stay reachable when the phone composer is collapsed. */
  composerActions?: ReactNode;
  voiceControls?: ReactNode;
  /** The agent's own slash commands. */
  commands: SlashCommand[];
  goal?: GoalCapability;
  /** The thread's native goal right now, when the agent's state can be followed live. */
  goalState?: import('../api').GoalView | null;
  /** Topic supervision entry in the '+' menu (invoke only: pre-fills a supervision prompt). */
  supervise?: { hasBranches: boolean };
  /** Externalized Goal Loop modal entry in the '+' menu (phone and desktop). */
  goalLoop?: { active: boolean; onOpen: () => void };
  /** Current root thread for the persistent default-delegate override; absent on child/new chats. */
  persistentDelegate?: PersistentDelegateTarget;
  /** Things the hub does itself, offered in the same menu. */
  actions: HubAction[];
  /** Agent commands left out because a hub action replaces them. */
  hiddenCommands: string[];
  onAction: (id: string) => void;
  /** Why pictures cannot be attached right now, or null when they can. */
  attachBlocked: string | null;
  attachmentsBlocked?: string;
  /** New team tasks accept pictures but cannot upload other files before a thread exists. */
  uploadsBlocked?: string;
  /** Something worth knowing about how attached pictures will be read, shown on the attach button. */
  attachNote?: string | null;
  onError: (message: string) => void;
  /** Messages sent while a turn was running, waiting to go out. */
  queued: QueuedMessage[];
  /** The native model queue for the running turn, such as Trae's live queue position. */
  modelQueue?: ModelQueue | null;
  onRemoveQueued: (id: string) => void;
  /** Takes a waiting message out of the queue and returns it, to be edited in the box. */
  /** Videos and files may come later than the text: restoring them can mean downloading them again. */
  onEditQueued: (id: string) => Promise<{ text: string; images: OutgoingImage[]; videos?: PreparedVideo[] | Promise<PreparedVideo[]>; mentions?: AgentMention[] }>;
  /** Interrupt the running turn and send this waiting message next. */
  onSendQueuedNow: (id: string) => void;
  /** Text to put back in the box, such as messages that were waiting when the user pressed stop. */
  restore: { text: string; nonce: number; mentions?: AgentMention[] } | null;
  /** A passage noted out of a message, to go along with what is typed. Each one adds to the list. */
  note: (DraftNote & { nonce: number }) | null;
  /** Acknowledge delivery so the parent does not replay the note after this box remounts. */
  onNoteConsumed?: (id: string) => void;
  /** Told which notes are in the box, so their passages can stay highlighted in the conversation. */
  onNotesChange?: (notes: DraftNote[]) => void;
  /** Loaders for previewing quoted image thumbnails inside `.notes`. */
  noteImages?: NoteImageLoaders;
  /**
   * Where a pasted quote came from, as the agent of this box can read it: another thread on this hub.
   * Without it a pasted quote goes along as text only.
   */
  quoteSource?: (threadId: string, turnId: string) => NoteSource | undefined;
  /** The thread's latest message from the user, as it was sent; null when there is none or it is not known yet. */
  lastSent?: { turnId: string; text: string } | null;
}

const ACTION_ICONS: Record<string, (p: { size?: number }) => JSX.Element> = {
  new: IconEdit,
  model: IconCube,
  permission: IconShield,
  rename: IconEdit,
  pin: IconPin,
  archive: IconArchive,
  fork: IconFork,
  'goal-loop': IconTarget,
  import: IconImport,
  status: IconInfo,
  export: IconCopy,
  help: IconHelp,
};

type Selectable = Exclude<MenuRow, { type: 'heading' }>;
type DelegateModeAction = 'toggle' | 'off' | 'sent' | 'failed' | 'thread' | { type: 'set'; active: boolean };

/** Delegation is one-turn state: success consumes it, failure leaves it available for the restored draft. */
export function delegateModeReducer(active: boolean, action: DelegateModeAction): boolean {
  if (typeof action === 'object') return action.active;
  if (action === 'toggle') return !active;
  if (action === 'failed') return active;
  return false;
}

export function composerGoalLoopAction(goalLoop: { active: boolean; onOpen: () => void }): HubAction {
  return {
    id: 'composer:goal-loop',
    label: goalLoop.active ? t('goalLoop.edit') : t('goalLoop.menuLabel'),
    hint: t('goalLoop.menuHint'),
    keywords: ['goal', 'loop', 'todo', '目标', '循环', '数据源', '信号源'],
  };
}

export function turnSendOptions(delegate: boolean): { delegate: true } | undefined {
  return delegate ? { delegate: true } : undefined;
}

/** Consume the one-turn lock only after the send settles successfully; failure keeps it for the restored draft. */
export async function sendTurnWithDelegate(
  send: (opts?: { delegate?: boolean }) => Promise<void> | void,
  delegate: boolean,
  settle: (result: 'sent' | 'failed') => void,
): Promise<void> {
  try {
    await send(turnSendOptions(delegate));
    if (delegate) settle('sent');
  } catch (error) {
    if (delegate) settle('failed');
    throw error;
  }
}

export function DelegatePill({ onExit }: { onExit: () => void }) {
  return <button type="button" className="plan-pill" aria-label={t('composer.delegateExit')} title={t('composer.delegateExit')} onClick={onExit}>
    <IconFork size={15} /><span>{t('composer.delegatePill')}</span><IconClose size={13} />
  </button>;
}

export function Composer({
  draftKey,
  draftGeneration = 0,
  running,
  disabled,
  sendDisabled,
  allowEmptySend = false,
  sendLabel,
  directAttach = false,
  autoFocus = false,
  onEscape,
  className,
  placeholder,
  onSend,
  onStop,
  header,
  planMode,
  writingMode,
  banner,
  takeover,
  left,
  right,
  composerActions,
  voiceControls,
  commands,
  goal,
  goalState,
  supervise,
  goalLoop,
  persistentDelegate: persistentDelegateTarget,
  actions,
  hiddenCommands,
  onAction,
  attachBlocked,
  attachmentsBlocked,
  uploadsBlocked,
  attachNote,
  onError,
  queued: queuedProp,
  modelQueue = null,
  onRemoveQueued,
  onEditQueued,
  onSendQueuedNow,
  restore,
  note,
  onNoteConsumed,
  onNotesChange,
  noteImages,
  quoteSource,
  lastSent = null,
  mentionOptions = [],
  collaboration,
  collaborationActive,
  mentionDirectories = [],
  onBrowseMentionDir,
  mentionIcon,
  mentionExtra,
  referenceSource,
  reference,
  onReferenceConsumed,
}: Props) {
  const narrow = useIsNarrow();
  const [text, setText] = useState('');
  const [references, setReferences] = useState<ContextReference[]>([]);
  const [referenceSignal, setReferenceSignal] = useState(0);
  const [referenceQuery, setReferenceQuery] = useState('');
  const [mentions, setMentions] = useState<AgentMention[]>([]);
  const [mentionActive, setMentionActive] = useState(0);
  const [mentionDismissed, setMentionDismissed] = useState(false);
  const [selection, setSelection] = useState({ text: '', start: 0, end: 0 });
  const [notes, setNotes] = useState<DraftNote[]>([]);
  const [busy, setBusy] = useState(false);
  const [menuBusy, setMenuBusy] = useState(false);
  /** The send has been going for a while: a picture uploading over a slow line, an agent waking up. */
  const [slow, setSlow] = useState(false);
  const [images, setImages] = useState<PreparedImage[]>([]);
  const [videos, setVideos] = useState<PreparedVideo[]>([]);
  // Waiting messages being taken back into the box, hidden before the thread list catches up.
  const [taking, setTaking] = useState<string[]>([]);
  const queued = useMemo(() => taking.length ? queuedProp.filter(q => !taking.includes(q.id)) : queuedProp, [queuedProp, taking]);
  useEffect(() => {
    setTaking(current => current.length && current.some(id => !queuedProp.some(q => q.id === id)) ? current.filter(id => queuedProp.some(q => q.id === id)) : current);
  }, [queuedProp]);
  const [videoPreview, setVideoPreview] = useState<PreparedVideo | null>(null);
  const [preparing, setPreparing] = useState(0);
  const [dragOver, setDragOver] = useState(false);
  const [active, setActive] = useState(0);
  const [dismissed, setDismissed] = useState(false);
  const [addOpen, setAddOpen] = useState(false);
  const [delegateMode, dispatchDelegateMode] = useReducer(delegateModeReducer, false);
  const persistentDelegate = useThreadDefaultDelegate(persistentDelegateTarget, onError);
  const [collaborationSignal, setCollaborationSignal] = useState(0);
  const [addQuery, setAddQuery] = useState('');
  const [catalog, setCatalog] = useState<'all' | 'actions' | 'skills'>('all');
  /** A picture being looked at full size before it goes out. */
  const [preview, setPreview] = useState<PreparedImage | null>(null);
  /** A quoted image thumbnail opened full size from `.notes`. */
  const [notePreview, setNotePreview] = useState<{ noteId: string; url: string; name: string } | null>(null);
  const [editingNoteId, setEditingNoteId] = useState<string | null>(null);
  const [editingComment, setEditingComment] = useState('');
  const noteEditRef = useRef<NoteEditSession>(EMPTY_NOTE_EDIT);
  const noteEditComposingRef = useRef(false);
  const noteEditInputRef = useRef<HTMLInputElement | null>(null);
  const ref = useRef<HTMLTextAreaElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const revealSelection = useRef(false);
  const paletteRef = useRef<HTMLDivElement>(null);
  const addRef = useRef<HTMLButtonElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const isTouch = useIsTouch();
  const scope = JSON.stringify([draftKey, draftGeneration]);
  const scopeRef = useRef(scope); scopeRef.current = scope;
  const loadedScope = useRef(scope);
  const inFlight = useRef<Sending | null>(null);
  const unsettled = inFlight.current !== null && sameReferencedMessage(asMessage(text, notes, references, images), inFlight.current.text);
  const draftRef = useRef<Draft>({ text, notes, references, images, videos });
  // A navigation renders before its layout cleanup. Keep the departing draft, not the arriving key's stale state.
  if (loadedScope.current === scope) draftRef.current = { text, notes, references, images, videos, mentions, ...(unsettled ? { sending: inFlight.current! } : {}) };
  const sendingRef = useRef(false);
  const keyRef = useRef(draftKey);
  keyRef.current = draftKey;
  const updateDraft = (change: Partial<Draft>, durable = true) => {
    const next = { ...draftRef.current, ...change };
    if (next.sending && !sameReferencedMessage(asMessage(next.text, next.notes, next.references, next.images), next.sending.text)) delete next.sending;
    draftRef.current = next;
    if (change.text !== undefined) setText(change.text);
    if (change.references !== undefined) setReferences(change.references);
    if (change.notes !== undefined) setNotes(change.notes);
    if (change.mentions !== undefined) setMentions(change.mentions);
    if (change.images !== undefined) setImages(change.images);
    if (change.videos !== undefined) setVideos(change.videos);
    if (keyRef.current !== undefined) {
      if (durable) keepDraft(keyRef.current, next);
      else drafts.set(keyRef.current, next);
    }
  };

  useEffect(() => { setAddOpen(false); }, [draftKey, draftGeneration, narrow]);
  useEffect(() => { setCollaborationSignal(0); dispatchDelegateMode('thread'); }, [draftKey]);
  useEffect(() => {
    if (!addOpen) return;
    const outside = (event: PointerEvent) => {
      if (!paletteRef.current?.contains(event.target as Node) && !addRef.current?.contains(event.target as Node)) {
        setAddOpen(false);
        setDismissed(true);
      }
    };
    const escape = (event: globalThis.KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      setAddOpen(false);
      setDismissed(true);
      (addRef.current ?? ref.current)?.focus();
    };
    document.addEventListener('pointerdown', outside);
    document.addEventListener('keydown', escape);
    return () => {
      document.removeEventListener('pointerdown', outside);
      document.removeEventListener('keydown', escape);
    };
  }, [addOpen]);

  const runMenuCommand = async (command: string) => {
    setMenuBusy(true);
    try {
      // Menu controls are independent of the unsent draft and its attachments.
      await onSend(command, [], undefined, undefined, []);
    } catch (error) {
      onError(error instanceof Error ? error.message : String(error));
    } finally { setMenuBusy(false); }
  };
  // Starting a goal works like Codex: the command lands in the box, the objective is typed
  // right after it and sent as an ordinary message. No form of the composer's own.
  const chooseGoal = (action: GoalAction) => {
    if (action === 'set') {
      setText(current => /^\s*\/goal\b/.test(current) ? current : `/goal ${current}`);
      requestAnimationFrame(() => {
        const el = ref.current;
        if (!el) return;
        el.focus();
        el.setSelectionRange(el.value.length, el.value.length);
      });
      return;
    }
    void runMenuCommand(action === 'show' ? '/goal' : `/goal ${action}`);
  };

  // Invoking topic supervision from '+' pre-fills a concise prompt (just like setting a goal)
  // so the user can send right away or add a schedule / focus; stopping lives on the dock bar.
  const chooseSupervise = () => {
    const prefill = supervise?.hasBranches ? t('supervise.prefillWithBranches') : t('supervise.prefillFresh');
    setText(current => {
      const trimmed = current.trim();
      if (!trimmed || slashQuery(current) !== null) return prefill;
      if (trimmed.includes(prefill)) return current;
      return `${prefill}：${trimmed}`;
    });
    requestAnimationFrame(() => {
      const el = ref.current;
      if (!el) return;
      el.focus();
      el.setSelectionRange(el.value.length, el.value.length);
    });
  };

  const rows = useMemo(() => {
    const query = addOpen ? addQuery : slashQuery(text);
    if (query === null) return [];
    if (addOpen && catalog !== 'all') {
      const entries = commands.filter(c => catalog === 'skills' ? c.kind !== 'command' : c.kind !== 'skill' && c.kind !== 'prompt');
      return searchCommands(query, catalog === 'actions' ? actions.filter(a => !['help', 'skills'].includes(a.id)) : [], entries, [...hiddenCommands, ...(goal ? ['goal'] : [])]);
    }
    const additions: HubAction[] = [{ id: 'composer:attach', label: t('composerMenu.attach'), hint: '', keywords: ['attach', 'image', 'video', 'file', '附件', '文件'] }];
    if (referenceSource) additions.push({ id: 'composer:reference', label: t('references.add'), hint: '', keywords: ['reference', '引用', '目录', '会话'] });
    if (collaboration) additions.push({ id: 'composer:collaboration', label: t('app.collab'), hint: '', keywords: ['collaboration', 'agents', '协作'] });
    if (planMode) additions.push({ id: 'composer:plan', label: t('composerMenu.planMode'), hint: planMode.disabled ? t('composer.planAfterTurn') : planMode.active ? t('composer.planActive') : t('composerMenu.planOn'), keywords: ['plan', '计划'], disabled: planMode.disabled });
    if (writingMode) additions.push({ id: 'composer:writing', label: t('writing.mode'), hint: writingMode.active ? t('writing.off') : t('writing.modeHint'), keywords: ['writing', 'write', '写作', '文章'], disabled: writingMode.disabled });
    if (goal) {
      for (const { action, blocked } of goalMenuActions(goal, running, !!planMode?.active)) {
        additions.push({ id: `composer:goal:${action}`, label: t(`goal.${action}`), hint: blocked || t('composer.goalSetHint'), keywords: ['goal', '目标', 'target'], disabled: !!blocked });
      }
    }
    if (persistentDelegate.supported) {
      additions.push({ id: 'composer:default-delegate', label: t('composer.defaultDelegateMenu'), hint: t('composer.defaultDelegateHint'), keywords: ['default', 'delegate', 'dispatch', 'subagent', 'spawn', '持续', '默认', '派发', '子分支'], disabled: persistentDelegate.busy || !persistentDelegate.loaded });
      if (persistentDelegate.overridden) additions.push({ id: 'composer:default-delegate-inherit', label: t('composer.defaultDelegateInherit'), hint: t('composer.defaultDelegateInheritHint'), keywords: ['inherit', 'reset', 'global', '跟随', '全局', '清除'], disabled: persistentDelegate.busy || !persistentDelegate.loaded });
    }
    if (supervise) {
      additions.push({ id: 'composer:delegate', label: t('composer.delegateMenu'), hint: t('composer.delegateHint'), keywords: ['dispatch', 'delegate', 'subagent', 'spawn', '派发', '派给', '派活', '子分支', 'agent'] });
      additions.push({ id: 'composer:supervise', label: t('supervise.menuLabel'), hint: t('supervise.menuHint'), keywords: ['supervise', 'watch', 'loop', 'takeover', '督办', '督促', '接手', '子分支'] });
    }
    if (goalLoop) {
      additions.push(composerGoalLoopAction(goalLoop));
    }
    const group = (label: string, entries: HubAction[]): MenuRow[] => searchCommands(query, entries, []).map(row => row.type === 'heading' ? { ...row, label } : row);
    // Both desktop entry points share one catalog, ordering and filtering behavior.
    return [
      ...(!narrow ? group(t('composer.add'), additions) : []),
      ...searchCommands(query, goalLoop && !narrow ? actions.filter(a => a.id !== 'goal-loop') : actions, commands, hiddenCommands),
    ];
  }, [addOpen, addQuery, catalog, text, narrow, actions, commands, hiddenCommands, planMode, writingMode, goal, supervise, goalLoop, delegateMode, running, collaboration, referenceSource, persistentDelegate.supported, persistentDelegate.active, persistentDelegate.loaded, persistentDelegate.busy, persistentDelegate.overridden]);
  const selectable = useMemo(() => rows.filter((r): r is Selectable => r.type !== 'heading' && !(r.type === 'action' && r.action.disabled)), [rows]);
  const menuOpen = addOpen || (rows.length > 0 && !dismissed);

  const readSelection = (el: HTMLTextAreaElement) => setSelection({ text: el.value, start: el.selectionStart, end: el.selectionEnd });
  const mentionMatch = mentionAt(text, selection.text === text ? selection.start : text.length, selection.text === text ? selection.end : text.length);
  const mentionRows = mentionOptions.filter(m => !mentions.some(v => v.id === m.id && v.kind === m.kind) && (!mentionMatch?.query || `${m.label} ${m.id}`.toLowerCase().includes(mentionMatch.query.toLowerCase())));
  const mentionOpen = !referenceSource && Boolean(mentionMatch && mentionRows.length && !mentionDismissed && !addOpen);
  const openReferences = (query = '') => { setReferenceQuery(query); setReferenceSignal(value => value + 1); setMentionDismissed(true); };
  const referenceMention = useRef<{ scope: string; prefix: string } | null>(null);
  useEffect(() => {
    const previous = referenceMention.current;
    if (previous && (previous.scope !== scope || !text.startsWith(previous.prefix))) referenceMention.current = null;
    if (!referenceSource || !mentionMatch || addOpen || text !== draftRef.current.text) return;
    const prefix = text.slice(0, mentionMatch.start + 1);
    // Closing a picker dismisses this @ even if focus/caret events or a parent refresh arrive later.
    if (referenceMention.current?.prefix === prefix) return;
    referenceMention.current = { scope, prefix };
    openReferences(mentionMatch.query);
  }, [referenceSource, text, scope, mentionMatch?.start, mentionMatch?.query, addOpen]);
  const pickerPending = useRef(false);
  const [pickingReference, setPickingReference] = useState(false);
  const setPickerPending = (value: boolean) => { pickerPending.current = value; setPickingReference(value); };
  const referencePaste = useReferencePaste(referenceSource?.api, scope, {
    text,
    readText: () => draftRef.current.text,
    changeText: value => updateDraft({ text: value }),
    attach: (reference, pointer, value) => {
      const current = draftRef.current;
      const addedNote: DraftNote | null = pointer.quote !== undefined && reference.turnId && reference.sourceId
        ? { id: noteId(), quote: pointer.quote, comment: '', reference, source: { threadId: reference.sourceId, turnId: reference.turnId, elsewhere: true } }
        : null;
      const nextReferences = addedNote ? current.references ?? [] : mergeReferences(current.references ?? [], [reference]);
      const nextNotes = addedNote ? [...current.notes, addedNote] : current.notes;
      if (attachedReferences(nextReferences, nextNotes).length > 12) { onError(t('references.limit', 12)); return; }
      updateDraft({ text: value, references: nextReferences, notes: nextNotes });
    },
    onError,
  });
  usePendingReferences(referenceSource?.api, scope, attachedReferences(references, notes), (id, resolved) => {
    const current = draftRef.current;
    const replace = (value: ContextReference) => value.id === id ? { ...resolved, ...(value.automatic ? { automatic: true } : {}) } : value;
    updateDraft({ references: (current.references ?? []).map(replace), notes: current.notes.map(note => note.reference?.id === id ? { ...note, reference: replace(note.reference) } : note) });
  }, onError, () => attachedReferences(draftRef.current.references ?? [], draftRef.current.notes));
  const referencePending = () => referencePaste.isPending() || pickerPending.current || attachedReferences(draftRef.current.references ?? [], draftRef.current.notes).some(value => value.pending);
  const syncNoteEditDomValue = (targetId?: string) => {
    const input = noteEditInputRef.current;
    const current = noteEditRef.current;
    if (input && current.id && (targetId === undefined || current.id === targetId)) {
      noteEditRef.current = { ...current, comment: input.value };
    }
  };
  const resetNoteEdit = () => {
    noteEditRef.current = EMPTY_NOTE_EDIT;
    noteEditComposingRef.current = false;
    setEditingNoteId(null);
    setEditingComment('');
  };
  const focusNoteEditEnd = () => {
    const input = noteEditInputRef.current;
    if (!input) return;
    input.focus();
    const len = input.value.length;
    try {
      input.setSelectionRange(len, len);
    } catch {
      // Ignore input types that do not support selection ranges.
    }
  };
  const startNoteEdit = (targetId: string) => {
    syncNoteEditDomValue();
    const next = beginNoteEdit(draftRef.current.notes, noteEditRef.current, targetId);
    noteEditRef.current = next.session;
    noteEditComposingRef.current = false;
    flushSync(() => {
      if (next.changed) updateDraft({ notes: next.notes });
      setEditingNoteId(next.session.id);
      setEditingComment(next.session.comment);
    });
    focusNoteEditEnd();
  };
  const changeNoteEdit = (value: string) => {
    if (noteEditRef.current.id) noteEditRef.current = { ...noteEditRef.current, comment: value };
    setEditingComment(value);
  };
  const commitNoteEdit = (targetId?: string, durable = true) => {
    syncNoteEditDomValue(targetId);
    const next = commitNoteEditSession(draftRef.current.notes, noteEditRef.current, targetId);
    if (next.session === noteEditRef.current) return;
    noteEditRef.current = next.session;
    noteEditComposingRef.current = false;
    setEditingNoteId(null);
    setEditingComment('');
    if (next.changed) updateDraft({ notes: next.notes }, durable);
  };
  const cancelNoteEdit = () => {
    noteEditRef.current = cancelNoteEditSession(noteEditRef.current);
    noteEditComposingRef.current = false;
    setEditingNoteId(null);
    setEditingComment('');
    ref.current?.focus();
  };
  const blurNoteEdit = (targetId: string) => {
    if (noteEditRef.current.canceled) {
      noteEditRef.current = EMPTY_NOTE_EDIT;
      noteEditComposingRef.current = false;
      return;
    }
    commitNoteEdit(targetId);
  };

  useLayoutEffect(() => {
    setReferenceSignal(0); setReferenceQuery(''); setPickerPending(false);
    resetNoteEdit(); setNotePreview(null);
    referenceMention.current = null;
  }, [scope]);
  const chooseReference = (reference: ContextReference) => {
    const current = draftRef.current;
    const next = mergeReferences(current.references ?? [], [reference]);
    if (attachedReferences(next, current.notes).length > 12) { onError(t('references.limit', 12)); return; }
    updateDraft({ references: next, ...(mentionMatch ? { text: current.text.slice(0, mentionMatch.start) + current.text.slice(mentionMatch.end) } : {}) });
    setMentionDismissed(true);
    ref.current?.focus();
  };
  const restoreMessage = (value: string, restoredImages: readonly PreparedImage[] = []) => {
    referencePaste.invalidate();
    const restored = messageDraft(value);
    const boundNotes = restoredImages.length
      ? restored.notes.map((n) => {
          const { attachedImages, ...rest } = n;
          if (!attachedImages?.length) return rest;
          const ids = attachedImages
            .map((idx) => restoredImages[idx - 1]?.id)
            .filter((id): id is string => Boolean(id));
          return ids.length ? { ...rest, attachedImageIds: ids } : rest;
        })
      : restored.notes;
    const current = draftRef.current;
    updateDraft({
      references: mergeReferences(restored.references ?? [], current.references ?? []),
      notes: [...boundNotes, ...current.notes],
      text: [restored.text, current.text].filter(s => s.trim()).join('\n\n'),
      ...(restoredImages.length ? { images: [...restoredImages, ...current.images] } : {}),
    }, restoredImages.length === 0);
  };
  const taskRefs = useRef<Array<HTMLTextAreaElement | null>>([]);
  const mentionListRef = useRef<HTMLDivElement>(null);
  const chooseMention = (mention: AgentMention, replaceQuery = true) => {
    const existing = mentions.findIndex(m => m.id === mention.id && m.kind === mention.kind);
    const target = existing < 0 ? mentions.length : existing;
    // Mount and focus inside the tap gesture so mobile browsers can open the keyboard.
    flushSync(() => {
      if (existing < 0) setMentions(prev => [...prev, mention]);
      if (replaceQuery && mentionMatch) setText(prev => prev.slice(0, mentionMatch.start) + prev.slice(mentionMatch.end));
      setMentionDismissed(true);
    });
    taskRefs.current[target]?.focus();
  };
  // Turned away once, the list stays away for that @: the word after it is the user's own. A new @ asks again.
  const mentioning = mentionMatch !== null;
  useEffect(() => { setMentionActive(0); }, [text, selection.start]);
  useEffect(() => { if (!mentioning) setMentionDismissed(false); }, [mentioning]);
  useEffect(() => { setMentionDismissed(false); }, [mentionMatch?.start, draftKey]);
  useEffect(() => {
    if (mentionOpen) mentionListRef.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' });
  }, [mentionActive, mentionOpen, mentionMatch?.query]);

  // Typing changes the list, so the highlight goes back to the first row and a dismissed menu can reopen.
  useEffect(() => {
    setActive(0);
    setDismissed(false);
  }, [text]);
  useEffect(() => { setActive(0); }, [addQuery, addOpen]);

  // A passage or image noted out of a message joins the others. Keyed on the nonce: the same passage can be noted twice.
  useEffect(() => {
    if (!note) return;
    const { nonce: _nonce, ...added } = note;
    const current = draftRef.current;
    if (attachedReferences(current.references ?? [], [...current.notes, added]).length > 12) {
      added.pendingImages?.forEach((img) => URL.revokeObjectURL(img.previewUrl));
      onError(t('references.limit', 12));
    } else {
      const merged = addNoteWithImages(current.notes, current.images, added, MAX_IMAGES, preparing);
      merged.rejectedUrls.forEach((url) => URL.revokeObjectURL(url));
      if (merged.droppedCount > 0) onError(t('composer.maxImagesDropped', MAX_IMAGES));
      if (merged.addedNote) {
        updateDraft({
          notes: merged.notes,
          ...(merged.images.length !== current.images.length ? { images: merged.images } : {}),
        });
      }
    }
    onNoteConsumed?.(added.id);
    ref.current?.focus();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [note?.nonce]);
  useEffect(() => onNotesChange?.(notes), [notes, onNotesChange]);
  useEffect(() => {
    if (!reference) return;
    const current = draftRef.current;
    const next = reference.replaceAutomatic ? replaceAutomaticReference(current.references ?? [], reference.value)
      : mergeReferences(current.references ?? [], reference.value ? [reference.value] : []);
    if (attachedReferences(next, current.notes).length > 12) onError(t('references.limit', 12));
    else updateDraft({ references: next });
    onReferenceConsumed?.(reference.value?.id);
    ref.current?.focus();
    // Delivery is keyed to one action, like a picked note.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reference?.nonce]);

  useEffect(() => {
    if (!revealSelection.current) return;
    revealSelection.current = false;
    listRef.current?.querySelector('[data-active="true"]')?.scrollIntoView({ block: 'nearest' });
  }, [active]);
  useEffect(() => { if (menuOpen) paletteRef.current?.scrollTo({ top: 0 }); }, [addQuery, text, menuOpen]);

  // Text handed back goes in front of whatever is being typed, so nothing is lost either way.
  useEffect(() => {
    if (!restore) return;
    if (restore.mentions?.length) setMentions(current => [...restore.mentions!, ...current]);
    restoreMessage(restore.text);
    ref.current?.focus();
    // Keyed on the nonce: the same text can be handed back twice.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [restore?.nonce]);

  // Each thread has its own draft. Swapped before paint, so the old text never flashes in the new
  // thread. The pictures' object URLs go with the draft; they are released once it is sent.
  // A send this page never saw succeed: the page was reloaded meanwhile, or the answer got lost on
  // the way back. The box stays marked for as long as it still holds exactly what was sent.
  const previousDraftKey = useRef(draftKey);
  const sendOwner = useRef<{ scope: string } | null>(null);
  useLayoutEffect(() => {
    const previous = previousDraftKey.current;
    previousDraftKey.current = draftKey;
    // Creating a thread changes its draft key before uploads finish. Keep any follow-up typed
    // during creation across `'new' -> 'optimistic:...' -> realId` (including remote `host:<id>:` keys).
    const firstMessage = previous !== draftKey && sendingRef.current
      && (/(?:^|:)new(?::team:.*)?$/.test(previous ?? '') || /(?:^|:)optimistic:/.test(previous ?? ''));
    const saved = draftKey === undefined ? undefined : loadDraft(draftKey) ?? (firstMessage ? draftRef.current : undefined);
    const next: Draft = saved ?? { text: '', notes: [], references: [], mentions: [], images: [], videos: [] };
    loadedScope.current = scope;
    draftRef.current = next;
    if (firstMessage && sendOwner.current) sendOwner.current.scope = scope;
    inFlight.current = saved?.sending ?? null;
    setText(next.text);
    setReferences(next.references ?? []);
    setMentions(next.mentions ?? []);
    setNotes(next.notes);
    setImages(next.images);
    setVideos(next.videos ?? []);
    setVideoPreview(null);
    if (saved?.focus) {
      saved.focus = false;
      ref.current?.focus();
    }
    return () => {
      if (draftKey === undefined) return;
      // A same-key navigation already replaced the automatic source in memory and storage.
      // Saving the departing generation here would resurrect its removed source.
      if (keyRef.current === draftKey && scopeRef.current !== scope) return;
      // Keep the durable `sending` marker intact until the in-flight request settles.
      if (sendingRef.current && sendOwner.current?.scope === scope) return;
      keepDraft(draftKey, draftRef.current);
    };
  }, [draftKey, draftGeneration]);

  const takeDraft = (): string => {
    if (sendingRef.current) return '';
    commitNoteEdit(undefined, false);
    const current = draftRef.current;
    const message = asMessage(current.text, current.notes, current.references, current.images);
    referencePaste.invalidate();
    setReferenceSignal(0);
    // The box may be gone before it renders again; its last word on the draft must be the empty one.
    resetNoteEdit();
    updateDraft({ text: '', notes: [], references: [] });
    return message;
  };

  const draftSlot = useRef<symbol | null>(null);
  if (draftSlot.current === null) draftSlot.current = Symbol('composer-draft');
  const hasDraftBox = hasDraftContent({ text, notes, images, videos, mentions, references });
  useEffect(() => {
    const slot = draftSlot.current!;
    if (draftKey === undefined) {
      if (liveDrafts.delete(slot)) notifyDraftKeys();
      return;
    }
    const previous = liveDrafts.get(slot);
    if (previous?.key !== draftKey || previous.present !== hasDraftBox) {
      liveDrafts.set(slot, { key: draftKey, present: hasDraftBox });
      notifyDraftKeys();
    }
    return () => {
      if (liveDrafts.delete(slot)) notifyDraftKeys();
    };
  }, [draftKey, hasDraftBox]);

  // Written down shortly after typing pauses, so a reload keeps it. The timer reads the box as it
  // is when it fires, so a switch to another thread in between saves under the right one.
  useEffect(() => {
    if (draftKey === undefined) return;
    const timer = setTimeout(() => {
      if (keyRef.current !== undefined && !sendingRef.current) keepDraft(keyRef.current, draftRef.current);
    }, SAVE_DELAY_MS);
    return () => clearTimeout(timer);
  }, [draftKey, text, notes, references, mentions]);
  useEffect(() => {
    if (draftKey === undefined) return;
    const flush = () => {
      if (keyRef.current !== undefined && !sendingRef.current) keepDraft(keyRef.current, draftRef.current);
    };
    const flushWhenHidden = () => {
      if (document.visibilityState === 'hidden') flush();
    };
    window.addEventListener('pagehide', flush);
    window.addEventListener('beforeunload', flush);
    document.addEventListener('visibilitychange', flushWhenHidden);
    return () => {
      window.removeEventListener('pagehide', flush);
      window.removeEventListener('beforeunload', flush);
      document.removeEventListener('visibilitychange', flushWhenHidden);
    };
  }, [draftKey]);
  // Whether that message arrived is for the thread to say. Once a new turn of the user's carries
  // this very text, it is no draft: left in the box it would look unsent, and be sent a second time.
  useEffect(() => {
    const mark = inFlight.current;
    if (!unsettled || !mark || !lastSent) return;
    if (lastSent.turnId === mark.after || !sameReferencedMessage(lastSent.text, mark.text)) return;
    inFlight.current = null;
    draftRef.current.images.forEach((img) => URL.revokeObjectURL(img.previewUrl));
    draftRef.current.videos?.forEach(video => URL.revokeObjectURL(video.previewUrl));
    setVideos([]);
    setImages([]);
    setText('');
    setNotes([]);
    resetNoteEdit();
    setReferences([]);
    setMentions([]);
    if (draftKey !== undefined) keepDraft(draftKey, null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [unsettled, lastSent?.turnId, lastSent?.text, draftKey]);
  // Without a draft to keep them, thumbnails left in the box are released when it goes away.
  useEffect(
    () => () => {
      if (draftKey === undefined) {
        draftRef.current.images.forEach((img) => URL.revokeObjectURL(img.previewUrl));
        draftRef.current.videos?.forEach(video => URL.revokeObjectURL(video.previewUrl));
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );

  const addFiles = async (files: File[]) => {
    if (attachmentsBlocked) return onError(attachmentsBlocked);
    // Pictures go to the model as pictures, videos can be previewed here; anything else is a plain file.
    const pictures = files.filter((f) => f.type.startsWith('image/'));
    const uploads = files.filter((f) => !f.type.startsWith('image/'));
    if (uploads.length && uploadsBlocked) onError(uploadsBlocked);
    if (uploads.length && !uploadsBlocked) {
      let room = MAX_UPLOADS - videos.length;
      let videoRoom = MAX_VIDEOS - videos.filter(isPlayable).length;
      const ready: PreparedVideo[] = [];
      for (const file of uploads) {
        const video = isSupportedVideo(file);
        if (room <= 0) { onError(t('composer.maxUploads', MAX_UPLOADS)); break; }
        if (video && videoRoom <= 0) { onError(t('composer.maxVideos', MAX_VIDEOS)); continue; }
        try {
          ready.push(video ? prepareVideo(file) : prepareFile(file));
          room -= 1;
          if (video) videoRoom -= 1;
        } catch (error) { onError(error instanceof Error ? error.message : t(video ? 'composer.videoFailed' : 'composer.fileFailed')); }
      }
      setVideos(current => [...current, ...ready]);
    }
    if (pictures.length === 0) return;
    if (attachBlocked) return onError(attachBlocked);
    const room = MAX_IMAGES - images.length - preparing;
    if (room <= 0) return onError(t('composer.maxImages', MAX_IMAGES));
    if (pictures.length > room) onError(t('composer.maxImagesDropped', MAX_IMAGES));
    const picked = pictures.slice(0, room);

    setPreparing((n) => n + picked.length);
    const results = await Promise.allSettled(picked.map(prepareImage));
    setPreparing((n) => n - picked.length);

    const ready = results.flatMap((r) => (r.status === 'fulfilled' ? [r.value] : []));
    const failed = results.find((r): r is PromiseRejectedResult => r.status === 'rejected');
    if (failed) onError(failed.reason instanceof Error ? failed.reason.message : t('composer.imageFailed'));
    if (ready.length) updateDraft({ images: [...draftRef.current.images, ...ready] }, false);
    ref.current?.focus();
  };

  // A waiting message goes back in the box, in front of anything typed, pictures included.
  const editQueued = async (id: string) => {
    // The row goes at once; waiting for the thread list to say so left it standing beside its own text.
    setTaking(current => [...current, id]);
    try {
      const taken = await onEditQueued(id);
      if (taken.mentions?.length) setMentions(current => [...taken.mentions!, ...current]);
      const room = MAX_IMAGES - draftRef.current.images.length - preparing;
      if (taken.images.length > room) onError(t('composer.maxImagesNotRestored', MAX_IMAGES));
      const back = taken.images.slice(0, Math.max(0, room)).map(restoreImage);
      restoreMessage(taken.text, back);
      ref.current?.focus();
      const returnedVideos = await (taken.videos ?? []);
      // What is in the box by now, not when the edit began: these may arrive a while later.
      const videoRoom = Math.max(0, MAX_UPLOADS - (draftRef.current.videos?.length ?? 0));
      if (returnedVideos.length > videoRoom) onError(t('composer.maxUploads', MAX_UPLOADS));
      returnedVideos.slice(videoRoom).forEach(video => URL.revokeObjectURL(video.previewUrl));
      setVideos(current => [...returnedVideos.slice(0, videoRoom), ...current]);
    } catch (e) {
      // The turn ahead of it may have ended in the meantime, taking the message out with it.
      if (e instanceof ApiError && e.status === 404) onError(t('composer.alreadySent'));
      else {
        setTaking(current => current.filter(other => other !== id));
        onError(e instanceof Error ? e.message : t('composer.takeBackFailed'));
      }
    }
  };

  const removeImage = (id: string) => {
    const next = removeDraftImage(draftRef.current.notes, draftRef.current.images, id);
    if (next.removed) URL.revokeObjectURL(next.removed.previewUrl);
    updateDraft({ images: next.images, notes: next.notes });
  };

  const choose = (row: Selectable) => {
    if (row.type === 'action' && row.action.disabled) return;
    if (row.type === 'action' && row.action.id === 'help') {
      // Everything there is to run is in this menu; show all of it.
      if (addOpen) { setAddQuery(''); if (!isTouch) searchRef.current?.focus(); }
      else { setText('/'); ref.current?.focus(); }
      return;
    }
    setAddOpen(false);
    setDismissed(true);
    ref.current?.focus();
    if (row.type === 'action') {
      if (!addOpen) setText('');
      const id = row.action.id;
      if (id === 'composer:attach') fileRef.current?.click();
      else if (id === 'composer:reference') openReferences();
      else if (id === 'composer:collaboration') setCollaborationSignal(value => value + 1);
      else if (id === 'composer:plan') planMode?.onChange(!planMode.active);
      else if (id === 'composer:writing') writingMode?.onChange(!writingMode.active);
      else if (id.startsWith('composer:goal:')) chooseGoal(id.slice('composer:goal:'.length) as GoalAction);
      else if (id === 'composer:supervise') chooseSupervise();
      else if (id === 'composer:goal-loop') goalLoop?.onOpen();
      else if (id === 'composer:delegate') dispatchDelegateMode('toggle');
      else if (id === 'composer:default-delegate') void persistentDelegate.setActive(!persistentDelegate.active);
      else if (id === 'composer:default-delegate-inherit') void persistentDelegate.setActive(null);
      else onAction(id);
    } else {
      setText(current => addOpen ? commandDraft(row.command.name, current, commands) : `/${row.command.name} `);
    }
  };

  const browse = (section: 'actions' | 'skills') => {
    // Mount and focus inside the tap gesture so the browser allows focus at all. On a touch
    // screen the focus would raise the keyboard over the menu, so there the search stays
    // unfocused until the user taps it.
    flushSync(() => { setCatalog(section); setAddQuery(''); setAddOpen(true); setDismissed(true); });
    if (!isTouch) searchRef.current?.focus();
  };

  /**
   * Enter in the menu. A command typed out in full that takes nothing after it runs straight away,
   * as in a terminal; otherwise the highlighted entry is filled in for the user to finish.
   */
  const enter = (row: Selectable) => {
    if (!addOpen && row.type === 'command' && !row.command.hint && text.trim() === `/${row.command.name}`) {
      void submit();
      return;
    }
    choose(row);
  };

  // The person can say no, and the @ goes back to asking for work; a new @ asks again.
  const [takeoverOff, setTakeoverOff] = useState(false);
  useEffect(() => { if (!mentions.length) setTakeoverOff(false); }, [mentions.length]);
  const taker = takeover && !takeoverOff ? takeoverMention(mentions, true, takeover.current) : null;
  const hasContent = !!taker || text.trim() !== '' || images.length > 0 || videos.length > 0 || notes.length > 0 || references.length > 0 || mentions.some((m) => m.task?.trim());
  // On a phone, a box with nothing being written gives up the room: one line, back to two the
  // moment it is touched. Anything in it, waiting in it, or focus keeps the whole box; so does a
  // new thread's strip of agent and directory, which is the choice being made.
  const [focused, setFocused] = useState(false);
  // Folding moves everything above the box down. A tap elsewhere takes the focus at the press, so
  // the box waits for the finger to lift, and the tap to land where it was aimed, before it folds.
  // `leaving` calls off a fold that is still waiting.
  const pressing = useRef(false);
  const leaving = useRef<(() => void) | null>(null);
  const leave = () => {
    leaving.current?.();
    if (!pressing.current) return setFocused(false);
    const off = () => {
      document.removeEventListener('pointerup', fold, true);
      document.removeEventListener('pointercancel', fold, true);
    };
    const fold = () => {
      off();
      const timer = window.setTimeout(() => { leaving.current = null; setFocused(false); }, 0);
      leaving.current = () => window.clearTimeout(timer);
    };
    document.addEventListener('pointerup', fold, true);
    document.addEventListener('pointercancel', fold, true);
    leaving.current = off;
  };
  // A touch on the box itself never folds it. Safari moves the focus at the click, not the
  // press, and a button cannot hold it, so the focus ends up on the page. Folding then would pull
  // the button, and the menu it opened, away. The box stays whole until a tap lands outside it.
  // The press ends with the click, or shortly after the finger lifts.
  const boxRef = useRef<HTMLDivElement>(null);
  // A portaled picker still belongs to its trigger, including during touch focus changes.
  const ownsTarget = (target: EventTarget | null) => {
    if (target instanceof Node && boxRef.current?.contains(target)) return true;
    const panel = target instanceof Element ? target.closest('.pop-panel[id]') : null;
    return Boolean(panel && [...(boxRef.current?.querySelectorAll('[aria-controls]') ?? [])].some(button => button.getAttribute('aria-controls') === panel.id));
  };
  const boxPress = useRef<number | null>(null);
  const endBoxPress = () => {
    if (boxPress.current === null) return;
    window.clearTimeout(boxPress.current);
    boxPress.current = null;
  };
  useEffect(() => {
    const down = (e: PointerEvent) => {
      pressing.current = true;
      // With the focus left on the page (see above) there is no blur to fold on; a tap elsewhere is.
      if (e.target instanceof Node && !ownsTarget(e.target)) {
        endBoxPress();
        if (!ownsTarget(document.activeElement)) leave();
      }
    };
    const up = () => {
      pressing.current = false;
      if (boxPress.current !== null) {
        window.clearTimeout(boxPress.current);
        boxPress.current = window.setTimeout(endBoxPress, 1000);
      }
    };
    document.addEventListener('pointerdown', down, true);
    document.addEventListener('pointerup', up);
    document.addEventListener('pointercancel', up);
    return () => {
      document.removeEventListener('pointerdown', down, true);
      document.removeEventListener('pointerup', up);
      document.removeEventListener('pointercancel', up);
      leaving.current?.();
    };
  }, []);
  const collapsed = !voiceControls && narrow && !header && !hasContent && queued.length === 0 && !modelQueue && preparing === 0 && !focused;

  // The picked command's arguments, greyed after the text in the box's own font and padding.
  const argHint = commandArgHint(text, commands);
  const [ghostStyle, setGhostStyle] = useState<CSSProperties | null>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!argHint || !el) { setGhostStyle(null); return; }
    const s = getComputedStyle(el);
    setGhostStyle({
      top: el.offsetTop, left: el.offsetLeft, width: el.offsetWidth,
      padding: s.padding, font: s.font, letterSpacing: s.letterSpacing, lineHeight: s.lineHeight,
    });
  }, [argHint, collapsed]);
  // Fallback auto-resize for browsers without CSS `field-sizing: content` (older iOS Safari, Firefox).
  useLayoutEffect(() => {
    if (SUPPORTS_FIELD_SIZING) return;
    const el = ref.current;
    if (!el) return;
    if (collapsed || !text) { el.style.height = ''; return; }
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 200)}px`;
  }, [text, collapsed]);
  const goalControl = text.trim() === '/goal' ? 'show' : text.trim() === '/goal pause' ? 'pause' : text.trim() === '/goal clear' ? 'clear' : null;
  const immediate = !!goalControl && !!goal?.controls.includes(goalControl) && !images.length && !videos.length && !notes.length && !references.length && !mentions.length;
  const queueFull = running && !immediate && queued.length >= MAX_QUEUED;
  const resolvingReference = referencePaste.pending > 0 || pickingReference || attachedReferences(references, notes).some(value => value.pending);
  const canSend = (hasContent || allowEmptySend) && !busy && !menuBusy && !disabled && !sendDisabled && preparing === 0 && !queueFull && !resolvingReference;
  useEffect(() => {
    if (autoFocus && !isTouch) ref.current?.focus();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoFocus, draftKey]);
  const sendPress = useRef<{ pointerId: number; x: number; y: number; moved: boolean } | null>(null);
  const suppressSendClick = useRef(false);
  const sendClickReset = useRef<number | null>(null);
  const composing = useRef(false);
  const pendingImeSend = useRef(false);
  const imeSendTask = useRef<number | null>(null);
  const imeFallbackTask = useRef<number | null>(null);
  // Touch ghost-click suppression tracks the physical tap gesture, so it must survive optimistic
  // `'new' -> 'optimistic:...'` draftKey transitions; only clear on unmount (or the next pointerdown).
  useEffect(() => () => {
    if (sendClickReset.current !== null) window.clearTimeout(sendClickReset.current);
    sendClickReset.current = null;
    sendPress.current = null;
    suppressSendClick.current = false;
  }, []);
  useEffect(() => () => {
    if (imeSendTask.current !== null) window.clearTimeout(imeSendTask.current);
    if (imeFallbackTask.current !== null) window.clearTimeout(imeFallbackTask.current);
    imeSendTask.current = imeFallbackTask.current = null;
    composing.current = pendingImeSend.current = false;
  }, [draftKey]);
  const modelQueueNotice = modelQueue
    ? {
        text: modelQueue.position === null ? t('composer.modelQueueWaiting') : t('composer.modelQueuePosition', modelQueue.position),
        message: modelQueue.message,
      }
    : null;

  const flushPendingImeSend = () => {
    if (!pendingImeSend.current || !ref.current) return;
    pendingImeSend.current = false;
    composing.current = false;
    const committedText = ref.current.value;
    flushSync(() => updateDraft({ text: committedText }));
    void submitRef.current();
  };

  const submit = async () => {
    if (referencePending()) { onError(t('references.pending')); return; }
    if (!canSend || sendingRef.current || pendingImeSend.current) return;
    if (composing.current) {
      // Keep this tap: blur asks the native IME to commit, and compositionend (or a short fallback
      // if the keyboard commits silently on blur) resumes the send without deadlocking the button.
      pendingImeSend.current = true;
      if (imeFallbackTask.current !== null) window.clearTimeout(imeFallbackTask.current);
      imeFallbackTask.current = window.setTimeout(() => {
        imeFallbackTask.current = null;
        flushPendingImeSend();
      }, IME_FALLBACK_MS);
      ref.current?.blur();
      return;
    }
    if (attachmentsBlocked && (images.length || videos.length)) return onError(attachmentsBlocked);
    if (uploadsBlocked && videos.length) return onError(uploadsBlocked);
    if (images.length && attachBlocked) return onError(attachBlocked);
    if (taker && (images.length || videos.length)) return onError(t('composer.takeoverAttachments'));
    commitNoteEdit(undefined, false);
    const sent: Draft = {
      text: draftRef.current.text,
      notes: [...draftRef.current.notes],
      references: [...(draftRef.current.references ?? [])],
      mentions: [...(draftRef.current.mentions ?? [])],
      images: [...draftRef.current.images],
      videos: [...(draftRef.current.videos ?? [])],
    };
    const attached = attachedReferences(sent.references ?? [], sent.notes).map(value => value.id);
    if (attached.length > 12) return onError(t('references.limit', 12));
    referencePaste.invalidate();
    setReferenceSignal(0);
    const owner = { scope };
    sendOwner.current = owner;
    setBusy(true);
    sendingRef.current = true;
    const message = asMessage(sent.text, sent.notes, sent.references, sent.images);
    const mark: Sending = { text: message, after: lastSent?.turnId ?? null };
    const sentFrom = draftKey;
    const delegate = Boolean(supervise && delegateMode);
    // Persist the in-flight marker so a mid-send reload still recovers an undelivered draft,
    // while immediately clearing the visible box so follow-up typing never sticks to sent text.
    const store = storage();
    if (sentFrom !== undefined && store) writeDraft(store, sentFrom, { ...sent, sending: mark });
    inFlight.current = null;
    const emptyDraft: Draft = { text: '', notes: [], references: [], mentions: [], images: [], videos: [] };
    draftRef.current = emptyDraft;
    if (sentFrom !== undefined) drafts.delete(sentFrom);
    setText('');
    setNotes([]);
    resetNoteEdit();
    setReferences([]);
    setMentions([]);
    setImages([]);
    setVideos([]);
    setVideoPreview(null);
    notifyDraftKeys();
    const slowTimer = setTimeout(() => setSlow(true), SLOW_SEND_MS);
    try {
      await sendTurnWithDelegate(async opts => {
        if (taker) await takeover!.go(taker.id, [message, taker.task?.trim()].filter(Boolean).join('\n\n'), attached);
        else await onSend(message, sent.images, sent.mentions, sent.videos, attached, opts);
      }, delegate, result => {
        if (result === 'failed' || owner.scope === scopeRef.current) dispatchDelegateMode(result);
      });
      if (owner.scope === scopeRef.current) {
        if (sentFrom !== undefined && sentFrom !== keyRef.current) keepDraft(sentFrom, null);
        if (keyRef.current !== undefined) keepDraft(keyRef.current, draftRef.current);
      } else if (sentFrom !== undefined) {
        keepDraft(sentFrom, null);
      }
      sent.images.forEach(image => URL.revokeObjectURL(image.previewUrl));
      sent.videos?.forEach(video => URL.revokeObjectURL(video.previewUrl));
    } catch {
      // Restore the unsent draft cleanly, preserving anything the user started typing meanwhile.
      const current = owner.scope === scopeRef.current ? draftRef.current : emptyDraft;
      const restored: Draft = {
        text: [sent.text, current.text].filter(s => s.trim()).join('\n\n'),
        notes: [...sent.notes, ...current.notes],
        references: mergeReferences(sent.references ?? [], current.references ?? []),
        mentions: [...(sent.mentions ?? []), ...(current.mentions ?? [])],
        images: [...sent.images, ...current.images],
        videos: [...(sent.videos ?? []), ...(current.videos ?? [])],
        sending: mark,
      };
      if (keyRef.current !== undefined && keyRef.current !== sentFrom && isOptimisticThreadId(keyRef.current)) {
        drafts.delete(keyRef.current);
      }
      if (owner.scope === scopeRef.current) {
        inFlight.current = mark;
        updateDraft(restored, false);
      }
      if (sentFrom !== undefined) keepDraft(sentFrom, restored);
    } finally {
      clearTimeout(slowTimer);
      if (sendOwner.current === owner) sendOwner.current = null;
      setSlow(false);
      sendingRef.current = false;
      setBusy(false);
      if (!isTouch) {
        ref.current?.focus();
      } else if (!hasDraftContent(draftRef.current)) {
        ref.current?.blur();
        setFocused(false);
      }
    }
  };
  const submitRef = useRef(submit);
  submitRef.current = submit;
  const compositionEnd = () => {
    composing.current = false;
    if (imeFallbackTask.current !== null) {
      window.clearTimeout(imeFallbackTask.current);
      imeFallbackTask.current = null;
    }
    if (!pendingImeSend.current) return;
    if (imeSendTask.current !== null) window.clearTimeout(imeSendTask.current);
    // Some IMEs emit their final input after compositionend. Read the committed DOM value and
    // latest submit in the next task; compositionend, rather than elapsed time, permits sending.
    imeSendTask.current = window.setTimeout(() => {
      imeSendTask.current = null;
      if (composing.current || !pendingImeSend.current) return;
      flushPendingImeSend();
    }, 0);
  };
  const endSendPress = (button: HTMLButtonElement, pointerId: number) => {
    if (button.hasPointerCapture(pointerId)) button.releasePointerCapture(pointerId);
    sendPress.current = null;
    sendClickReset.current = window.setTimeout(() => {
      sendClickReset.current = null;
      suppressSendClick.current = false;
    }, SEND_CLICK_SUPPRESS_MS);
  };
  const sendPointerDown = (e: ReactPointerEvent<HTMLButtonElement>) => {
    if (e.pointerType === 'mouse' || !canSend) return;
    // On phones, letting the button take focus can make the keyboard close and swallow the click.
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    suppressSendClick.current = true;
    sendPress.current = { pointerId: e.pointerId, x: e.clientX, y: e.clientY, moved: false };
  };
  const sendPointerMove = (e: ReactPointerEvent<HTMLButtonElement>) => {
    const press = sendPress.current;
    if (!press || press.pointerId !== e.pointerId) return;
    if (Math.hypot(e.clientX - press.x, e.clientY - press.y) > SEND_TAP_SLOP) press.moved = true;
  };
  const sendPointerUp = (e: ReactPointerEvent<HTMLButtonElement>) => {
    const press = sendPress.current;
    if (!press || press.pointerId !== e.pointerId) return;
    e.preventDefault();
    const target = document.elementFromPoint(e.clientX, e.clientY);
    const rect = e.currentTarget.getBoundingClientRect();
    const nearButton = e.clientX >= rect.left - SEND_TAP_SLOP && e.clientX <= rect.right + SEND_TAP_SLOP
      && e.clientY >= rect.top - SEND_TAP_SLOP && e.clientY <= rect.bottom + SEND_TAP_SLOP;
    endSendPress(e.currentTarget, e.pointerId);
    if (!press.moved && ((target && e.currentTarget.contains(target)) || nearButton)) void submit();
  };
  const sendPointerCancel = (e: ReactPointerEvent<HTMLButtonElement>) => {
    if (sendPress.current?.pointerId === e.pointerId) {
      endSendPress(e.currentTarget, e.pointerId);
    }
  };

  const menuKeyDown = (e: KeyboardEvent<HTMLTextAreaElement | HTMLInputElement>): boolean => {
    if (menuOpen && !isImeComposing(e)) {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        const step = e.key === 'ArrowDown' ? 1 : -1;
        revealSelection.current = true;
        if (selectable.length) setActive((i) => (i + step + selectable.length) % selectable.length);
        return true;
      }
      if (e.key === 'Enter' || e.key === 'Tab') {
        e.preventDefault();
        const row = selectable[active] ?? selectable[0];
        if (row) { if (e.key === 'Enter') enter(row); else choose(row); }
        return true;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        setAddOpen(false);
        setDismissed(true);
        ref.current?.focus();
        return true;
      }
    }
    return false;
  };

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (mentionOpen && !isImeComposing(e)) {
      if (e.key === 'Escape') { e.preventDefault(); setMentionDismissed(true); return; }
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); setMentionActive(i => (i + (e.key === 'ArrowDown' ? 1 : -1) + mentionRows.length) % mentionRows.length); return; }
      if (e.key === 'Enter' || e.key === 'Tab') { e.preventDefault(); chooseMention(mentionRows[mentionActive] ?? mentionRows[0]); return; }
    }
    if (menuKeyDown(e)) return;
    if (e.key === 'Escape' && onEscape && !isImeComposing(e)) {
      e.preventDefault();
      onEscape();
      return;
    }
    // Desktop: Enter sends, Shift+Enter inserts a newline. Touch keyboards get the send button instead.
    const fine = typeof window !== 'undefined' && window.matchMedia?.('(pointer: fine)').matches;
    if (fine && e.key === 'Enter' && !e.shiftKey && !isImeComposing(e)) {
      e.preventDefault();
      void submit();
    }
  };

  const onPaste = (e: ClipboardEvent<HTMLTextAreaElement>) => {
    const files = [...e.clipboardData.files];
    if (files.length) {
      e.preventDefault();
      void addFiles(files);
      return;
    }
    if (referencePaste.paste(e)) return;
    // Old copied passages remain notes, but their text alone never creates permission.
    const quote = pastedQuote(e.clipboardData.getData('text/plain'));
    if (!quote) return;
    e.preventDefault();
    const source = quote.threadId && quote.turnId ? quoteSource?.(quote.threadId, quote.turnId) : undefined;
    updateDraft({ notes: [...draftRef.current.notes, { id: noteId(), quote: quote.text, comment: '', ...(source ? { source } : {}) }] });
  };

  const hasFiles = (e: DragEvent) => [...e.dataTransfer.types].includes('Files');
  const onDrop = (e: DragEvent<HTMLDivElement>) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    setDragOver(false);
    void addFiles([...e.dataTransfer.files]);
  };

  return (
    <div className={`composer${voiceControls ? ' voice-composer' : ''}${className ? ` ${className}` : ''}`}>
      <div className="composer-anchor">
        {menuOpen && (
          <div className={`command-menu${addOpen && catalog !== 'all' ? ' catalog-menu' : ''}`} ref={paletteRef}>
            {addOpen && <label className="pop-search command-search"><IconSearch size={16} /><input ref={searchRef} autoFocus={!isTouch} aria-label={catalog === 'all' ? t('composer.searchAll') : catalog === 'skills' ? t('skills.search') : t('composer.searchActions')} placeholder={catalog === 'all' ? t('composer.searchAllPlaceholder') : catalog === 'skills' ? t('composer.searchSkillsPlaceholder') : t('composer.searchActionsPlaceholder')} value={addQuery} onChange={e => setAddQuery(e.target.value)} onKeyDown={menuKeyDown} /></label>}
            <div className="command-menu-list" role="listbox" aria-label={t('commands.kind.command')} ref={listRef}>
            {rows.map((row) => {
              if (row.type === 'heading') {
                return (
                  <div key={`h-${row.label}`} className="command-heading" role="presentation">
                    {row.label}
                  </div>
                );
              }
              const index = selectable.indexOf(row);
              const selected = index >= 0 && row === (selectable[active] ?? selectable[0]);
              const isAction = row.type === 'action';
              const plan = isAction && row.action.id === 'composer:plan';
              const writing = isAction && row.action.id === 'composer:writing';
              const delegateAction = isAction && row.action.id === 'composer:delegate';
              const persistentAction = isAction && row.action.id === 'composer:default-delegate';
              const inheritAction = isAction && row.action.id === 'composer:default-delegate-inherit';
              const goalLoopAction = isAction && row.action.id === 'composer:goal-loop';
              const checked = plan ? planMode?.active : writing ? writingMode?.active : delegateAction ? delegateMode : persistentAction ? persistentDelegate.active : goalLoopAction ? goalLoop?.active : undefined;
              const Icon = isAction ? row.action.id === 'composer:attach' ? IconPaperclip : row.action.id === 'composer:collaboration' ? IconAgents : plan ? IconList : writing ? IconPen : delegateAction || persistentAction ? IconFork : row.action.id.startsWith('composer:goal:') || goalLoopAction ? IconTarget : row.action.id === 'composer:supervise' || inheritAction ? IconRefresh : (ACTION_ICONS[row.action.id] ?? IconSlash) : row.command.kind === 'skill' ? IconSparkle : IconSlash;
              return (
                <button
                  key={isAction ? `a-${row.action.id}` : `c-${row.command.name}`}
                  type="button"
                  role="option"
                  aria-selected={selected}
                  aria-checked={checked}
                  disabled={isAction && row.action.disabled}
                  data-testid={persistentAction ? 'composer-default-delegate' : inheritAction ? 'composer-default-delegate-inherit' : undefined}
                  data-active={selected}
                  className={`command-item${selected ? ' active' : ''}`}
                  onPointerMove={e => { if (e.pointerType === 'mouse' && index >= 0) { revealSelection.current = false; setActive(index); } }}
                  // Keep focus in the input so the keyboard stays open on phones.
                  onMouseDown={e => e.preventDefault()}
                  onClick={() => choose(row)}
                >
                  <span className="command-icon">
                    <Icon size={16} />
                  </span>
                  <span className="command-content">{isAction ? (
                    <>
                      <span className="command-label">{row.action.label}</span>
                      <span className="command-desc">{row.action.hint}</span>
                    </>
                  ) : (
                    <>
                      <span className="command-name">
                        /{row.command.name}
                        {row.command.hint && <span className="command-hint"> {row.command.hint}</span>}
                      </span>
                      <span className="command-desc">{row.command.description}</span>
                    </>
                  )}</span>
                  {checked && <span className="command-check"><IconCheck size={16} /></span>}
                </button>
              );
            })}
            {!rows.length && <p className="pop-note">{t('composer.noMatch')}</p>}
            </div>
            {addOpen && catalog === 'skills' && actions.some(a => a.id === 'skills') && <button type="button" className="composer-menu-footer" onClick={() => { setAddOpen(false); setDismissed(true); onAction('skills'); }}>{t('composer.manageSkills')}<IconChevron size={14} /></button>}
          </div>
        )}

        {typeof banner === 'function' ? banner(takeDraft) : banner}
        {taker && <div className="takeover-note" role="status">
          <IconHand size={14} />
          <span>{t('composer.takeover', takeover!.from, taker.label)}</span>
          <button type="button" className="icon-btn" aria-label={t('composer.takeoverOff')} title={t('composer.takeoverOff')} onClick={() => setTakeoverOff(true)}><IconClose size={13} /></button>
        </div>}
        {goalState && goal?.live && <GoalCard goal={goalState} running={running} actions={goal.actions} controls={goal.controls} onAction={chooseGoal} />}
        <div
          ref={boxRef}
          className={`composer-box${dragOver ? ' drag-over' : ''}${collapsed ? ' collapsed' : ''}`}
          onPointerMove={(e) => {
            if (e.pointerType !== 'mouse') return;
            const r = e.currentTarget.getBoundingClientRect();
            e.currentTarget.style.setProperty('--lg-mx', `${e.clientX - r.left}px`);
            e.currentTarget.style.setProperty('--lg-my', `${e.clientY - r.top}px`);
          }}
          onPointerDownCapture={(e) => {
            if (sendClickReset.current !== null) window.clearTimeout(sendClickReset.current);
            sendClickReset.current = null;
            suppressSendClick.current = false;
            if (e.pointerType === 'mouse') return;
            if (boxPress.current !== null) window.clearTimeout(boxPress.current);
            boxPress.current = window.setTimeout(endBoxPress, 1500);
          }}
          onClickCapture={(e) => {
            if (boxPress.current !== null) window.setTimeout(endBoxPress, 0);
            // Queuing on pointerup unmounts the send button before the browser's compatibility
            // click arrives, sliding adjacent bar controls under the finger.
            if (e.detail !== 0 && suppressSendClick.current) {
              e.preventDefault();
              e.stopPropagation();
            }
          }}
          onFocus={() => {
            leaving.current?.();
            leaving.current = null;
            setFocused(true);
          }}
          onBlur={(e) => {
            // A tap on a button in the box moves the focus to it; the box stays whole so the
            // change of shape cannot pull the button out from under the finger.
            if (!ownsTarget(e.relatedTarget) && boxPress.current === null) leave();
          }}
          onDragOver={(e) => {
            if (!hasFiles(e)) return;
            e.preventDefault();
            setDragOver(true);
          }}
          onDragLeave={(e) => {
            if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragOver(false);
          }}
          onDrop={onDrop}
          onPaste={(e) => {
            if (e.defaultPrevented) return;
            const files = [...e.clipboardData.files];
            if (!files.length) return;
            e.preventDefault();
            void addFiles(files);
          }}
        >
          <span className="composer-sheen" aria-hidden="true" />
          {header && <div className="composer-context">{header}</div>}

          {modelQueueNotice && (
            <div className="queue model-queue" aria-label={t('composer.modelQueue')} aria-live="polite">
              <div className="queue-item model-queue-item">
                <span className="queue-badge">{t('composer.modelQueue')}</span>
                <span className="queue-text model-queue-text" title={modelQueueNotice.message ?? modelQueueNotice.text}>{modelQueueNotice.text}</span>
              </div>
            </div>
          )}

          {queued.length > 0 && (
            <div className="queue" aria-label={t('composer.queued')}>
              {queued.map((q) => (
                <div key={q.id} className="queue-entry">
                <div className="queue-item">
                  <span className={`queue-badge${q.error ? ' failed' : ''}`}>{t(q.error ? 'composer.notSent' : 'composer.queue')}</span>
                  <span className={`queue-text${q.channel?.parts ? ' parts' : ''}`} title={referencePreview(q.text)}>
                    {q.channel?.parts ? channelRows(q.channel, q.text).map((row, index) => <span key={index} className={row.kind === 'note' ? 'muted' : undefined}>{index > 0 && ' · '}{row.text}</span>) : referencePreview(q.text) || (q.targets?.length ? t('app.collab') : q.files ? t('uploads.file') : q.videos ? t('videos.video') : t('images.image'))}
                    {q.images > 0 && q.text && <span className="muted"> · {t('composer.images', q.images)}</span>}
                    {!!q.videos && <span className="muted"> · {t('composer.videos', q.videos!)}</span>}
                    {!!q.files && <span className="muted"> · {t('composer.files', q.files!)}</span>}
                  </span>
                  {!!q.targets?.length && <span className="queue-targets" title={t('composer.queueTargets', q.targets.join(', '))} aria-label={t('composer.queueTargets', q.targets.join(', '))}><span className="queue-target-names">@{q.targets.join(', ')}</span><span className="queue-target-count">{t('composer.queueTargetCount', q.targets.length)}</span></span>}
                  <button type="button" className="queue-now" title={t(q.error ? 'common.retry' : 'composer.sendNowHint')} onClick={() => onSendQueuedNow(q.id)}>
                    {t(q.error ? 'common.retry' : 'composer.sendNow')}
                  </button>
                  <button type="button" className="queue-remove" aria-label={t('composer.editQueued')} title={t('composer.edit')} onClick={() => void editQueued(q.id)}>
                    <IconEdit size={13} />
                  </button>
                  <button type="button" className="queue-remove" aria-label={t('composer.cancelQueued')} onClick={() => onRemoveQueued(q.id)}>
                    <IconClose size={13} />
                  </button>
                </div>
                {q.error && <div className="queue-error" role="alert" title={t('composer.queueFailed', q.error)}><span className="queue-error-text">{t('composer.queueFailed', q.error)}</span></div>}
                </div>
              ))}
            </div>
          )}

          {(images.length > 0 || videos.length > 0 || preparing > 0) && (
            <div className="attachments" aria-label={t('composer.attachments')}>
              {images.map((img) => (
                <div key={img.id} className="attachment">
                  <button
                    type="button"
                    className="attachment-view"
                    aria-label={t('preview.label', img.name)}
                    title={t('files.preview')}
                    onClick={() => setPreview(img)}
                  >
                    <img src={img.previewUrl} alt={img.name} />
                  </button>
                  <button type="button" className="attachment-remove" aria-label={t('composer.remove', img.name)} onClick={() => removeImage(img.id)}>
                    <IconClose size={12} />
                  </button>
                </div>
              ))}
              {videos.map(video => <div key={video.id} className="attachment video-attachment">
                {isPlayable(video)
                  ? <button type="button" className="video-card" aria-label={t('composer.previewVideo', video.name)} onClick={() => setVideoPreview(video)}>
                    <IconPlay size={20} /><span><span className="video-name">{video.name}</span><span className="video-size">{t('videos.video')} · {sizeLabel(video.file.size)}</span></span>
                  </button>
                  : <div className="video-card file-card" title={video.name}>
                    <IconFile size={20} /><span><span className="video-name">{video.name}</span><span className="video-size">{sizeLabel(video.file.size)}</span></span>
                  </div>}
                <button type="button" className="attachment-remove" aria-label={t('composer.remove', video.name)} onClick={() => { URL.revokeObjectURL(video.previewUrl); setVideos(current => current.filter(v => v.id !== video.id)); }}><IconClose size={12} /></button>
              </div>)}
              {Array.from({ length: preparing }, (_, i) => (
                <div key={`p-${i}`} className="attachment pending" aria-label={t('composer.processing')} />
              ))}
            </div>
          )}

          <ReferenceChips references={references} onRemove={id => updateDraft({ references: (draftRef.current.references ?? []).filter(value => value.id !== id) })} />
          {notes.length > 0 && (
            <div className="notes" aria-label={t('composer.notes', notes.length)}>
              {notes.map((n, i) => {
                const imgLabel = n.image ? noteImageLabel(n.image, t('composer.quotedImage')) : '';
                const imgFile = n.image?.kind === 'file' ? n.image.path : n.image?.kind === 'url' ? n.image.url : n.file;
                const boundImages = (n.attachedImageIds ?? [])
                  .map((imgId) => {
                    const idx = images.findIndex((img) => img.id === imgId);
                    return idx >= 0 ? { image: images[idx], index: idx + 1 } : null;
                  })
                  .filter((entry): entry is { image: PreparedImage; index: number } => entry !== null);
                const editing = editingNoteId === n.id;
                return (
                <div key={n.id} className={`note-strip${n.image ? ' has-thumb' : ''}${editing ? ' editing' : ''}`}>
                  <span className="note-num">{i + 1}</span>
                  {n.image && (
                    <NoteImageThumb
                      image={n.image}
                      loadFile={noteImages?.loadFile}
                      loadImage={noteImages?.loadImage}
                      onOpen={(url, name) => setNotePreview({ noteId: n.id, url, name })}
                    />
                  )}
                  <span
                    className={`note-body${editing ? ' editing' : ''}`}
                    onMouseDown={(e) => {
                      if (!editing) e.preventDefault();
                    }}
                    onClick={() => {
                      if (!editing) startNoteEdit(n.id);
                    }}
                  >
                    {imgFile && <span className="note-file" title={imgFile}>{imgFile}</span>}
                    <span className="note-quote" title={n.quote || imgLabel}>
                      {n.quote || imgLabel}
                    </span>
                    {editing ? (
                      <input
                        ref={noteEditInputRef}
                        type="text"
                        className="note-edit-input"
                        value={editingComment}
                        placeholder={t('composer.noteCommentPlaceholder')}
                        aria-label={t('composer.editNoteComment')}
                        onChange={(e) => changeNoteEdit(e.target.value)}
                        onCompositionStart={() => { noteEditComposingRef.current = true; }}
                        onCompositionEnd={(e) => {
                          noteEditComposingRef.current = false;
                          changeNoteEdit(e.currentTarget.value);
                        }}
                        onBlur={() => blurNoteEdit(n.id)}
                        onKeyDown={(e) => {
                          const action = classifyNoteEditKey(e, noteEditComposingRef.current);
                          if (action === 'commit') {
                            e.preventDefault();
                            commitNoteEdit(n.id);
                            ref.current?.focus();
                          } else if (action === 'cancel') {
                            e.preventDefault();
                            e.stopPropagation();
                            cancelNoteEdit();
                          }
                        }}
                      />
                    ) : (
                      n.comment && <span className="note-comment">{n.comment}</span>
                    )}
                  </span>
                  {boundImages.length > 0 && (
                    <button
                      type="button"
                      className="note-attached-chip with-thumbs"
                      aria-label={t('composer.noteAttachedLabel', boundImages.length)}
                      title={t('files.preview')}
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={() => setPreview(boundImages[0].image)}
                    >
                      <span className="note-attached-thumbs">
                        {boundImages.slice(0, 3).map((entry) => (
                          <img key={entry.image.id} src={entry.image.previewUrl} alt="" draggable={false} />
                        ))}
                      </span>
                      <IconImage size={11} />
                      <span>{t('composer.noteAttached', boundImages.length)}</span>
                    </button>
                  )}
                  <span className="note-actions">
                    <button
                      type="button"
                      className="note-edit-btn"
                      aria-label={t('composer.editNoteComment')}
                      title={t('composer.editNoteComment')}
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={() => {
                        if (editing) {
                          commitNoteEdit(n.id);
                          ref.current?.focus();
                        } else {
                          startNoteEdit(n.id);
                        }
                      }}
                    >
                      <IconEdit size={13} />
                    </button>
                    <button
                      type="button"
                      className="quote-remove"
                      aria-label={t('composer.removeNote', i + 1)}
                      title={t('composer.removeNoteTitle')}
                      onClick={() => {
                        if (noteEditRef.current.id === n.id) resetNoteEdit();
                        if (notePreview?.noteId === n.id) setNotePreview(null);
                        const next = removeDraftNote(draftRef.current.notes, draftRef.current.images, n.id);
                        next.removedImages.forEach((img) => URL.revokeObjectURL(img.previewUrl));
                        updateDraft({ notes: next.notes, images: next.images });
                      }}
                    >
                      <IconClose size={13} />
                    </button>
                  </span>
                </div>
                );
              })}
            </div>
          )}

          {mentionOpen && <div ref={mentionListRef} className="coord-mention-menu" role="listbox" aria-label={t('collab.choose')}>
            {(['member', 'agent'] as const).map(kind => <div key={kind}>
              {mentionRows.some(m => m.kind === kind) && <div className="coord-caption">
                <span>{kind === 'member' ? t('composer.thisCollab') : t('composer.newMember')}</span>
                {kind === mentionRows[0]?.kind && <button type="button" className="icon-btn" aria-label={t('composer.noMention')} title={t('composer.noMentionHint')} onClick={() => { setMentionDismissed(true); ref.current?.focus(); }}><IconClose size={13} /></button>}
              </div>}
              {mentionRows.map((m, i) => m.kind === kind && (
                <button type="button" role="option" aria-selected={i === mentionActive} className={`pop-item compact${i === mentionActive ? ' selected' : ''}`} key={`${m.kind}:${m.id}`} onClick={() => chooseMention(m)}>
                  <span className="pop-item-icon">{mentionIcon?.(m) ? <AgentMark path={mentionIcon(m)!} size={16} /> : null}</span>
                  <span className="pop-item-text"><span className="pop-item-label">{m.label}</span><small className="pop-item-hint">{kind === 'member' ? t('collab.appendTask') : t('composer.createMember')}</small></span>
                </button>
              ))}
            </div>)}
          </div>}
          <textarea
            ref={ref}
            rows={1}
            value={text}
            placeholder={dragOver ? t('composer.drop') : delegateMode && supervise ? t('composer.delegatePlaceholder') : collapsed && running ? t('composer.appendOne') : placeholder}
            onChange={(e) => { updateDraft({ text: e.target.value }, false); readSelection(e.target); }}
            onCompositionStart={() => { composing.current = true; }}
            onCompositionEnd={compositionEnd}
            onSelect={(e) => readSelection(e.currentTarget)}
            onKeyDown={onKeyDown}
            onPaste={onPaste}
            disabled={disabled}
            aria-label={t('composer.message')}
            aria-expanded={menuOpen || mentionOpen}
            aria-autocomplete="list"
          />
          {argHint && ghostStyle && <div className="composer-ghost" aria-hidden="true" style={ghostStyle}>
            <span className="composer-ghost-typed">{text}</span>{text.endsWith(' ') ? '' : ' '}{argHint}
          </div>}

          {/* One line per agent brought in: what is written there is for that one alone. */}
          {mentions.length > 0 && (
            <div className="coord-rows">
              {mentions.map((m, i) => (
                <div className="coord-row" key={`${m.kind}:${m.id}:${i}`}>
                  <span className="coord-row-name" title={m.label}>@{m.name ?? m.label}</span>
                  {m.kind === 'agent' && (
                    <Popover label={t('composer.memberDir')} triggerClassName={`coord-row-where${m.cwd ? ' set' : ''}`} triggerTitle={m.cwd ?? t('composer.pickDir')} triggerLabel={t('composer.pickDir')}
                      trigger={<>
                        {m.machine ? <IconComputer size={14} /> : <IconFolder size={14} />}
                        {m.machine && <span className="coord-row-machine">{m.machine}</span>}
                        {(m.cwd || m.machine) && <span className="coord-row-dir">{m.cwd ? m.cwd.split('/').pop() : t('composer.pickDirShort')}</span>}
                      </>}>
                      {close => <>
                        {(m.directories ?? mentionDirectories).map(dir => <button className="pop-item compact" role="menuitemradio" aria-checked={m.cwd === dir} key={dir} onClick={() => { setMentions(prev => prev.map(v => v === m ? { ...v, cwd: dir } : v)); close(); }}>{dir}</button>)}
                        {m.host && onBrowseMentionDir && <button className="pop-item compact" onClick={() => { close(); onBrowseMentionDir(m, cwd => setMentions(prev => prev.map(v => v.kind === m.kind && v.id === m.id ? { ...v, cwd } : v))); }}>{t('composer.browseDir')}</button>}
                      </>}
                    </Popover>
                  )}
                  <span className="coord-row-tools">{m.kind === 'agent' && mentionExtra?.(m)}</span>
                  <button type="button" className="icon-btn coord-row-close" aria-label={t('composer.remove', m.label)} onClick={() => setMentions(prev => prev.filter(v => v !== m))}><IconClose size={13} /></button>
                  <textarea
                    ref={(el) => { taskRefs.current[i] = el; }}
                    rows={1}
                    value={m.task ?? ''}
                    placeholder={taker ? t('composer.takeoverTask') : t('composer.taskPlaceholder')}
                    aria-label={t('composer.taskFor', m.label)}
                    disabled={disabled}
                    onChange={(e) => { const task = e.target.value; setMentions(prev => prev.map(v => v === m ? { ...v, task } : v)); }}
                    onKeyDown={(e) => {
                      // Enter leaves the line for the message; a task is one line of intent, not an essay.
                      if (e.key === 'Enter' && !e.shiftKey && !isImeComposing(e)) { e.preventDefault(); ref.current?.focus(); }
                    }}
                  />
                </div>
              ))}
            </div>
          )}

          <div className="composer-bar">
            <input
              ref={fileRef}
              type="file"
              accept={uploadsBlocked ? 'image/*' : undefined}
              multiple
              hidden
              onChange={(e) => {
                void addFiles([...(e.target.files ?? [])]);
                e.target.value = ''; // so picking the same file again fires a change
              }}
            />
            {directAttach ? (
              <button
                ref={addRef}
                type="button"
                className="tool-btn icon-only composer-add"
                aria-label={t('actions.forkAddImage')}
                title={attachBlocked ? t('composer.attachBlocked', attachBlocked) : attachNote ?? t('actions.forkAddImage')}
                disabled={disabled || menuBusy || busy || Boolean(attachmentsBlocked) || (Boolean(uploadsBlocked) && Boolean(attachBlocked))}
                onClick={() => fileRef.current?.click()}
              >
                <IconPlus size={20} />
              </button>
            ) : narrow ? <Popover
              triggerRef={addRef}
              label={t('composer.addAndMode')}
              triggerClassName={`tool-btn icon-only composer-add${collaborationActive ? ' on' : ''}`}
              triggerLabel={t('composer.addAndMode')}
              triggerTitle={t('composer.addAndModeHint')}
              panelClassName="composer-add-menu"
              trigger={<IconPlus size={20} />}
              disabled={disabled || menuBusy || busy}
            >
              {close => <ComposerMenu close={close} commands={commands} planMode={planMode} writingMode={writingMode} goal={goal} running={running}
                collaboration={collaboration ? { active: !!collaborationActive, open: () => setCollaborationSignal(value => value + 1) } : undefined}
                attachDisabled={Boolean(attachmentsBlocked)}
                attachTitle={attachBlocked ? t('composer.attachBlocked', attachBlocked) : attachNote ?? t('composer.attachHint')}
                onReference={referenceSource ? () => openReferences() : undefined}
                onAttach={() => fileRef.current?.click()} onGoal={chooseGoal} delegateMode={supervise ? { active: delegateMode, onChange: active => dispatchDelegateMode({ type: 'set', active }) } : undefined}
                defaultDelegateMode={persistentDelegate.supported ? { active: persistentDelegate.active, disabled: persistentDelegate.busy || !persistentDelegate.loaded, onChange: active => void persistentDelegate.setActive(active), overridden: persistentDelegate.overridden, onInherit: () => void persistentDelegate.setActive(null) } : undefined}
                onSupervise={supervise ? chooseSupervise : undefined} goalLoop={goalLoop} onBrowse={browse} />}
            </Popover> : <button ref={addRef} type="button" className={`tool-btn icon-only composer-add${collaborationActive ? ' on' : ''}`}
              aria-label={t('composer.addAndMode')} aria-haspopup="listbox" aria-expanded={addOpen} title={t('composer.addActionsSkills')} disabled={disabled || menuBusy || busy}
              onClick={() => { setCatalog('all'); setAddQuery(''); setAddOpen(!addOpen); setDismissed(true); }}><IconPlus size={20} /></button>}
            {referenceSource && <Popover key={scope} label={referenceSource.larkOnly ? t('references.larkOpen') : t('references.add')} triggerLabel={referenceSource.larkOnly ? t('references.larkOpen') : t('references.add')} triggerTitle={referenceSource.larkOnly ? t('references.larkOpen') : undefined} triggerClassName="tool-btn icon-only"
              trigger={<span aria-hidden="true">@</span>} openSignal={referenceSignal} panelClassName="context-picker-panel" disabled={disabled || busy}>
              {close => <ReferencePicker source={referenceSource} scope={scope} initialQuery={referenceQuery} agents={mentionOptions.filter(m => !mentions.some(v => v.id === m.id && v.kind === m.kind))}
                onPending={value => { if (scopeRef.current === scope) setPickerPending(value); }}
                onAgent={agent => { close(); chooseMention(agent); }} onPick={reference => { if (scopeRef.current !== scope) return; close(); chooseReference(reference); }} onDispatched={close} />}
            </Popover>}
            {!collapsed && left}
            {/* Only active modes take space; their compact marks can turn them off. */}
            {planMode?.active && (
              <button
                type="button"
                className="plan-pill"
                aria-label={t('composer.planExit')}
                title={t('composer.planExit')}
                onClick={() => planMode.onChange(false)}
              >
                <IconList size={15} />
                <span>{t('composer.planPill')}</span>
                <IconClose size={13} />
              </button>
            )}
            {supervise && delegateMode && <DelegatePill onExit={() => dispatchDelegateMode('off')} />}
            <div className="spacer" />
            {!collapsed && right}
            {composerActions}
            {running && !slow && (
              <button className="send-btn stop" onClick={onStop} aria-label={t('composer.stop')} title={t('composer.stopTurn')}>
                <IconStop size={16} />
              </button>
            )}
            {/* While a turn runs the send button appears on the right once there is something to queue;
                the composer's click-capture guard suppresses any ghost click sliding onto stop after send unmounts. */}
            {(voiceControls ? hasContent || slow : !running || hasContent || slow) && (
              <button
                className={`send-btn${slow ? ' sending' : ''}`}
                onPointerDown={sendPointerDown}
                onPointerMove={sendPointerMove}
                onPointerUp={sendPointerUp}
                onPointerCancel={sendPointerCancel}
                onClick={() => { void submit(); }}
                disabled={!canSend}
                aria-label={slow ? t('composer.sending') : taker ? t('composer.takeoverSend', taker.label) : running && !immediate ? t('composer.queueSend') : sendLabel ? sendLabel(hasContent) : t('common.send')}
                title={slow ? t('composer.sendingEllipsis') : taker ? t('composer.takeoverSend', taker.label) : queueFull ? t('composer.queueMax', MAX_QUEUED) : running ? immediate ? t('composer.goalNow') : t('composer.afterTurn') : sendLabel?.(hasContent)}
              >
                {slow ? <span className="send-spinner" aria-hidden="true" /> : <IconSend size={16} />}
              </button>
            )}
          </div>
        </div>
      </div>
      {voiceControls}
      {collaboration?.(mention => chooseMention(mention, false), mentions, addRef, collaborationSignal)}
      {videoPreview && <VideoPreview url={videoPreview.previewUrl} name={videoPreview.name} onClose={() => setVideoPreview(null)} />}
      {preview && <Lightbox url={preview.previewUrl} name={preview.name} onClose={() => setPreview(null)} />}
      {notePreview && <Lightbox url={notePreview.url} name={notePreview.name} onClose={() => setNotePreview(null)} />}
    </div>
  );
}
