import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { createHttpServer } from '../src/http.js';
import { Store } from '../src/store.js';
import {
  CLEANUP_HISTORY_KEY,
  listCleanupHistory,
  pruneWorktrees,
  restoreWorktree,
  scanWorktrees,
  type CleanupHistoryStore,
  type WorktreeCleanupRecord,
  type WorktreeThreadInput,
} from '../src/worktree-cleanup.js';

const DAY = 86_400_000;
const OLD_MS = Date.now() - 10 * DAY;

function git(cwd: string, args: string[], extraEnv: NodeJS.ProcessEnv = {}): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: '0',
      LC_ALL: 'C',
      ...extraEnv,
    },
  });
}

function oldCommitEnv(): NodeJS.ProcessEnv {
  const date = new Date(OLD_MS).toUTCString();
  return { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date };
}

interface Fixture {
  root: string;
  repo: string;
  trees: string;
  store: Store;
}

function fixture(t: TestContext): Fixture {
  const root = mkdtempSync(join(tmpdir(), 'calli-wt-cleanup-'));
  const repo = join(root, 'repo');
  const trees = join(root, 'trees');
  const data = join(root, 'data');
  mkdirSync(repo, { recursive: true });
  mkdirSync(trees, { recursive: true });
  const store = new Store(data);
  try {
    git(repo, ['init', '-b', 'main']);
  } catch {
    git(repo, ['init']);
    git(repo, ['checkout', '-b', 'main']);
  }
  git(repo, ['config', 'user.name', 'Calli Test']);
  git(repo, ['config', 'user.email', 'test@example.com']);
  writeFileSync(join(repo, 'README.md'), 'initial\n');
  writeFileSync(join(repo, '.gitignore'), '.env\n');
  git(repo, ['add', '.']);
  git(repo, ['commit', '-m', 'initial'], oldCommitEnv());

  const value: Fixture = { root, repo, trees, store };
  t.after(() => {
    try { store.db.close(); } catch { /* already closed */ }
    rmSync(root, { recursive: true, force: true });
  });
  return value;
}

function addWorktree(f: Fixture, name: string, opts: { old?: boolean; branch?: string } = {}): { path: string; branch: string } {
  const path = join(f.trees, name);
  const branch = opts.branch ?? `feature/${name}`;
  git(f.repo, ['worktree', 'add', '--quiet', '-b', branch, path, 'main']);
  if (opts.old !== false) backdate(path);
  return { path, branch };
}

function backdate(path: string): void {
  const old = new Date(OLD_MS);
  utimesSync(path, old, old);
}

function commitInside(path: string, file: string, text: string, message: string): void {
  writeFileSync(join(path, file), text);
  git(path, ['add', file]);
  git(path, ['commit', '-m', message], oldCommitEnv());
}

async function removeMergedTree(f: Fixture, name: string): Promise<{ path: string; recordId: string; headSha: string }> {
  const tree = addWorktree(f, name);
  const result = await pruneWorktrees(f.repo, {
    paths: [tree.path], minAgeDays: 3, dryRun: false, store: f.store, ...noDaemon,
  });
  assert.equal(result.removedCount, 1, JSON.stringify(result.results));
  return { path: tree.path, recordId: result.removed[0].recordId!, headSha: result.removed[0].headSha };
}

const noDaemon = { daemonCwd: null as const };

test('1. main checkout and the daemon working directory are protected', async (t) => {
  const f = fixture(t);
  const daemonTree = addWorktree(f, 'daemon-home');

  const first = await scanWorktrees(f.repo, { minAgeDays: 3, ...noDaemon });
  const main = first.protected.find((item) => item.path === f.repo);
  assert.ok(main, 'main checkout appears in protected');
  assert.ok(main.reasons.includes('main-checkout'));

  const second = await scanWorktrees(f.repo, { minAgeDays: 3, daemonCwd: daemonTree.path });
  const daemon = second.protected.find((item) => item.path === daemonTree.path);
  assert.ok(daemon, 'daemon worktree appears in protected');
  assert.ok(daemon.reasons.includes('daemon-cwd'));
});

test('2. a modified tracked file protects a worktree', async (t) => {
  const f = fixture(t);
  const tree = addWorktree(f, 'modified');
  writeFileSync(join(tree.path, 'README.md'), 'uncommitted edit\n');

  const scan = await scanWorktrees(f.repo, { minAgeDays: 3, ...noDaemon });
  const row = scan.protected.find((item) => item.path === tree.path);
  assert.ok(row);
  assert.ok(row.reasons.includes('dirty'));
  assert.equal(scan.safe.some((item) => item.path === tree.path), false);
});

test('3. an untracked file protects a worktree', async (t) => {
  const f = fixture(t);
  const tree = addWorktree(f, 'untracked');
  writeFileSync(join(tree.path, 'new-file.txt'), 'not in the index\n');

  const scan = await scanWorktrees(f.repo, { minAgeDays: 3, ...noDaemon });
  const row = scan.protected.find((item) => item.path === tree.path);
  assert.ok(row);
  assert.ok(row.reasons.includes('dirty'));
});

test('4. a unique unmerged commit protects a worktree', async (t) => {
  const f = fixture(t);
  const tree = addWorktree(f, 'unmerged');
  commitInside(tree.path, 'only-here.txt', 'unique work\n', 'unique commit');
  backdate(tree.path);

  const scan = await scanWorktrees(f.repo, { minAgeDays: 3, ...noDaemon });
  const row = scan.protected.find((item) => item.path === tree.path);
  assert.ok(row);
  assert.ok(row.reasons.includes('unmerged'));

  const count = git(f.repo, ['rev-list', '--count', `main..${row.headSha}`]).trim();
  assert.ok(Number(count) > 0);
});

test('5. running, waiting and unfinished conversations protect a worktree', async (t) => {
  const f = fixture(t);
  const running = addWorktree(f, 'running');
  const waiting = addWorktree(f, 'waiting');
  const open = addWorktree(f, 'open');
  const archived = addWorktree(f, 'archived');
  const old = new Date(OLD_MS).toISOString();
  const threads: WorktreeThreadInput[] = [
    { id: 'thread-running', title: 'Running', cwd: running.path, status: 'running', waiting: false, archivedAt: null, doneAt: old, updatedAt: old },
    { id: 'thread-waiting', title: 'Waiting', cwd: waiting.path, status: 'idle', waiting: true, archivedAt: null, doneAt: old, updatedAt: old },
    { id: 'thread-open', title: 'Open', cwd: open.path, status: 'idle', archivedAt: null, doneAt: null, updatedAt: old },
    { id: 'thread-archived', title: 'Archived done', cwd: archived.path, status: 'idle', archivedAt: old, doneAt: old, updatedAt: old },
  ];

  const scan = await scanWorktrees(f.repo, { minAgeDays: 3, activeThreads: threads, ...noDaemon });
  for (const [tree, state] of [[running, 'running'], [waiting, 'waiting'], [open, 'open']] as const) {
    const row = scan.protected.find((item) => item.path === tree.path);
    assert.ok(row, `${state} thread protects ${tree.path}`);
    assert.ok(row.reasons.includes('active-thread'));
    assert.equal(row.threadState, state);
    assert.ok(row.threadId);
  }
  const archivedRow = [...scan.safe, ...scan.protected].find((item) => item.path === archived.path);
  assert.ok(archivedRow);
  assert.equal(archivedRow.reasons.includes('active-thread'), false);

  // A conversation starts after the preview; the apply-time provider must be read again and block it.
  const late = addWorktree(f, 'late-start');
  const preview = await scanWorktrees(f.repo, { minAgeDays: 3, ...noDaemon });
  assert.ok(preview.safe.some((item) => item.path === late.path));
  const lateThread: WorktreeThreadInput = {
    id: 'thread-late', title: 'Started after preview', cwd: late.path, status: 'running',
    archivedAt: null, doneAt: old, updatedAt: old,
  };
  const blocked = await pruneWorktrees(f.repo, {
    paths: [late.path], minAgeDays: 3, dryRun: false, activeThreads: () => [lateThread], ...noDaemon,
  });
  assert.equal(blocked.removedCount, 0);
  assert.ok(blocked.protected[0].reasons.includes('active-thread'));
  assert.equal(existsSync(late.path), true);
});

test('6. the retention window protects fresh checkouts, and 0 disables only that guard', async (t) => {
  const f = fixture(t);
  const fresh = addWorktree(f, 'fresh', { old: false });

  const guarded = await scanWorktrees(f.repo, { minAgeDays: 3, ...noDaemon });
  const recent = guarded.protected.find((item) => item.path === fresh.path);
  assert.ok(recent);
  assert.ok(recent.reasons.includes('too-recent'));

  const noAgeGuard = await scanWorktrees(f.repo, { minAgeDays: 0, ...noDaemon });
  const row = noAgeGuard.safe.find((item) => item.path === fresh.path);
  assert.ok(row, `other guards should be green, got ${JSON.stringify(noAgeGuard.protected.find(item => item.path === fresh.path)?.reasons)}`);
});

test('7. clean old merged worktree: dry-run, real removal, audit record and retained branch', async (t) => {
  const f = fixture(t);
  const tree = addWorktree(f, 'merged');

  const scan = await scanWorktrees(f.repo, { minAgeDays: 3, ...noDaemon });
  const candidate = scan.safe.find((item) => item.path === tree.path);
  assert.ok(candidate, `expected safe, protected: ${JSON.stringify(scan.protected.find(item => item.path === tree.path)?.reasons)}`);

  const dry = await pruneWorktrees(f.repo, { paths: [tree.path], minAgeDays: 3, dryRun: true, store: f.store, ...noDaemon });
  assert.equal(dry.dryRun, true);
  assert.equal(dry.wouldRemove.length, 1);
  assert.equal(existsSync(tree.path), true, 'dry-run leaves the directory');
  assert.equal(f.store.hubSetting<WorktreeCleanupRecord[]>(CLEANUP_HISTORY_KEY, []).length, 0);

  // Fill the ledger past its 200-row cap before the real append; the new record must survive.
  const filler = Array.from({ length: 205 }, (_, i) => ({
    id: `old-${i}`,
    repoRoot: f.repo,
    path: join(f.trees, `old-${i}`),
    branch: null,
    headSha: candidate.headSha,
    baseBranch: 'main',
    removedAt: new Date(OLD_MS + i * 1000).toISOString(),
    status: 'removed' as const,
  }));
  f.store.saveHubSetting(CLEANUP_HISTORY_KEY, filler);

  const applied = await pruneWorktrees(f.repo, { paths: [tree.path], minAgeDays: 3, dryRun: false, store: f.store, ...noDaemon });
  assert.equal(applied.removedCount, 1);
  assert.equal(applied.failedCount, 0);
  assert.equal(existsSync(tree.path), false, 'plain git worktree remove deleted the clean checkout');
  const recordId = applied.removed[0].recordId;
  assert.ok(recordId);

  const history = f.store.hubSetting<WorktreeCleanupRecord[]>(CLEANUP_HISTORY_KEY, []);
  assert.equal(history.length, 200, 'ledger keeps exactly the newest 200 records');
  assert.equal(history[0].id, recordId);
  assert.equal(history[0].status, 'removed');
  assert.equal(history[0].repoRoot, f.repo);
  assert.equal(history[0].path, tree.path);
  assert.equal(history[0].branch, tree.branch);
  assert.equal(history[0].headSha, candidate.headSha);
  assert.equal(history[0].baseBranch, 'main');
  assert.ok(history[0].removedAt);

  // The safety policy never deletes the local branch.
  git(f.repo, ['show-ref', '--verify', '--quiet', `refs/heads/${tree.branch}`]);
  const listed = git(f.repo, ['worktree', 'list', '--porcelain']);
  assert.equal(listed.includes(`worktree ${tree.path}\n`), false);
});

test('8. TOCTOU dirty write blocks the second check, then the record restores the HEAD', async (t) => {
  const f = fixture(t);
  const tree = addWorktree(f, 'race');

  const before = await scanWorktrees(f.repo, { minAgeDays: 3, ...noDaemon });
  assert.ok(before.safe.some((item) => item.path === tree.path));

  // The preview was clean; a new untracked file appears before confirmation.
  writeFileSync(join(tree.path, 'appeared-after-scan.txt'), 'race\n');
  const blocked = await pruneWorktrees(f.repo, { paths: [tree.path], minAgeDays: 3, dryRun: false, store: f.store, ...noDaemon });
  assert.equal(blocked.removedCount, 0);
  assert.equal(blocked.protectedCount, 1);
  assert.ok(blocked.protected[0].reasons.includes('dirty'));
  assert.equal(existsSync(tree.path), true);
  assert.equal(listCleanupHistory(f.store, 200).length, 0, 'a blocked path gets no removal record');

  rmSync(join(tree.path, 'appeared-after-scan.txt'));
  backdate(tree.path);
  const applied = await pruneWorktrees(f.repo, { paths: [tree.path], minAgeDays: 3, dryRun: false, store: f.store, ...noDaemon });
  assert.equal(applied.removedCount, 1);
  const recordId = applied.removed[0].recordId!;
  const headSha = applied.removed[0].headSha;

  const restored = await restoreWorktree(recordId, { store: f.store });
  assert.equal(restored.alreadyRestored, false);
  assert.equal(existsSync(restored.path), true);
  assert.ok(restored.path.includes(join('.worktrees', 'restored')));
  assert.equal(git(restored.path, ['rev-parse', 'HEAD']).trim(), headSha);
  assert.throws(() => git(restored.path, ['symbolic-ref', '--quiet', 'HEAD']), /./, 'recovery uses a detached HEAD');

  const again = await restoreWorktree(recordId, { store: f.store });
  assert.equal(again.alreadyRestored, true);
  assert.equal(again.path, restored.path);
  const record = f.store.hubSetting<WorktreeCleanupRecord[]>(CLEANUP_HISTORY_KEY, [])[0];
  assert.equal(record.restorePath, restored.path);
  assert.ok(record.restoredAt);
});

test('10. ignored local files such as .env protect a worktree from deletion', async (t) => {
  const f = fixture(t);
  const tree = addWorktree(f, 'ignored-env');
  writeFileSync(join(tree.path, '.env'), 'LOCAL_ONLY_VALUE=do-not-lose\n');

  const scan = await scanWorktrees(f.repo, { minAgeDays: 3, ...noDaemon });
  const row = scan.protected.find((item) => item.path === tree.path);
  assert.ok(row, JSON.stringify(scan.safe.map((item) => item.path)));
  assert.ok(row.reasons.includes('ignored-files'), JSON.stringify(row.reasons));

  const applied = await pruneWorktrees(f.repo, {
    paths: [tree.path], minAgeDays: 3, dryRun: false, store: f.store, ...noDaemon,
  });
  assert.equal(applied.removedCount, 0);
  assert.ok(applied.protected[0].reasons.includes('ignored-files'));
  assert.equal(existsSync(tree.path), true);
  assert.equal(existsSync(join(tree.path, '.env')), true);
});

test('11. a detached commit created after the worktree-list snapshot blocks apply and uses live HEAD', async (t) => {
  const f = fixture(t);
  const tree = addWorktree(f, 'late-detached');
  const before = await scanWorktrees(f.repo, { minAgeDays: 3, ...noDaemon });
  const oldHead = before.safe.find((item) => item.path === tree.path)?.headSha;
  assert.ok(oldHead);

  let created = false;
  const activeThreads = () => {
    if (!created) {
      created = true;
      git(tree.path, ['checkout', '--quiet', '--detach', 'HEAD']);
      git(tree.path, ['commit', '--allow-empty', '-m', 'late detached commit'], oldCommitEnv());
    }
    return [];
  };
  const result = await pruneWorktrees(f.repo, {
    paths: [tree.path], minAgeDays: 3, dryRun: false, activeThreads, store: f.store, ...noDaemon,
  });
  const newHead = git(tree.path, ['rev-parse', 'HEAD']).trim();
  assert.notEqual(newHead, oldHead);
  assert.equal(result.removedCount, 0);
  assert.equal(result.protectedCount, 1);
  assert.ok(result.protected[0].reasons.includes('unmerged'));
  assert.equal(result.protected[0].headSha, newHead, 'ancestry and result use the live HEAD');
  assert.equal(existsSync(tree.path), true);
  assert.equal(listCleanupHistory(f.store, 200).length, 0, 'a blocked path writes no removal record');
});

test('12. HEAD changing after the audit write is caught immediately before git remove', async (t) => {
  const f = fixture(t);
  const tree = addWorktree(f, 'head-changed');
  let commitOnPendingAudit = true;
  const store: CleanupHistoryStore = {
    hubSetting<T>(key: string, fallback: T): T {
      return f.store.hubSetting<T>(key, fallback);
    },
    saveHubSetting(key: string, value: unknown): void {
      if (commitOnPendingAudit && key === CLEANUP_HISTORY_KEY) {
        const rows = value as WorktreeCleanupRecord[];
        if (rows[0]?.status === 'pending') {
          commitOnPendingAudit = false;
          git(tree.path, ['commit', '--allow-empty', '-m', 'commit during audit'], oldCommitEnv());
        }
      }
      f.store.saveHubSetting(key, value);
    },
  };

  const result = await pruneWorktrees(f.repo, {
    paths: [tree.path], minAgeDays: 3, dryRun: false, store, ...noDaemon,
  });
  assert.equal(result.removedCount, 0);
  assert.equal(result.protectedCount, 1);
  assert.deepEqual(result.protected[0].reasons, ['head-changed']);
  assert.equal(existsSync(tree.path), true);

  const record = f.store.hubSetting<WorktreeCleanupRecord[]>(CLEANUP_HISTORY_KEY, [])[0];
  assert.equal(record.status, 'failed');
  assert.match(record.error ?? '', /HEAD or branch changed/);
});

test('13. restore rejects symlinked .worktrees, restored and dangling final destinations', async (t) => {
  const f = fixture(t);
  const removed = await removeMergedTree(f, 'symlinks');
  const outside = join(f.root, 'outside-restore');
  mkdirSync(outside, { recursive: true });

  const worktreesLink = join(f.repo, '.worktrees');
  symlinkSync(outside, worktreesLink, 'dir');
  await assert.rejects(restoreWorktree(removed.recordId, { store: f.store }), /symbolic link/);
  unlinkSync(worktreesLink);

  mkdirSync(worktreesLink);
  const restoredLink = join(worktreesLink, 'restored');
  symlinkSync(outside, restoredLink, 'dir');
  await assert.rejects(restoreWorktree(removed.recordId, { store: f.store }), /symbolic link/);
  unlinkSync(restoredLink);

  mkdirSync(join(worktreesLink, 'restored'));
  const record = f.store.hubSetting<WorktreeCleanupRecord[]>(CLEANUP_HISTORY_KEY, [])
    .find((row) => row.id === removed.recordId)!;
  const dangling = join(
    worktreesLink,
    'restored',
    `${basename(record.path)}-${record.id.slice(3, 11)}`,
  );
  symlinkSync(join(f.root, 'missing-target'), dangling, 'file');
  await assert.rejects(restoreWorktree(removed.recordId, { store: f.store }), /symbolic link/);
  assert.deepEqual(readdirSync(outside), [], 'nothing was created through the symlink');

  unlinkSync(dangling);
  const restored = await restoreWorktree(removed.recordId, { store: f.store });
  assert.equal(existsSync(restored.path), true);
  assert.equal(git(restored.path, ['rev-parse', 'HEAD']).trim(), removed.headSha);
});

test('14. restore rejects malformed record ids and ledger HEAD values with HTTP 400', async (t) => {
  const f = fixture(t);
  const removed = await removeMergedTree(f, 'invalid-record');

  await assert.rejects(
    restoreWorktree('../../etc/passwd', { store: f.store }),
    (error: any) => error.status === 400 && /record id/.test(error.message),
  );
  await assert.rejects(
    restoreWorktree('wt_000000000000000', { store: f.store }),
    (error: any) => error.status === 400,
  );

  const rows = f.store.hubSetting<WorktreeCleanupRecord[]>(CLEANUP_HISTORY_KEY, []);
  rows[0].headSha = 'not-a-full-sha';
  f.store.saveHubSetting(CLEANUP_HISTORY_KEY, rows);
  await assert.rejects(
    restoreWorktree(removed.recordId, { store: f.store }),
    (error: any) => error.status === 400 && /head SHA/.test(error.message),
  );
  assert.equal(existsSync(join(f.repo, '.worktrees')), false, 'invalid records stop before creating a restore directory');
});

test('15. an audit ledger write failure prevents git remove', async (t) => {
  const f = fixture(t);
  const tree = addWorktree(f, 'audit-failure');
  const brokenStore: CleanupHistoryStore = {
    hubSetting<T>(_key: string, fallback: T): T { return fallback; },
    saveHubSetting(): void { throw new Error('ledger unavailable'); },
  };

  const result = await pruneWorktrees(f.repo, {
    paths: [tree.path], minAgeDays: 3, dryRun: false, store: brokenStore, ...noDaemon,
  });
  assert.equal(result.removedCount, 0);
  assert.equal(result.failedCount, 1);
  assert.match(result.failed[0].error ?? '', /could not write cleanup audit record/);
  assert.equal(existsSync(tree.path), true);
});

test('16. an ignored file appearing after the audit write blocks the final status check', async (t) => {
  const f = fixture(t);
  const tree = addWorktree(f, 'ignored-after-audit');
  let writeOnPendingAudit = true;
  const store: CleanupHistoryStore = {
    hubSetting<T>(key: string, fallback: T): T { return f.store.hubSetting<T>(key, fallback); },
    saveHubSetting(key: string, value: unknown): void {
      if (writeOnPendingAudit && key === CLEANUP_HISTORY_KEY) {
        const rows = value as WorktreeCleanupRecord[];
        if (rows[0]?.status === 'pending') {
          writeOnPendingAudit = false;
          writeFileSync(join(tree.path, '.env'), 'appeared after validation\n');
        }
      }
      f.store.saveHubSetting(key, value);
    },
  };

  const result = await pruneWorktrees(f.repo, {
    paths: [tree.path], minAgeDays: 3, dryRun: false, store, ...noDaemon,
  });
  assert.equal(result.removedCount, 0);
  assert.ok(result.protected[0].reasons.includes('ignored-files'));
  assert.equal(existsSync(join(tree.path, '.env')), true);
});

test('HTTP endpoints validate confirmation, paths, age and allowed repositories', async (t) => {
  const f = fixture(t);
  const tree = addWorktree(f, 'http');
  const server = createHttpServer({
    manager: {
      allowedWorkdirs: [f.root],
      store: f.store,
      listThreads: () => [],
    } as any,
    token: 'tc36-test-token',
    webDir: null,
    version: 'test',
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  const base = `http://127.0.0.1:${port}`;
  const headers = { Authorization: 'Bearer tc36-test-token', 'Content-Type': 'application/json' };
  const request = async (path: string, init: RequestInit = {}) => {
    const response = await fetch(base + path, { ...init, headers });
    return { status: response.status, body: await response.json().catch(() => ({})) };
  };
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  const preview = await request(`/api/worktrees/cleanup-preview?repo=${encodeURIComponent(f.repo)}&minAgeDays=3`);
  assert.equal(preview.status, 200);
  assert.ok(preview.body.safe.some((item: any) => item.path === tree.path));
  assert.ok(Array.isArray(preview.body.history));

  const badAge = await request(`/api/worktrees/cleanup-preview?repo=${encodeURIComponent(f.repo)}&minAgeDays=91`);
  assert.equal(badAge.status, 400);

  const noConfirm = await request('/api/worktrees/cleanup', {
    method: 'POST', body: JSON.stringify({ repo: f.repo, paths: [tree.path], minAgeDays: 3 }),
  });
  assert.equal(noConfirm.status, 400);

  const emptyPaths = await request('/api/worktrees/cleanup', {
    method: 'POST', body: JSON.stringify({ repo: f.repo, paths: [], minAgeDays: 3, confirm: true }),
  });
  assert.equal(emptyPaths.status, 400);

  const outside = await request('/api/worktrees/cleanup', {
    method: 'POST', body: JSON.stringify({ repo: '/etc', paths: ['/etc'], minAgeDays: 3, confirm: true }),
  });
  assert.equal(outside.status, 403);

  const applied = await request('/api/worktrees/cleanup', {
    method: 'POST',
    body: JSON.stringify({ repo: f.repo, paths: [tree.path], minAgeDays: 3, confirm: true }),
  });
  assert.equal(applied.status, 200);
  assert.equal(applied.body.removedCount, 1);
  const recordId = applied.body.removed[0].recordId;

  const restored = await request('/api/worktrees/restore', {
    method: 'POST', body: JSON.stringify({ recordId }),
  });
  assert.equal(restored.status, 200);
  assert.equal(existsSync(restored.body.path), true);

  const missing = await request('/api/worktrees/restore', {
    method: 'POST', body: JSON.stringify({ recordId: 'wt_0000000000000000' }),
  });
  assert.equal(missing.status, 404);
});
