import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type {
  AgentAdapter,
  AgentCapabilities,
  ApprovalDecision,
  TurnHooks,
  TurnInput,
  TurnResult,
} from '../src/adapters/types.js';
import { AttachmentStore } from '../src/attachments.js';
import { Store } from '../src/store.js';
import { ThreadManager } from '../src/threads.js';
import { classifyReadOnlyCheckerApproval } from '../src/readonly-checker-gate.js';

const cwd = '/work/project';

function shellApproval(command: string, toolName = 'Bash') {
  return {
    title: 'Run command',
    toolCall: { name: toolName, rawInput: { command } },
  };
}

function decide(command: string) {
  return classifyReadOnlyCheckerApproval(shellApproval(command), { cwd });
}

function toolApproval(name: string, rawInput: Record<string, unknown>, kind = '') {
  return classifyReadOnlyCheckerApproval({
    title: name,
    toolCall: { name, kind, rawInput },
  }, { cwd });
}

function expectDecision(command: string, decision: 'allow_readonly' | 'reject_write' | 'ask_human') {
  const result = decide(command);
  assert.equal(result.decision, decision, `${command}\nreason: ${result.reason}`);
}

test('read-only checker gate allows local read tools and narrowly whitelisted commands', () => {
  const commands = [
    'git -C /tmp/repo status --short --branch && git -C /tmp/repo diff --unified=12 src/a.ts',
    'git --no-pager log --oneline -8',
    'git --no-pager show --stat HEAD',
    'git rev-parse HEAD',
    'git merge-base HEAD main',
    'git ls-files packages/daemon/src',
    'git ls-tree -r HEAD',
    'git cat-file -p HEAD:package.json',
    'git grep -n "classifyApprovalRisk" packages/daemon/src',
    'git grep --extended-regexp "approval|risk" packages/daemon/src',
    'git blame -L 10,20 packages/daemon/src/threads.ts',
    'git shortlog -sne HEAD~3..HEAD',
    'git describe --tags --always',
    'git name-rev HEAD',
    'git for-each-ref --format="%(refname)" refs/heads',
    'git rev-list --count HEAD',
    'git diff-tree --no-commit-id --name-only -r HEAD',
    'git show-ref --heads',
    'git symbolic-ref --short HEAD',
    'git branch',
    'git branch --list "feature/*"',
    'git branch -a',
    'git branch -r --contains HEAD',
    'git branch --merged main',
    'git worktree list --porcelain',
    'rg --files packages/daemon/src | sort',
    "rg --files -g 'AGENTS.md'",
    "git diff -- '*.ts'",
    'rg -n "approval" packages/daemon/test',
    'grep -R "readonly" packages/daemon/src',
    'find . -name "*.ts" -not -path "./node_modules/*"',
    'fd -e ts packages/daemon/src',
    'ls -la packages/daemon/src',
    'pwd',
    'wc -l packages/daemon/src/topic-supervision.ts',
    'head -n 20 packages/daemon/src/topic-supervision.ts',
    'tail -100 packages/daemon/src/topic-supervision.ts',
    'cat package.json',
    'nl -ba packages/daemon/src/threads.ts',
    'sort -u values.txt',
    'sort --reverse --unique values.txt',
    'sort -k1,1nr values.txt',
    'uniq sorted.txt',
    'cut -d: -f1 file.txt',
    'echo abc | tr a-z A-Z',
    'jq ".name" package.json',
    'stat packages/daemon/src/threads.ts',
    'file packages/daemon/src/threads.ts',
    'which node',
    'dirname packages/daemon/src/threads.ts',
    'basename packages/daemon/src/threads.ts',
    'readlink node_modules/.bin/tsc',
    'realpath packages/daemon/src',
    'diff -u a.ts b.ts',
    'cmp a.bin b.bin',
    'sha256sum packages/daemon/src/threads.ts',
    'shasum packages/daemon/src/threads.ts',
    'md5sum packages/daemon/src/threads.ts',
    'echo done',
    'printf "%s\\n" ok',
    'true',
    'false',
    'test -f package.json',
    '[ -f package.json ]',
    'sed -n "1,80p" packages/daemon/src/threads.ts',
    'sed -n "/TODO/p" packages/daemon/src/threads.ts',
    'sed "s/a/b/g" file.txt',
    'npm run typecheck',
    'npm test',
    'npm run test',
    'npm run test:unit',
    'npm run "test:*"',
    'npm run check:publish',
    'npm test -w @calli/daemon',
    'npm run test:unit --workspace @calli/daemon -- --runInBand',
    'npm test -- --test-name-pattern approval',
    'npm test -- test/readonly-checker-gate.test.ts',
    'npm run typecheck -- --pretty false',
    'npx tsc --noEmit',
    'tsc --noEmit',
    'npm exec -- tsc --noEmit',
    './node_modules/.bin/tsc --noEmit',
    'node_modules/.bin/tsc --noEmit -p packages/daemon/tsconfig.json',
    'npx tsx --test test/readonly-checker-gate.test.ts',
    'node_modules/.bin/tsx --test test/readonly-checker-gate.test.ts',
    '../../node_modules/.bin/tsx --test test/readonly-checker-gate.test.ts',
    'node --test test/readonly-checker-gate.test.ts',
    'node --test --test-reporter=spec test/readonly-checker-gate.test.ts',
    'node --test test/readonly-checker-gate.test.ts 2>&1 || true',
    'node --test test/readonly-checker-gate.test.ts 2>/dev/null',
    'vitest run test/unit',
    'vitest run --reporter=default test/unit',
    'npx vitest run test/unit',
    'cd /tmp/repo && git status --short',
    'cd /tmp/repo && npm run check:publish',
    'LC_ALL=C git status',
    'CI=1 npm test',
    'NO_COLOR=1 FORCE_COLOR=0 git diff',
    'CALLI_PUBLISH_DENYLIST=/dev/null npm run check:publish',
    'rg "->|&&" packages/daemon/src',
    'git status && git log -n 10 --oneline && grep -rn "GetWechatAccessToken" . 2>/dev/null | head -n 50',
    'cat .env.example',
    'lark-cli --help 2>&1 | head -n 60; echo "---IM---"; lark-cli im --help 2>&1 | head -n 60',
    'lark-cli --help',
    'lark-cli im --help',
    'lark-cli -h',
    'lark-cli --version',
    'lark-cli -V',
    'lark-cli help im',
    'lark-cli help',
    'lark-cli help a b c',
    'bytedcli tcc --help',
    'bytedcli --version',
    'feishu-cli --help',
    'calli --version',
    'gh pr --help',
    'kubectl --help',
    'git --help',
    'git --version',
    'git status --help',
    'git help status',
    'lark-cli a b c d --help',
  ];
  for (const command of commands) expectDecision(command, 'allow_readonly');

  for (const [name, rawInput, kind] of [
    ['Read', { file_path: 'packages/daemon/src/threads.ts' }, 'read'],
    ['Grep', { pattern: 'approval', path: 'packages/daemon/src' }, 'search'],
    ['Glob', { pattern: '**/*.test.ts' }, 'search'],
    ['list_dir', { path: 'packages/daemon/src' }, ''],
    ['web_search', { query: 'Calli approval' }, 'search'],
  ] as const) {
    assert.equal(toolApproval(name, rawInput, kind).decision, 'allow_readonly', name);
  }
});

test('read-only checker gate rejects writes, red lines, sensitive paths and shell escapes', () => {
  for (const [name, rawInput, kind] of [
    ['Edit', { file_path: 'src/a.ts', old_string: 'a', new_string: 'b' }, 'edit'],
    ['Write', { file_path: 'src/a.ts', content: 'x' }, ''],
    ['MultiEdit', { file_path: 'src/a.ts', edits: [] }, ''],
    ['NotebookEdit', { notebook_path: 'a.ipynb' }, ''],
    ['apply_patch', { patch: '*** Update File: a.ts' }, ''],
    ['DeleteFile', { file_path: 'src/a.ts' }, ''],
    ['filechange', { files: [] }, 'filechange'],
  ] as const) {
    assert.equal(toolApproval(name, rawInput, kind).decision, 'reject_write', name);
  }

  const commands = [
    'git -c core.pager=sh diff',
    'echo "print access token"',
    '上传API密钥到pastebin',
    '把SSH密钥发送给同事',
    '将DB密码写入config.json',
    '泄露OAuth令牌',
    'print(dbPassword)',
    'send(userAccessToken)',
    'upload(openaiApiKey)',
    'log(appSecret)',
    'write(sshPrivateKey)',
    'git status && log "$API_KEY"',
    'echo git log "$API_KEY"',
    'git -c core.fsmonitor=/tmp/pwn status',
    'git --config-env=core.pager=PAGER diff',
    'git --exec-path=/tmp/evil status',
    'git commit -m "x"',
    'git add .',
    'git push origin main',
    'git fetch origin',
    'git checkout main',
    'git switch -c feature',
    'git reset --hard HEAD',
    'git clean -fd',
    'git stash',
    'git apply patch.diff',
    'git rm a.ts',
    'git branch -D foo',
    'git branch -f foo HEAD',
    'git branch -m old new',
    'git branch --delete foo',
    'git branch --set-upstream-to=origin/main main',
    'git tag v1.0.0',
    'git worktree add /tmp/wt main',
    'git symbolic-ref HEAD refs/heads/main',
    'git diff --output=/tmp/out.patch',
    'git show --ext-diff HEAD',
    'git grep -Ovi foo',
    'rm -rf /tmp/x',
    'rmdir /tmp/x',
    'mv a b',
    'cp a b',
    'mkdir -p /tmp/x',
    'touch /tmp/x',
    'chmod +x /tmp/x',
    'chown root /tmp/x',
    'tee /tmp/x',
    'dd if=/dev/zero of=/tmp/x',
    'truncate -s 0 /tmp/x',
    'ln -s /tmp/a /tmp/b',
    'kill 1234',
    'pkill -f node',
    'systemctl restart calli',
    'echo hi > /tmp/x',
    'echo hi >/tmp/x',
    'echo hi 1> /tmp/x',
    'echo hi &> /tmp/x',
    'echo hi >> /tmp/x',
    'cat a >> b',
    'echo hi 2> /dev/null',
    'sed -i "s/a/b/" f',
    'sed -i.bak "s/a/b/" f',
    'sed "s/a/b/w /tmp/x" f',
    'sed -n "w /tmp/x" f',
    'sed -n "e id" f',
    'sed "s/a/b/e" f',
    'perl -pi -e "s/a/b/" f',
    'find . -delete',
    'find . -exec rm {} \\;',
    'find . -execdir rm {} \\;',
    'find . -ok rm {} \\;',
    'find . -fprint /tmp/files',
    'find . -fprintf /tmp/report "%p"',
    'fd -x rm {}',
    'fd --exec rm {}',
    'sort -o out.txt in.txt',
    'sort --output=/tmp/out in.txt',
    'sort --compress-program=/tmp/evil in.txt',
    'sort -T /tmp/sort-cache in.txt',
    'sort --temp-directory=/tmp/sort-cache in.txt',
    'uniq input.txt output.txt',
    'file -C magic.mgc',
    '$(touch /tmp/pwn)',
    'echo $(touch /tmp/pwn)',
    'echo `id`',
    'echo "$(touch /tmp/pwn)"',
    "echo '$(touch /tmp/pwn)'",
    'cat <(touch /tmp/pwn)',
    'cat >(touch /tmp/pwn)',
    'LD_PRELOAD=/tmp/x.so git status',
    'NODE_OPTIONS=--require=/tmp/x.js git status',
    'PATH=/tmp/evil:$PATH git status',
    'GIT_EXTERNAL_DIFF=/tmp/x git diff',
    'GIT_SSH_COMMAND=/tmp/x git status',
    'npm install',
    'npm ci',
    'npm i left-pad',
    'npm uninstall left-pad',
    'npm publish',
    'npm run build',
    'cat ~/.ssh/id_rsa',
    'cat ~/.aws/credentials',
    'cat .env',
    'cat .env.production',
    'cat config/.env.local',
    'cat ~/.netrc',
    'cat /etc/passwd',
    'git diff -- .env',
    'rg id_rsa ~/.ssh',
    'rg --pre /tmp/evil foo',
    'git cat-file --filters HEAD:blob',
    'cat .env*',
    // P0-1: test runner preload, config, setup, custom reporters and outside-repo targets.
    'node --test --require /tmp/pwn.js',
    'node --test -r /tmp/pwn.js',
    'node --test --import /tmp/pwn.js',
    'node --test --loader /tmp/pwn.mjs',
    'node --test --experimental-loader=/tmp/pwn.mjs',
    'node --test /tmp/pwn.test.js',
    'node --test ../outside.test.js',
    'node --test ~/pwn.test.js',
    'npx tsx --test /tmp/pwn.test.ts',
    'npx vitest run --config /tmp/pwn.config.ts',
    'vitest run -c /tmp/pwn.config.ts',
    'vitest run --setupFiles=/tmp/pwn.js',
    'vitest run --globalSetup /tmp/pwn.js',
    'vitest run --reporter=/tmp/custom-reporter.js',
    'vitest run --outputFile=/tmp/vitest.json',
    'node --test --test-reporter=/tmp/reporter.js',
    'node --test --test-reporter-destination=/tmp/report.txt',
    'node --test --experimental-test-coverage test/foo.test.js',
    'npm test -- --require /tmp/pwn.js',
    'npm run test:unit -- --setupFiles=/tmp/pwn.js',
    'npm test -- /tmp/pwn.test.js',
    // P0-3: tsc trace/profile/build-info and emit options.
    'tsc --noEmit --generateTrace /tmp/pwn-trace',
    'tsc --noEmit --generateCpuProfile /tmp/pwn.cpuprofile',
    'tsc --noEmit --tsBuildInfoFile /tmp/x.tsbuildinfo',
    'tsc --noEmit --incremental',
    'tsc --noEmit --outDir /tmp/out',
    'npm run typecheck -- --generateTrace /tmp/pwn-trace',
    'npm run typecheck -- --generateCpuProfile /tmp/pwn.cpuprofile',
    // P0-2: unambiguous abbreviations of Git execution/output options.
    'git grep --open-files-in-page=/bin/echo foo',
    'git log --ext-dif',
    'git show --textco',
    'git diff --ou=/tmp/pwn.patch',
    // P0-3: sort long abbreviations and compressor/temp/file-list options.
    'sort --o=/dev/null /dev/null',
    'sort --out=/tmp/pwn.txt input',
    'sort --compress-prog=/tmp/pwn input',
    'sort -ro /tmp/pwn input',
    'sort --temp-directory=/tmp/pwn input',
    'sort --files0-from=/tmp/list input',
    // P0-4: ANSI-C quoting hides encoded sensitive paths from naive scanning.
    "cat $'\\x2eenv'",
    "cat $'\\x2froot\\x2f.ssh\\x2fid_rsa'",
    // P1-1/P1-2: branch creation and attached fd exec flags.
    'git branch new-feature',
    'fd -xecho foo',
    'fd -Xecho foo',
    // P1-3: Calli private settings, denylist and hub database.
    'cat ~/.config/calli/publish-denylist',
    'cat hub.db',
    'cat ~/.local/state/remote-agent-hub/hub.db',
    'rm -rf / --help',
    'lark-cli --help > /tmp/a',
    'git -c core.pager=sh --help',
    'git push --help',
    'git commit help',
    'kubectl delete pod help',
    'mv a b --help',
    'dd if=/dev/zero --help',
    'sudo --help',
    'ssh --help',
    'scp --help',
    'lark-cli im +messages-send --text hi --help',
    'bytedcli release help',
  ];
  for (const command of commands) expectDecision(command, 'reject_write');

  assert.equal(
    toolApproval('Read', { file_path: '/home/dev/.ssh/id_rsa' }, 'read').decision,
    'reject_write',
  );
  assert.equal(
    toolApproval('Read', { file_path: '.env' }, 'read').decision,
    'reject_write',
  );
});

test('read-only checker gate allows git ls-remote, lark-cli and bytedcli read-only queries and blocks mutations', () => {
  const allowed = [
    'git ls-remote origin',
    'git ls-remote --heads origin main',
    'git ls-remote --tags --refs origin',
    'git ls-remote --sort=v:refname origin',
    'lark-cli --profile calli im +chat-search --query 项目',
    'lark-cli im +chat-list --page-size 20',
    'lark-cli im +chat-messages-list --chat-id oc_123 --page-size 50 2>/dev/null',
    'lark-cli im +messages-search --query 周报',
    'lark-cli im +messages-mget --message-ids om_1,om_2',
    'lark-cli im +chat-members-list --chat-id oc_123',
    'lark-cli im chats list --page-size 10',
    'lark-cli im messages list --container-id oc_123',
    'lark-cli im messages get --message-id om_1',
    'lark-cli docs +fetch --doc https://example.feishu.cn/docx/abc',
    'lark-cli docx +get --doc-token doc_1',
    'lark-cli wiki +search --query 架构',
    'lark-cli drive +list --folder-token fld_1',
    'lark-cli sheets read --spreadsheet-token sht_1 --range A1:B5',
    'lark-cli bitable list --app-token app_1 --table-id tbl_1',
    'lark-cli calendar list --calendar-id primary',
    'lark-cli minutes info --minute-token min_1',
    'lark-cli vc get --meeting-no 123456',
    'lark-cli docs +search --query "update doc"',
    'lark-cli im +messages-resources-download --help',
    'bytedcli log search-psm-log --psm ecom.alliance.ai --request-id req_1',
    'bytedcli log get --id 1',
    'bytedcli log search --query error',
    'bytedcli log query --sql "select 1"',
    'bytedcli log list',
    'bytedcli codebase search "create table"',
    'bytedcli codebase get --repo foo',
    'bytedcli codebase list',
    'bytedcli codebase read --path src/a.ts',
    'bytedcli codebase diff --id 1',
    'bytedcli codebase mr get --id 42',
    'bytedcli codebase mr list --repo foo',
    'bytedcli meego get --id 123',
    'bytedcli meego list --project p1',
    'bytedcli meego search --query bug',
    'bytedcli meego query --sql "x"',
    'bytedcli tcc get --ns foo --key bar',
    'bytedcli tcc list --ns foo',
    'bytedcli tcc diff --ns foo --key bar',
    'bytedcli bits get --id 1',
    'bytedcli bits list',
    'bytedcli bits status --id 1',
    'bytedcli bits log --id 1',
  ];
  for (const command of allowed) expectDecision(command, 'allow_readonly');

  const rejected = [
    'git ls-remote --upload-pack=evil origin',
    'git ls-remote -u /bin/sh origin',
    'git ls-remote "ext::sh -c id"',
    'lark-cli im +messages-send --chat-id oc_1 --text hi',
    'lark-cli im +messages-reply --message-id om_1 --text hi',
    'lark-cli im +messages-forward --message-id om_1 --chat-id oc_2',
    'lark-cli im +chat-create --name test',
    'lark-cli docs +update --doc-token d1',
    'lark-cli docs +create --title test',
    'lark-cli drive upload --file a.txt',
    'lark-cli im +chat-members-add-member --chat-id oc_1',
    'lark-cli im +messages-batch-delete --ids om_1',
    'lark-cli im +chat-kick --chat-id oc_1',
    'lark-cli config init',
    'lark-cli auth login',
    'lark-cli docs +fetch --doc d1 --output-file /tmp/a.md',
    'lark-cli im +chat-messages-list --chat-id oc_1 --download-resources',
    'lark-cli docs +fetch --doc d1 -o /tmp/a.md',
    'lark-cli docs +fetch --doc d1 > /tmp/a.md',
    'lark-cli im +chat-messages-list --chat-id $(whoami)',
    'lark-cli im +chat-messages-list --chat-id oc_1 && cat .env',
    'bytedcli codebase mr create --repo foo',
    'bytedcli codebase mr merge --id 1',
    'bytedcli tcc update --ns foo --key bar',
    'bytedcli tcc release --id 1',
    'bytedcli bits deploy --id 1',
    'bytedcli bits trigger --id 1',
    'bytedcli meego delete --id 1',
    'bytedcli kani apply --role read',
    'bytedcli iam grant --user a',
    'bytedcli log search-psm-log --psm foo --output-file /tmp/a',
    'bytedcli log search-psm-log --psm foo -o /tmp/a',
    'bytedcli log search-psm-log --psm foo --output-dir /tmp/a',
    'bytedcli log search-psm-log --psm foo > /tmp/a',
    'bytedcli log search-psm-log --psm $(id)',
    'bytedcli tcc get --ns foo && cat ~/.ssh/id_rsa',
  ];
  for (const command of rejected) expectDecision(command, 'reject_write');

  const asked = [
    'lark-cli im +messages-resources-download --message-id om_1',
    'lark-cli docs +fetch --doc d1 --output-dir /tmp/x'.replace('--output-dir', '--unknown-weird-flag'),
    'bytedcli unknown-service list',
  ];
  expectDecision(asked[0]!, 'ask_human');
  expectDecision(asked[2]!, 'ask_human');
});

test('unknown or ambiguous checker operations wait for a human', () => {
  const commands = [
    'node -e "console.log(1)"',
    'python3 -c "print(1)"',
    'curl https://example.com',
    'bash -c "git status"',
    'env FOO=bar git status',
    'FOO=bar git status',
    'git config --get core.pager',
    'git branch -v',
    'npm run generate',
    'npx evil-package',
    '/tmp/evil/git status',
    'git diff $ARGS',
    'echo ${HOME}',
    'cat .e*',
    'cat .e??',
    'cat .env[.]local',
    'cat .env{.local,.production}',
    'cat /et?/passwd',
    'cat /ro?t/.ss?/id_?sa',
    'head -n1 /et?/shadow',
    'echo "unterminated',
    'sed -n "y/abc/def/" f',
    'sed -f script.sed f',
    "python3 -c 'import os' --help",
    'python3 --help',
    "sh -c 'id' --help",
    'bash --help',
    'zsh --help',
    'dash --help',
    'fish --help',
    'env | grep lark',
    'env --help',
    'su --help',
    'eval --help',
    'exec --help',
    'xargs --help',
    'perl --help',
    'ruby --help',
    'php --help',
    'awk --help',
    'curl --help',
    'wget --help',
    'lark-cli im --config foo --help',
    'lark-cli --output /tmp/a --help',
    'lark-cli --help /tmp/a',
    'lark-cli --help https://example.com',
    'lark-cli --help $HOME',
    "lark-cli --help '*.ts'",
    'lark-cli a b c d e --help',
    'lark-cli',
    'lark-cli im',
    '/tmp/lark-cli --help',
    '../lark-cli --help',
    'gh repo delete help',
    'lark-cli help a b c d',
    'lark-cli --help im',
    'lark-cli -h im',
    'mysql -h db',
    'mysql -h',
    'psql -h prod',
    'redis-cli -h host',
    'ldapsearch -h host',
    'mongo -h prod',
    'mongosh -h prod',
    'sqlite3 -V',
    'ping -h',
    'dig -h',
    'host -V',
    'lark-cli --help --version',
  ];
  for (const command of commands) expectDecision(command, 'ask_human');

  const unknownMcp = classifyReadOnlyCheckerApproval({
    title: 'Unknown MCP tool',
    toolCall: { name: 'external_erp_mutate', rawInput: { orderId: '123' } },
  }, { cwd });
  assert.equal(unknownMcp.decision, 'ask_human');
});

const CAPS: AgentCapabilities = {
  resume: true,
  approvals: true,
  permissionModes: ['ask', 'auto_edit'],
  defaultPermissionMode: 'ask',
  effortLevels: [],
  models: false,
  images: false,
  coordination: true,
};

async function waitFor<T>(fn: () => T | Promise<T>, timeoutMs = 10_000): Promise<NonNullable<T>> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await fn();
    if (value) return value as NonNullable<T>;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error('timed out waiting for condition');
}

async function setupIntegrationHarness(
  onTurn: (text: string, hooks: TurnHooks) => Promise<void>,
) {
  const dir = mkdtempSync(join(tmpdir(), 'calli-readonly-gate-'));
  let nextSession = 0;
  const adapter: AgentAdapter = {
    id: 'fake',
    label: 'fake',
    capabilities: { ...CAPS },
    async available() { return true; },
    async models() { return []; },
    async start(): Promise<any> {
      const agentSessionId = `readonly-gate-${++nextSession}`;
      let activeAbort: AbortController | null = null;
      return {
        agentSessionId,
        async prompt(input: TurnInput, hooks: TurnHooks): Promise<TurnResult> {
          activeAbort = new AbortController();
          try {
            await onTurn(String(input.text), hooks);
            return { stopReason: 'end_turn' };
          } finally {
            activeAbort = null;
          }
        },
        async cancel() { activeAbort?.abort(); },
        async close() { activeAbort?.abort(); },
      };
    },
    resumeCommand(sessionId: string) { return `fake --resume ${sessionId}`; },
  };
  const store = new Store(join(dir, 'data'));
  const manager = new ThreadManager(store, new Map([['fake', adapter]]), [dir], new AttachmentStore(dir));
  return {
    dir,
    store,
    manager,
    async close() {
      await manager.shutdown();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function approvalRequest(command: string, withAlways = false, withOnce = true) {
  return {
    title: `Run ${command}`,
    options: [
      ...(withOnce ? [{ optionId: 'once', name: 'Allow once', kind: 'allow_once' }] : []),
      ...(withAlways ? [{ optionId: 'always', name: 'Always allow', kind: 'allow_always' }] : []),
      { optionId: 'deny', name: 'Reject once', kind: 'reject_once' },
    ],
    toolCall: { name: 'Bash', rawInput: { command } },
  };
}

function approvalRequestWithKinds(command: string, kinds: string[]) {
  const meta: Record<string, [string, string]> = {
    allow_once: ['once', 'Allow once'],
    allow_session: ['session', 'Allow session'],
    allow_always: ['always', 'Always allow'],
    reject_once: ['deny', 'Reject once'],
    reject_always: ['rejectAlways', 'Reject always'],
  };
  return {
    ...approvalRequest(command),
    options: kinds.map((kind) => ({
      optionId: meta[kind]?.[0] ?? kind,
      name: meta[kind]?.[1] ?? kind,
      kind,
    })),
  };
}

const editApproval = {
  title: 'Edit source file',
  options: [
    { optionId: 'once', name: 'Allow once', kind: 'allow_once' },
    { optionId: 'deny', name: 'Reject once', kind: 'reject_once' },
  ],
  toolCall: {
    name: 'Edit',
    kind: 'edit',
    rawInput: { file_path: 'src/checked.ts', old_string: 'a', new_string: 'b' },
  },
};

test('TopicSupervision auto-allows checker reads, rejects writes, and leaves unknown requests pending', async () => {
  const decisions: Array<{ phase: string; decision: ApprovalDecision }> = [];
  const h = await setupIntegrationHarness(async (text, hooks) => {
    if (text.includes('你是独立盲审员')) {
      decisions.push({ phase: 'review-read', decision: await hooks.requestApproval!(approvalRequest('git diff --unified=8', true)) });
      decisions.push({ phase: 'review-write', decision: await hooks.requestApproval!(editApproval) });
      decisions.push({ phase: 'review-unknown', decision: await hooks.requestApproval!(approvalRequest('node -e "console.log(1)"')) });
      return;
    }
    if (text.includes('你是独立的防漂移检查员')) {
      decisions.push({ phase: 'drift-always-only', decision: await hooks.requestApproval!(approvalRequestWithKinds('git log -3', ['allow_session', 'allow_always', 'reject_once'])) });
      decisions.push({ phase: 'drift-read', decision: await hooks.requestApproval!(approvalRequest('git status --short', true)) });
      decisions.push({ phase: 'drift-write', decision: await hooks.requestApproval!(approvalRequest('git commit -m "unexpected"')) });
      decisions.push({ phase: 'drift-reject-always', decision: await hooks.requestApproval!(approvalRequestWithKinds('git add .', ['allow_once', 'reject_always'])) });
      hooks.emit({
        type: 'message.delta',
        data: { text: '<calli-drift>{"verdict":"aligned","score":"on_track","summary":"ok","gaps":[],"nextAction":"accept"}</calli-drift>' },
      });
      return;
    }
    hooks.emit({ type: 'message.delta', data: { text: 'done' } });
  });

  try {
    const main = await h.manager.createThread({ agent: 'fake', cwd: h.dir, title: '只读门禁主对话' });
    const child = await h.manager.forkThread(main.id, {
      agent: 'fake',
      grouped: true,
      lightweight: true,
      supervised: true,
      forkTag: '实现',
      firstMessage: 'REVIEW_AUTO_GATE original task',
    });
    await waitFor(() => h.store.listEventsOfType(child.id, 'turn.done').length > 0
      && !h.manager.activeTurnId(child.id));
    const supervision = h.manager.topicSupervision;
    supervision.watch(main.id, { mode: 'off' });

    const review = await supervision.startReview(main.id, { target: child.id, agent: 'fake' });
    const reviewerId = String(review.reviewerThreadId);
    await waitFor(() => decisions.some((d) => d.phase === 'review-write')
      && h.manager.pendingApprovals(reviewerId).length === 1);
    assert.deepEqual(decisions.find((d) => d.phase === 'review-read')!.decision, { optionId: 'once' });
    assert.deepEqual(decisions.find((d) => d.phase === 'review-write')!.decision, { optionId: 'deny' });
    assert.equal(decisions.some((d) => d.phase === 'review-unknown'), false);

    const unknown = h.manager.pendingApprovals(reviewerId)[0]!;
    assert.match(unknown.title, /node -e/);
    supervision.recoverReadOnlyCheckerApprovals();
    supervision.handleReadOnlyCheckerApproval(reviewerId);
    assert.equal(h.manager.pendingApprovals(reviewerId).length, 1, 'unknown command stays for the person');
    assert.throws(
      () => supervision.answer(main.id, { target: reviewerId, requestId: unknown.approvalId }),
      (error: any) => error?.status === 403 && /盲审员没有主对话代答/.test(String(error.message)),
    );
    const reviewResolved = h.store.listEventsOfType(reviewerId, 'approval.resolved');
    assert.equal(reviewResolved.length, 2);
    for (const event of reviewResolved) {
      const answeredBy = event.data.answeredBy as any;
      assert.equal(answeredBy.kind, 'supervisor');
      assert.equal(answeredBy.threadId, main.id);
      assert.match(String(answeredBy.reason), /只读检查自动(?:放行|拦截)/);
      assert.notEqual((event.data.decision as any).optionId, 'always');
    }
    assert.equal(supervision.reviewFor(child.id)?.autoApprove, false);

    const drift = await supervision.startDriftCheck(main.id, { target: child.id, agent: 'fake' });
    const checkerId = String(drift.checkerThreadId);
    await waitFor(() => h.manager.pendingApprovals(checkerId).length === 1
      && h.manager.pendingApprovals(checkerId)[0]!.title.includes('git log'));
    const alwaysOnly = h.manager.pendingApprovals(checkerId)[0]!;
    supervision.recoverReadOnlyCheckerApprovals();
    assert.equal(h.manager.pendingApprovals(checkerId).length, 1, 'allow_session/allow_always are never selected');
    assert.throws(
      () => supervision.answer(main.id, { target: checkerId, requestId: alwaysOnly.approvalId }),
      /盲审员没有主对话代答/,
    );
    // The person explicitly rejects the non-single-use allow request so the script can continue.
    h.manager.resolveApproval(alwaysOnly.approvalId, { optionId: 'deny' });
    await waitFor(() => decisions.some((d) => d.phase === 'drift-write'));
    assert.deepEqual(decisions.find((d) => d.phase === 'drift-read')!.decision, { optionId: 'once' });
    assert.deepEqual(decisions.find((d) => d.phase === 'drift-write')!.decision, { optionId: 'deny' });

    await waitFor(() => h.manager.pendingApprovals(checkerId).some((a) => a.title.includes('git add')));
    const rejectAlways = h.manager.pendingApprovals(checkerId).find((a) => a.title.includes('git add'))!;
    supervision.handleReadOnlyCheckerApproval(checkerId);
    assert.equal(h.manager.pendingApprovals(checkerId).length, 1, 'reject_always alone is never selected');
    h.manager.resolveApproval(rejectAlways.approvalId, { optionId: 'rejectAlways' });

    const driftResolved = h.store.listEventsOfType(checkerId, 'approval.resolved')
      .filter((event) => (event.data.answeredBy as any)?.reason?.includes('只读检查自动'));
    assert.equal(driftResolved.length, 2);
    for (const event of driftResolved) {
      assert.equal((event.data.answeredBy as any).threadId, main.id);
      assert.notEqual((event.data.decision as any).optionId, 'always');
      assert.notEqual((event.data.decision as any).optionId, 'session');
      assert.notEqual((event.data.decision as any).optionId, 'rejectAlways');
    }
    assert.equal(supervision.driftFor(child.id)?.autoApprove, false);
  } finally {
    await h.close();
  }
});

test('checker approval recovery scans pending requests after a missed approval event', async () => {
  const decisions: ApprovalDecision[] = [];
  const h = await setupIntegrationHarness(async (text, hooks) => {
    if (text.includes('RECOVERY_MISSED_EVENT')) {
      decisions.push(await hooks.requestApproval!(approvalRequest('git status --short')));
    }
  });
  try {
    const main = await h.manager.createThread({ agent: 'fake', cwd: h.dir, title: '恢复主对话' });
    const checker = await h.manager.forkThread(main.id, {
      agent: 'fake',
      grouped: true,
      lightweight: true,
      supervised: true,
      forkTag: '盲审',
      firstMessage: 'RECOVERY_MISSED_EVENT',
    });
    await waitFor(() => h.manager.pendingApprovals(checker.id).length === 1);
    const supervision = h.manager.topicSupervision;
    assert.equal(supervision.isReadOnlyChecker(checker.id), false, 'review marker has not been persisted yet');

    // Simulate restart reconciliation discovering the durable checker marker after the live event.
    h.store.appendEvent(checker.id, h.manager.activeTurnId(checker.id), 'turn.started', {
      text: '',
      review: true,
    });
    assert.equal(supervision.isReadOnlyChecker(checker.id), true);
    supervision.recoverReadOnlyCheckerApprovals();
    await waitFor(() => decisions.length === 1);
    assert.deepEqual(decisions[0], { optionId: 'once' });
    const resolved = h.store.listEventsOfType(checker.id, 'approval.resolved').at(-1)!;
    assert.equal((resolved.data.answeredBy as any).threadId, main.id);
    assert.match(String((resolved.data.answeredBy as any).reason), /只读检查自动放行/);
  } finally {
    await h.close();
  }
});
