import { useState } from 'react';
import { createPortal } from 'react-dom';
import type { Api, WorktreeCandidate, WorktreeCleanupRecord, WorktreeCleanupPreview, WorkdirsConfig } from '../api';
import { ApiError } from '../api';
import { t } from '../i18n';
import { folderName } from '../paths';
import { DirectoryPicker } from './DirectoryPicker';
import { Dialog } from './Dialog';
import { Popover } from './Popover';
import { IconCheck, IconChevron, IconFolder, IconRestore } from './icons';
import './worktree-cleanup.css';

const REPO_STORAGE_KEY = 'calli.worktreeCleanup.repo';
const RETENTION_OPTIONS = [0, 1, 3, 7, 14, 30, 90];

function rememberedRepo(): string {
  try {
    return localStorage.getItem(REPO_STORAGE_KEY) ?? '';
  } catch {
    return '';
  }
}

function rememberRepo(path: string): void {
  try {
    localStorage.setItem(REPO_STORAGE_KEY, path);
  } catch {
    // Private browsing or a full storage quota only loses the convenience default.
  }
}

const REASON_KEYS = {
  'main-checkout': 'worktreeCleanup.reason.main-checkout',
  'daemon-cwd': 'worktreeCleanup.reason.daemon-cwd',
  'active-thread': 'worktreeCleanup.reason.active-thread',
  dirty: 'worktreeCleanup.reason.dirty',
  'ignored-files': 'worktreeCleanup.reason.ignored-files',
  unmerged: 'worktreeCleanup.reason.unmerged',
  'head-changed': 'worktreeCleanup.reason.head-changed',
  'ancestry-unknown': 'worktreeCleanup.reason.ancestry-unknown',
  'base-unknown': 'worktreeCleanup.reason.base-unknown',
  'too-recent': 'worktreeCleanup.reason.too-recent',
  missing: 'worktreeCleanup.reason.missing',
  'unknown-head': 'worktreeCleanup.reason.unknown-head',
  locked: 'worktreeCleanup.reason.locked',
  prunable: 'worktreeCleanup.reason.prunable',
  bare: 'worktreeCleanup.reason.bare',
  'not-directory': 'worktreeCleanup.reason.not-directory',
  'status-unknown': 'worktreeCleanup.reason.status-unknown',
  'age-unknown': 'worktreeCleanup.reason.age-unknown',
  'not-registered': 'worktreeCleanup.reason.not-registered',
  'thread-state-unknown': 'worktreeCleanup.reason.thread-state-unknown',
} as const;

function reasonLabel(reason: string): string {
  const key = REASON_KEYS[reason as keyof typeof REASON_KEYS];
  return key ? t(key) : reason;
}

function errorText(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  if (error instanceof ApiError) {
    if (/repo must be a git checkout/.test(message)) return t('worktreeCleanup.notRepo');
    if (/not in allowed workdirs/.test(message)) return t('worktreeCleanup.forbidden');
  }
  return message;
}

function formatTime(value: string): string {
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? new Date(ms).toLocaleString() : value;
}

function threadLabel(item: WorktreeCandidate): string | null {
  if (item.threadState === 'running') return t('worktreeCleanup.threadRunning');
  if (item.threadState === 'waiting') return t('worktreeCleanup.threadWaiting');
  if (item.threadState === 'open') return t('worktreeCleanup.threadOpen');
  return null;
}

function recordStatus(record: WorktreeCleanupRecord): string | null {
  if (record.status === 'failed') return t('worktreeCleanup.recordFailed');
  if (record.status === 'pending') return t('worktreeCleanup.recordPending');
  if (record.restoredAt && record.restorePath) return t('worktreeCleanup.restoredTo', record.restorePath);
  return null;
}

/**
 * Settings → General → Worktree cleanup. The repository scan starts only after the button is
 * pressed. The audit history arrives with that preview instead of adding work to settings open.
 */
export function WorktreeCleanupSection({ api }: { api: Api }) {
  const [repo, setRepo] = useState(rememberedRepo);
  const [roots, setRoots] = useState<string[]>([]);
  const [picking, setPicking] = useState(false);
  const [preview, setPreview] = useState<WorktreeCleanupPreview | null>(null);
  const [minAgeDays, setMinAgeDays] = useState(3);
  const [scanning, setScanning] = useState(false);
  const [cleaning, setCleaning] = useState(false);
  const [restoringId, setRestoringId] = useState<string | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [confirming, setConfirming] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  const applyPreview = (next: WorktreeCleanupPreview) => {
    setPreview(next);
    setSelected(new Set(next.safe.map((item) => item.path)));
  };

  const executeScan = async (target: string, age: number) => {
    const next = await api.worktreeCleanupPreview(target, age);
    rememberRepo(next.repoRoot);
    setRepo(next.repoRoot);
    applyPreview(next);
  };

  const scanPath = async (target: string, age = minAgeDays) => {
    if (scanning || cleaning) return;
    setScanning(true);
    setError('');
    setNotice('');
    try {
      await executeScan(target, age);
    } catch (err) {
      setPreview(null);
      setSelected(new Set());
      setError(errorText(err));
    } finally {
      setScanning(false);
    }
  };

  const openPicker = async () => {
    setError('');
    try {
      const config = await api.workdirs();
      setRoots(config.workdirs ?? []);
      setPicking(true);
    } catch (err) {
      setError(errorText(err));
    }
  };

  const scan = async () => {
    if (scanning || cleaning) return;
    if (repo) {
      await scanPath(repo);
      return;
    }
    setScanning(true);
    setError('');
    setNotice('');
    try {
      const config = await api.workdirs();
      const nextRoots = config.workdirs ?? [];
      setRoots(nextRoots);
      if (nextRoots.length === 1) await executeScan(nextRoots[0], minAgeDays);
      else setPicking(true);
    } catch (err) {
      setPreview(null);
      setError(errorText(err));
    } finally {
      setScanning(false);
    }
  };

  const changeRetention = (age: number, close: () => void) => {
    close();
    if (age === minAgeDays) return;
    setMinAgeDays(age);
    if (repo && preview) void scanPath(repo, age);
  };

  const toggle = (path: string) => {
    setSelected((before) => {
      const next = new Set(before);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  };

  const allSelected = Boolean(preview?.safe.length) && selected.size === preview!.safe.length;
  const toggleAll = () => {
    if (!preview) return;
    setSelected(allSelected ? new Set() : new Set(preview.safe.map((item) => item.path)));
  };

  const removeSelected = async () => {
    if (!preview || selected.size === 0 || cleaning) return;
    const paths = preview.safe.filter((item) => selected.has(item.path)).map((item) => item.path);
    if (paths.length === 0) return;
    setCleaning(true);
    setError('');
    setNotice('');
    try {
      const result = await api.cleanupWorktrees({
        repo: preview.repoRoot,
        paths,
        minAgeDays,
        confirm: true,
      });
      setNotice(t('worktreeCleanup.applyResult', result.removedCount, result.protectedCount, result.failedCount));
      if (result.removedCount > 0) {
        setHistoryOpen(true);
        // Even if the follow-up scan fails, never leave a just-removed path selected for retry.
        const removedPaths = new Set(result.removed.map((item) => item.path));
        setPreview((before) => before ? { ...before, history: result.history, safe: before.safe.filter((item) => !removedPaths.has(item.path)) } : before);
        setSelected((before) => new Set([...before].filter((path) => !removedPaths.has(path))));
      }
      // A fresh scan also shows a path blocked at the second check and any new dirty state.
      try {
        await executeScan(preview.repoRoot, minAgeDays);
      } catch (err) {
        setPreview((before) => before ? { ...before, history: result.history } : before);
        setError(errorText(err));
      }
      setConfirming(false);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setCleaning(false);
    }
  };

  const restore = async (record: WorktreeCleanupRecord) => {
    if (restoringId) return;
    setRestoringId(record.id);
    setError('');
    setNotice('');
    try {
      const result = await api.restoreWorktree(record.id);
      setPreview((before) => before ? { ...before, history: result.history } : before);
      setNotice(result.alreadyRestored
        ? t('worktreeCleanup.restoreAlready')
        : t('worktreeCleanup.restoredTo', result.path));
    } catch (err) {
      setError(errorText(err));
    } finally {
      setRestoringId(null);
    }
  };

  const history = preview?.history ?? [];
  const busy = scanning || cleaning;

  return <section className="wt-cleanup" aria-label={t('worktreeCleanup.title')}>
    <div className="personal-setting-line general-setting-line wt-cleanup-head">
      <span>{t('worktreeCleanup.title')}<small>{t('worktreeCleanup.hint')}</small></span>
      <span className="wt-cleanup-head-actions">
        {repo && <button type="button" className="text-btn wt-cleanup-repo" title={`${t('worktreeCleanup.changeRepo')}: ${repo}`}
          aria-label={`${t('worktreeCleanup.changeRepo')}: ${repo}`} disabled={busy} onClick={() => void openPicker()}>
          <IconFolder size={14} /><span>{folderName(repo)}</span>
        </button>}
        {!repo && <button type="button" className="icon-btn wt-cleanup-repo-pick" title={t('worktreeCleanup.chooseRepo')}
          aria-label={t('worktreeCleanup.chooseRepo')} disabled={busy} onClick={() => void openPicker()}>
          <IconFolder size={15} />
        </button>}
        <button type="button" className="context-btn wt-cleanup-scan" disabled={busy} onClick={() => void scan()}>
          {scanning ? t('worktreeCleanup.scanning') : preview ? t('worktreeCleanup.scanAgain') : t('worktreeCleanup.scan')}
        </button>
      </span>
    </div>
    {!repo && <p className="wt-cleanup-repo-hint">{t('worktreeCleanup.repoHint')}</p>}

    {preview && <div className="wt-cleanup-body">
      <div className="wt-cleanup-summary-row">
        <p className="wt-cleanup-summary" role="status">
          {t('worktreeCleanup.summary', preview.safe.length, preview.protected.length)}
          {preview.baseBranch && <small>{t('worktreeCleanup.base', preview.baseBranch)}</small>}
        </p>
        <Popover label={t('worktreeCleanup.retention', minAgeDays)} triggerLabel={t('worktreeCleanup.retentionHint')}
          placement="below" align="end" disabled={busy}
          triggerClassName="text-btn wt-retention-trigger"
          trigger={<>{t('worktreeCleanup.retention', minAgeDays)}<IconChevron size={12} open /></>}>
          {close => RETENTION_OPTIONS.map(days => <button key={days} type="button" className="pop-item compact"
            role="menuitemradio" aria-checked={minAgeDays === days} onClick={() => changeRetention(days, close)}>
            <span className="pop-item-label">{t('worktreeCleanup.retention', days)}</span>
            <span className="pop-item-check">{minAgeDays === days && <IconCheck size={14} />}</span>
          </button>)}
        </Popover>
      </div>
      <p className="wt-cleanup-retention-hint">{t('worktreeCleanup.retentionHint')}</p>

      <div className="wt-cleanup-section">
        <div className="wt-cleanup-section-head">
          <h4>{t('worktreeCleanup.safeTitle')}<span>{preview.safe.length}</span></h4>
          {preview.safe.length > 0 && <button type="button" className="text-btn" onClick={toggleAll}>
            {allSelected ? t('worktreeCleanup.clearSelection') : t('worktreeCleanup.selectAll')}
          </button>}
        </div>
        {preview.safe.length === 0
          ? <p className="wt-cleanup-empty">{t('worktreeCleanup.safeEmpty')}</p>
          : <ul className="wt-items wt-safe-items">
            {preview.safe.map(item => {
              const checked = selected.has(item.path);
              return <li key={item.path}>
                <button type="button" role="checkbox" aria-checked={checked} className={`wt-item wt-safe-item${checked ? ' selected' : ''}`}
                  aria-label={`${checked ? t('worktreeCleanup.clearSelection') : t('worktreeCleanup.selectAll')}: ${item.path}`}
                  onClick={() => toggle(item.path)}>
                  <span className="wt-check" aria-hidden="true">{checked && <IconCheck size={12} />}</span>
                  <span className="wt-item-copy">
                    <span className="wt-item-path" title={item.path}>{item.path}</span>
                    <small>{item.branch ?? 'HEAD'} · {item.shortSha} · {t('worktreeCleanup.ageDays', item.ageDays)}</small>
                  </span>
                </button>
              </li>;
            })}
          </ul>}
        {preview.safe.length > 0 && <div className="wt-cleanup-apply-row">
          <button type="button" className="primary wt-cleanup-apply" disabled={selected.size === 0 || busy}
            onClick={() => setConfirming(true)}>
            {t('worktreeCleanup.apply', selected.size)}
          </button>
        </div>}
      </div>

      <div className="wt-cleanup-section wt-protected-section">
        <h4>{t('worktreeCleanup.protectedTitle')}<span>{preview.protected.length}</span></h4>
        {preview.protected.length > 0 && <ul className="wt-items wt-protected-items">
          {preview.protected.map(item => {
            const threadState = threadLabel(item);
            return <li className="wt-item wt-protected-item" key={item.path}>
              <div className="wt-item-copy">
                <span className="wt-item-path" title={item.path}>{item.path}</span>
                <small>{item.branch ?? 'HEAD'} · {item.shortSha} · {t('worktreeCleanup.ageDays', item.ageDays)}</small>
                {(item.threadTitle || item.threadId) && <small className="wt-thread">
                  {item.threadTitle || item.threadId}{threadState ? ` · ${threadState}` : ''}
                </small>}
                <ul className="wt-reasons" aria-label={t('worktreeCleanup.protectedTitle')}>
                  {item.reasons.map(reason => <li key={reason} className={`wt-reason reason-${reason}`}>{reasonLabel(reason)}</li>)}
                </ul>
              </div>
            </li>;
          })}
        </ul>}
      </div>
    </div>}

    {notice && <p className="wt-cleanup-notice" role="status">{notice}</p>}
    {error && <p className="panel-error wt-cleanup-error" role="alert">{error}</p>}

    {preview && <div className="wt-cleanup-history">
      <button type="button" className="text-btn wt-history-toggle" aria-expanded={historyOpen}
        onClick={() => setHistoryOpen(open => !open)}>
        {historyOpen ? t('worktreeCleanup.historyHide') : t('worktreeCleanup.historyCount', history.length)}
        <IconChevron size={12} open={historyOpen} />
      </button>
      {historyOpen && (history.length === 0
        ? <p className="wt-cleanup-empty">{t('worktreeCleanup.historyEmpty')}</p>
        : <ul className="wt-history-list">
          {history.map(record => {
            const status = recordStatus(record);
            const restoring = restoringId === record.id;
            return <li className="wt-history-item" key={record.id}>
              <div className="wt-item-copy">
                <span className="wt-item-path" title={record.path}>{record.path}</span>
                <small>{record.branch ?? 'HEAD'} · {record.headSha.slice(0, 7)} · {formatTime(record.removedAt)}</small>
                {status && <small className={`wt-history-status${record.status === 'failed' ? ' failed' : ''}`}>{status}</small>}
              </div>
              <button type="button" className="ghost wt-restore" disabled={restoring || record.status === 'failed'}
                onClick={() => void restore(record)}>
                <IconRestore size={13} />
                {restoring ? t('worktreeCleanup.restoring') : t('worktreeCleanup.restore')}
              </button>
            </li>;
          })}
        </ul>)}
    </div>}

    {confirming && createPortal(<Dialog
      title={t('worktreeCleanup.confirmTitle')}
      message={t('worktreeCleanup.confirmMessage')}
      confirmLabel={cleaning ? t('worktreeCleanup.scanning') : t('worktreeCleanup.confirmApply', selected.size)}
      danger
      confirmDisabled={cleaning || selected.size === 0}
      onConfirm={() => void removeSelected()}
      onCancel={() => { if (!cleaning) setConfirming(false); }}
    />, document.body)}

    {picking && createPortal(<DirectoryPicker
      api={api}
      allowedOnly
      roots={roots}
      selected={repo}
      machine=""
      onRootsChange={(config: WorkdirsConfig) => setRoots(config.workdirs ?? [])}
      onManageRoots={() => {}}
      onSelect={path => {
        setPicking(false);
        void scanPath(path);
      }}
      onClose={() => setPicking(false)}
    />, document.body)}
  </section>;
}
