// scripts/init.sh must never let `npm ci` follow a symlinked worktree node_modules and empty
// the main checkout's dependencies.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const e2e = join(dirname(fileURLToPath(import.meta.url)), '..');
const repo = join(e2e, '../..');
const initScript = join(repo, 'scripts/init.sh');

test('init.sh removes symlinked node_modules before npm ci instead of wiping the target directory', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'calli-init-symlink-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  // Simulate main checkout's node_modules target with an older .package-lock.json and a sentinel file.
  const targetModules = join(root, 'main-node-modules');
  mkdirSync(targetModules, { recursive: true });
  writeFileSync(join(targetModules, 'sentinel.txt'), 'keep-me-intact');
  writeFileSync(join(targetModules, '.package-lock.json'), '{}');
  const oldTime = new Date(Date.now() - 60_000);
  utimesSync(join(targetModules, '.package-lock.json'), oldTime, oldTime);

  // Simulate a git worktree whose node_modules is a symlink to the main checkout.
  const wt = join(root, 'worktree');
  mkdirSync(join(wt, 'scripts'), { recursive: true });
  mkdirSync(join(wt, 'packages/e2e'), { recursive: true });
  copyFileSync(initScript, join(wt, 'scripts/init.sh'));
  chmodSync(join(wt, 'scripts/init.sh'), 0o755);
  writeFileSync(join(wt, 'package-lock.json'), '{"lockfileVersion":3}\n');
  symlinkSync(targetModules, join(wt, 'node_modules'));
  // Minimal stub so init.sh finishes cleanly without booting a real hub.
  writeFileSync(join(wt, 'packages/e2e/dev-instance.mjs'), 'console.log("stub-dev-instance-ok");\n');

  const gitInit = spawnSync('git', ['init', '-q'], { cwd: wt, encoding: 'utf8' });
  assert.equal(gitInit.status, 0, gitInit.stderr);
  spawnSync('git', ['config', 'user.email', 'test@example.com'], { cwd: wt });
  spawnSync('git', ['config', 'user.name', 'Test'], { cwd: wt });
  spawnSync('git', ['add', '.'], { cwd: wt });
  spawnSync('git', ['commit', '-q', '-m', 'init'], { cwd: wt });

  // Fake npm that simulates real `npm ci` emptying whatever `node_modules` points to.
  const binDir = join(root, 'bin');
  mkdirSync(binDir, { recursive: true });
  const fakeNpm = join(binDir, 'npm');
  writeFileSync(
    fakeNpm,
    `#!/usr/bin/env bash
set -euo pipefail
if [ "\${1:-}" = "ci" ]; then
  if [ -d node_modules ]; then
    rm -rf node_modules/* node_modules/.[!.]* 2>/dev/null || true
  else
    mkdir -p node_modules
  fi
  touch node_modules/installed-fresh
  exit 0
fi
exit 0
`,
  );
  chmodSync(fakeNpm, 0o755);

  const res = spawnSync('bash', [join(wt, 'scripts/init.sh'), '--no-build', '--check'], {
    cwd: wt,
    env: { ...process.env, PATH: `${binDir}:${process.env.PATH}` },
    encoding: 'utf8',
    timeout: 10_000,
  });

  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.match(res.stdout, /Removing node_modules symlink before npm ci/);
  assert.match(res.stdout, /stub-dev-instance-ok/);
  // The main repo's node_modules target must remain completely untouched.
  assert.equal(existsSync(join(targetModules, 'sentinel.txt')), true, 'target sentinel must survive');
  assert.equal(readFileSync(join(targetModules, 'sentinel.txt'), 'utf8'), 'keep-me-intact');
  // The worktree now owns a real local node_modules directory, not a symlink.
  assert.equal(lstatSync(join(wt, 'node_modules')).isSymbolicLink(), false);
  assert.equal(existsSync(join(wt, 'node_modules/installed-fresh')), true);
});
