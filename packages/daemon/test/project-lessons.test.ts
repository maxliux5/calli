import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import type { AddressInfo } from 'node:net';
import { createHttpServer } from '../src/http.js';
import {
  containsSensitiveLesson,
  normalizeLessonText,
  parseLessonCandidates,
  ProjectLessons,
  resolveProjectRef,
  PROJECT_LESSONS_DIR,
  PROJECT_LESSONS_SETTINGS_KEY,
  type LessonCandidate,
} from '../src/project-lessons.js';
import { Store } from '../src/store.js';
import type { ThreadManager } from '../src/threads.js';

const execFileAsync = promisify(execFile);
const here = dirname(fileURLToPath(import.meta.url));
const calliBin = join(here, '../bin/calli');
const TOKEN = 'project-lessons-test-token';

async function setup() {
  const root = mkdtempSync(join(tmpdir(), 'calli-project-lessons-'));
  const dataDir = join(root, 'data');
  const cwd = join(root, 'project');
  const otherCwd = join(root, 'other-project');
  mkdirSync(cwd, { recursive: true });
  mkdirSync(otherCwd, { recursive: true });
  const store = new Store(dataDir);
  const manager = {
    askOnce: async () => '[]',
    hasAgent: () => true,
    listAgents: async () => [],
  };
  const lessons = new ProjectLessons(store, manager);
  return {
    root, dataDir, cwd, otherCwd, store, lessons,
    async close() {
      lessons.dispose();
      await lessons.flushPending();
      store.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

const candidate = (text: string, extra: Partial<LessonCandidate> = {}): LessonCandidate => ({
  kind: 'improvement',
  text,
  ...extra,
});

test('project lessons default on, write only under dataDir, and isolate projects', async () => {
  const h = await setup();
  try {
    assert.deepEqual(h.lessons.settings(), { enabled: true });
    const result = await h.lessons.recordCandidates(h.cwd, [candidate('改完先跑回归测试。')], 'thread-1');
    assert.equal(result.written, 1);

    const files = readdirSync(join(h.dataDir, PROJECT_LESSONS_DIR));
    assert.equal(files.length, 1);
    assert.match(files[0]!, /^[a-f0-9]{24}\.jsonl$/);
    assert.deepEqual(readdirSync(h.cwd), [], 'the business/project directory stays untouched');
    assert.equal(existsSync(join(h.cwd, PROJECT_LESSONS_DIR)), false);

    const view = await h.lessons.list({ cwd: h.cwd });
    assert.equal(view.lessons.length, 1);
    assert.equal(view.lessons[0]!.projectName, 'project');
    assert.equal(view.lessons[0]!.seen, 1);
    assert.deepEqual(view.lessons[0]!.sources, ['thread-1']);

    const other = await h.lessons.list({ cwd: h.otherCwd });
    assert.equal(other.lessons.length, 0);
    const block = await h.lessons.dispatchBlock(h.otherCwd);
    assert.equal(block, '');
  } finally {
    await h.close();
  }
});

test('git subdirectories and worktrees share the main checkout project key', async () => {
  const h = await setup();
  const git = (args: string[]) => execFileSync('git', args, {
    cwd: h.cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Lessons Test',
      GIT_AUTHOR_EMAIL: 'lessons@example.invalid',
      GIT_COMMITTER_NAME: 'Lessons Test',
      GIT_COMMITTER_EMAIL: 'lessons@example.invalid',
    },
    stdio: 'pipe',
  });
  try {
    git(['init', '-q']);
    git(['commit', '--allow-empty', '-qm', 'init']);
    const nested = join(h.cwd, 'packages', 'daemon');
    mkdirSync(nested, { recursive: true });
    const main = await resolveProjectRef(nested);
    assert.equal(main.root, realpathSync(h.cwd));

    const worktree = join(h.root, 'checkout');
    git(['worktree', 'add', '-q', '-b', 'lessons-test', worktree]);
    const fromWorktree = await resolveProjectRef(worktree, h.cwd);
    assert.equal(fromWorktree.key, main.key);

    await h.lessons.recordCandidates(worktree, [candidate('worktree 与主仓共享教训')], 'git-source');
    const mainView = await h.lessons.list({ cwd: h.cwd });
    assert.equal(mainView.lessons.length, 1);
    assert.deepEqual(git(['status', '--porcelain']).toString(), '', 'no lesson file appears in the business repository');
  } finally {
    await h.close();
  }
});

test('normalized duplicates and same_as merge seen/sources without adding rows', async () => {
  const h = await setup();
  try {
    await h.lessons.recordCandidates(h.cwd, [candidate('改完先跑回归测试。')], 'thread-1');
    const first = (await h.lessons.list({ cwd: h.cwd })).lessons[0]!;

    const second = await h.lessons.recordCandidates(h.cwd, [
      candidate('改完先跑回归测试！', { sameAs: first.id }),
    ], 'thread-2');
    assert.equal(second.merged, 1);
    assert.equal(second.written, 0);

    const third = await h.lessons.recordCandidates(h.cwd, [candidate('改完先跑回归测试')], 'thread-3');
    assert.equal(third.merged, 1);

    const repeatedSource = await h.lessons.recordCandidates(h.cwd, [candidate('改完先跑回归测试')], 'thread-3');
    assert.equal(repeatedSource.merged, 0, 'a source thread does not count twice');

    const view = await h.lessons.list({ cwd: h.cwd });
    assert.equal(view.lessons.length, 1);
    assert.equal(view.lessons[0]!.id, first.id);
    assert.equal(view.lessons[0]!.seen, 3);
    assert.deepEqual(view.lessons[0]!.sources, ['thread-1', 'thread-2', 'thread-3']);
    assert.equal(normalizeLessonText('  Release: v1.2！'), normalizeLessonText('release v1.2'));
  } finally {
    await h.close();
  }
});

test('deletion writes a tombstone and rejects normalized or same_as resurrection', async () => {
  const h = await setup();
  try {
    await h.lessons.recordCandidates(h.cwd, [candidate('发布前核对迁移脚本。')], 'thread-1');
    const first = (await h.lessons.list({ cwd: h.cwd })).lessons[0]!;
    const deleted = await h.lessons.deleteLesson(first.id, { cwd: h.cwd });
    assert.equal(deleted.deleted, true);

    const afterDelete = await h.lessons.list({ cwd: h.cwd });
    assert.equal(afterDelete.lessons.length, 0);

    const revived = await h.lessons.recordCandidates(h.cwd, [
      candidate('发布前核对迁移脚本！'),
      candidate('换一种说法但 same_as 指向已删除教训', { sameAs: first.id }),
      candidate('这条新教训可以保留'),
    ], 'thread-2');
    assert.equal(revived.written, 1);
    assert.equal(revived.rejected, 2);
    const view = await h.lessons.list({ cwd: h.cwd });
    assert.deepEqual(view.lessons.map((lesson) => lesson.text), ['这条新教训可以保留']);

    const raw = readFileSync(join(h.dataDir, PROJECT_LESSONS_DIR, `${deleted.projectKey}.jsonl`), 'utf8');
    const records = raw.trim().split('\n').map((line) => JSON.parse(line));
    assert.ok(records.some((record) => record.type === 'lesson_retired' && record.targetId === first.id));
  } finally {
    await h.close();
  }
});

test('sensitive candidates are dropped before persistence while safe lessons survive', async () => {
  const h = await setup();
  try {
    const dangerous = [
      '把 token=abcdef1234567890 写进交接说明',
      '配置文件位于 /home/alice/.ssh/config',
      '使用 sk-ABCDEFGHIJKLMNOPQRSTUVWX 调用服务',
      '凭据是 eyJabcdefghijklmnop.abcdefghijklmnop.abcdefghijklmnop',
      '长凭据 ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz123456',
    ];
    for (const text of dangerous) assert.equal(containsSensitiveLesson(text), true, text);
    assert.equal(containsSensitiveLesson('提交前先跑回归测试，不要跳过失败用例'), false);

    const result = await h.lessons.recordCandidates(h.cwd, [
      candidate(dangerous[0]!),
      candidate(dangerous[1]!),
      candidate('提交前先跑回归测试，不要跳过失败用例'),
    ], 'thread-1');
    assert.equal(result.written, 1);
    assert.equal(result.rejected, 2);
    const files = readdirSync(join(h.dataDir, PROJECT_LESSONS_DIR));
    assert.equal(files.length, 1);
    const raw = readFileSync(join(h.dataDir, PROJECT_LESSONS_DIR, files[0]!), 'utf8');
    assert.doesNotMatch(raw, /abcdef1234567890|\/home\/alice/);
  } finally {
    await h.close();
  }
});

test('dispatch block ranks repeated lessons, respects the switch, and stays bounded', async () => {
  const h = await setup();
  try {
    await h.lessons.recordCandidates(h.cwd, [candidate('只出现一次的做法')], 'thread-1');
    const first = (await h.lessons.list({ cwd: h.cwd })).lessons[0]!;
    await h.lessons.recordCandidates(h.cwd, [candidate('重复出现的做法')], 'thread-2');
    const repeated = (await h.lessons.list({ cwd: h.cwd })).lessons.find((lesson) => lesson.text === '重复出现的做法')!;
    for (let i = 3; i <= 4; i += 1) {
      await h.lessons.recordCandidates(h.cwd, [candidate('重复出现的做法', { sameAs: repeated.id })], `thread-${i}`);
    }

    const block = await h.lessons.dispatchBlock(h.cwd);
    assert.match(block, /^<calli-project-lessons>/);
    assert.match(block, /<\/calli-project-lessons>$/);
    assert.ok(block.indexOf('重复出现的做法') < block.indexOf('只出现一次的做法'));
    assert.ok(block.length < 1600);

    h.lessons.saveSettings({ enabled: false });
    assert.equal(await h.lessons.dispatchBlock(h.cwd), '');
    const listed = await h.lessons.list({ cwd: h.cwd });
    assert.equal(listed.enabled, false);
    assert.equal(listed.lessons.length, 2, 'turning learning off does not erase existing lessons');

    h.lessons.saveSettings({ enabled: true });
    assert.notEqual(await h.lessons.dispatchBlock(h.cwd), '');
    assert.equal(first.projectKey.length, 24);
    assert.equal(PROJECT_LESSONS_SETTINGS_KEY, 'projectLessons.settings');
  } finally {
    await h.close();
  }
});

test('model output parser accepts only valid kinds and at most three concise lessons', () => {
  const parsed = parseLessonCandidates('```json\n[{"kind":"improvement","text":"先跑测试","same_as":"abc"},{"kind":"bad","text":"x"}]\n```');
  assert.deepEqual(parsed, [{ kind: 'improvement', text: '先跑测试', sameAs: 'abc' }]);
  assert.deepEqual(parseLessonCandidates('not json'), []);
  assert.deepEqual(parseLessonCandidates('{"lessons":[{"kind":"wasted_step","text":"少走弯路"}]}'), [
    { kind: 'wasted_step', text: '少走弯路' },
  ]);
  const many = parseLessonCandidates(JSON.stringify([
    { kind: 'improvement', text: '1' },
    { kind: 'improvement', text: '2' },
    { kind: 'improvement', text: '3' },
    { kind: 'improvement', text: '4' },
  ]));
  assert.equal(many.length, 3);
  const long = parseLessonCandidates(JSON.stringify([{ kind: 'improvement', text: '长'.repeat(260) }]));
  assert.equal([...long[0]!.text].length, 200, 'at most 200 characters including the ellipsis');
});

test('HTTP API and calli lessons CLI list/delete with cwd and toggle settings', async () => {
  const h = await setup();
  const server = createHttpServer({
    manager: { projectLessons: h.lessons } as unknown as ThreadManager,
    token: TOKEN,
    webDir: null,
    version: 'test',
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const auth = { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' };
  const cliEnv = { ...process.env, CALLI_URL: base, CALLI_TOKEN: TOKEN };
  delete cliEnv.CALLI_TOOLS_SOCKET;
  delete cliEnv.CALLI_HANDOVER_SOCKET;
  try {
    await h.lessons.recordCandidates(h.cwd, [candidate('先补回归测试')], 'thread-cli');
    const listed = await (await fetch(`${base}/api/project-lessons?cwd=${encodeURIComponent(h.cwd)}`, { headers: auth })).json() as any;
    assert.equal(listed.lessons.length, 1);
    const id = listed.lessons[0].id as string;

    const settings = await fetch(`${base}/api/project-lessons/settings`, {
      method: 'PUT', headers: auth, body: JSON.stringify({ enabled: false }),
    });
    assert.equal(settings.status, 200);
    assert.deepEqual(await settings.json(), { enabled: false });
    assert.equal((await (await fetch(`${base}/api/project-lessons/settings`, { headers: auth })).json() as any).enabled, false);
    await fetch(`${base}/api/project-lessons/settings`, {
      method: 'PUT', headers: auth, body: JSON.stringify({ enabled: true }),
    });

    const { stdout } = await execFileAsync(process.execPath, [calliBin, 'lessons', 'list', '--cwd', h.cwd], { env: cliEnv });
    const cliList = JSON.parse(stdout);
    assert.equal(cliList.lessons.length, 1);
    assert.equal(cliList.lessons[0].text, '先补回归测试');

    const deleted = await execFileAsync(process.execPath, [calliBin, 'lessons', 'delete', id, '--cwd', h.cwd], { env: cliEnv });
    assert.equal(JSON.parse(deleted.stdout).deleted, true);
    const after = JSON.parse((await execFileAsync(process.execPath, [calliBin, 'lessons', 'list', '--cwd', h.cwd], { env: cliEnv })).stdout);
    assert.equal(after.lessons.length, 0);

    const missing = await fetch(`${base}/api/project-lessons/${id}?cwd=${encodeURIComponent(h.cwd)}`, { method: 'DELETE', headers: auth });
    assert.equal(missing.status, 404);
  } finally {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await h.close();
  }
});
