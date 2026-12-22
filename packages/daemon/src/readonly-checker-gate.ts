import {
  LOCAL_FILE_EDIT_TOOLS,
  LOCAL_READ_TOOLS,
  SENSITIVE_PATH_RE,
  SHELL_TOOLS,
  approvalCommandOf,
  classifyApprovalRisk,
} from './approval-risk.js';

export type ReadOnlyCheckerDecision = 'allow_readonly' | 'reject_write' | 'ask_human';

export interface ReadOnlyCheckerApprovalResult {
  decision: ReadOnlyCheckerDecision;
  reason: string;
}

type ApprovalLike = { title: string; toolCall?: Record<string, unknown> };
type RiskOpts = { cwd?: string };
type Verdict = ReadOnlyCheckerApprovalResult;

const allow = (reason: string): Verdict => ({ decision: 'allow_readonly', reason });
const reject = (reason: string): Verdict => ({ decision: 'reject_write', reason });
const ask = (reason: string): Verdict => ({ decision: 'ask_human', reason });

// Reuses the existing sensitive-location list and adds dotenv, key and credential files. The
// negative look-ahead keeps .env.example/.env.sample/.env.template readable.
const EXTRA_SENSITIVE_PATH_RE = /(?:^|[/\\\s"'`=:])\.env(?:\.(?!(?:example|sample|template|dist)(?=$|[.\s"'`/\\]))[A-Za-z0-9_-]+)*(?=$|[\s"'`/\\;|&<>)*?]|$)|(?:^|[/\\])\.envrc(?=$|[\s"'`/\\])|(?:^|[/\\])id_(?:rsa|dsa|ecdsa|ed25519)(?=$|[\s"'`/\\])|(?:^|[/\\])(?:credentials|secrets?)(?:\.(?:json|ya?ml|toml|ini|txt))?(?=$|[\s"'`/\\])|\.(?:pem|p12|pfx|key)(?=$|[\s"'`/\\])|(?:^|[/\\])[A-Za-z0-9_.-]*(?:access[-_]?token|auth[-_]?token|refresh[-_]?token|api[-_]?key|client[-_]?secret)[A-Za-z0-9_.-]*\.(?:json|ya?ml|toml|ini|txt|env)(?=$|[\s"'`/\\])|(?:^|[\s"'`=:])\/(?:etc|root|boot|sys|proc)(?=$|[/\s"'`;|&<>)]|$)|(?:^|[/\\\s"'`=:])(?:publish-denylist|hub\.db(?:-(?:wal|shm))?|\.config[/\\]calli|\.local[/\\]state[/\\]remote-agent-hub)(?=$|[\s"'`/\\;|&<>)]|$)/i;

function touchesSensitivePath(text: string): boolean {
  return SENSITIVE_PATH_RE.test(text) || EXTRA_SENSITIVE_PATH_RE.test(text);
}

const WRITE_COMMANDS = new Set([
  'rm', 'rmdir', 'unlink', 'shred', 'mv', 'cp', 'mkdir', 'touch', 'chmod', 'chown', 'chgrp',
  'tee', 'dd', 'truncate', 'install', 'ln', 'kill', 'pkill', 'killall', 'systemctl', 'service',
  'mount', 'umount', 'reboot', 'shutdown', 'apt', 'apt-get', 'yum', 'dnf', 'pacman', 'brew',
]);

const READ_COMMANDS = new Set([
  'rg', 'grep', 'egrep', 'fgrep', 'ls', 'pwd', 'wc', 'head', 'tail', 'cat', 'nl', 'sort',
  'uniq', 'cut', 'tr', 'jq', 'stat', 'file', 'which', 'dirname', 'basename', 'readlink',
  'realpath', 'diff', 'cmp', 'sha256sum', 'shasum', 'md5sum', 'echo', 'printf', 'true',
  'false', 'test', '[', 'find', 'fd', 'sed',
]);

const DANGEROUS_ENV_RE = /^(?:LD_PRELOAD|LD_LIBRARY_PATH|NODE_OPTIONS|PATH|GIT_.*|BASH_ENV|ENV|SHELLOPTS|PS4|PAGER|GIT_PAGER|NPM_CONFIG_SCRIPT_SHELL|npm_config_script_shell)$/i;
const SAFE_ENV_VALUES: Record<string, RegExp> = {
  LC_ALL: /^(?:C|C\.UTF-8|en_US\.UTF-8)$/,
  CI: /^(?:1|true)$/i,
  NO_COLOR: /^\d*$/,
  FORCE_COLOR: /^[0-3]$/,
  CALLI_PUBLISH_DENYLIST: /^\/dev\/null$/,
};

interface LexedWord {
  value: string;
  raw: string;
  outputRedirect: boolean;
  inputRedirect: boolean;
  expansion: boolean;
  /** Pathname/brace metacharacters that appeared outside single/double quotes. */
  glob: boolean;
}

type LexResult =
  | { ok: true; segments: LexedWord[][] }
  | { ok: false; verdict: Verdict };

function isExpansionNext(ch: string | undefined): boolean {
  return Boolean(ch && /[A-Za-z0-9_?#$*@!{]/.test(ch));
}

/**
 * Quote-aware lexer. It only splits shell control operators that are outside quotes. Redirects
 * stay attached to their token so `2>&1` and `2>/dev/null` can be matched exactly.
 */
function lexShell(command: string): LexResult {
  if (/[\r\n]/.test(command)) {
    return { ok: false, verdict: reject('命令包含换行或回车，可能隐藏额外语句') };
  }
  const segments: LexedWord[][] = [[]];
  let i = 0;
  while (i < command.length) {
    while (i < command.length && /[\s\t]/.test(command[i]!)) i++;
    if (i >= command.length) break;
    const ch = command[i]!;
    if (ch === ';' || ch === '|' || ch === '&' || ch === '(' || ch === ')') {
      if (segments[segments.length - 1]!.length === 0) {
        return { ok: false, verdict: ask('命令存在空的或不完整的命令段') };
      }
      if (ch === ';') i++;
      else if (ch === '|') i += (command[i + 1] === '|' || command[i + 1] === '&') ? 2 : 1;
      else if (ch === '&') {
        if (command[i + 1] !== '&') {
          return { ok: false, verdict: reject('禁止后台执行或未识别的 & 控制符') };
        }
        i += 2;
      } else {
        return { ok: false, verdict: reject('禁止未加引号的子 shell 括号') };
      }
      segments.push([]);
      continue;
    }

    const start = i;
    let value = '';
    let outputRedirect = false;
    let inputRedirect = false;
    let expansion = false;
    let glob = false;
    let quote: "'" | '"' | null = null;
    while (i < command.length) {
      const c = command[i]!;
      if (quote === "'") {
        if (c === "'") quote = null;
        else value += c;
        i++;
        continue;
      }
      if (quote === '"') {
        if (c === '"') {
          quote = null;
          i++;
          continue;
        }
        if (c === '`' || (c === '$' && command[i + 1] === '(')) {
          return { ok: false, verdict: reject('禁止命令替换或反引号执行') };
        }
        if (c === '$' && (command[i + 1] === "'" || command[i + 1] === '"')) {
          return { ok: false, verdict: reject('禁止 ANSI-C 或本地化引号编码') };
        }
        if (c === '$' && isExpansionNext(command[i + 1])) expansion = true;
        if (c === '\\' && i + 1 < command.length) {
          value += command[i + 1];
          i += 2;
          continue;
        }
        value += c;
        i++;
        continue;
      }
      if (c === "'" || c === '"') {
        quote = c;
        i++;
        continue;
      }
      if (c === '\\') {
        if (i + 1 >= command.length) {
          return { ok: false, verdict: ask('命令以未完成的转义结尾') };
        }
        value += command[i + 1];
        i += 2;
        continue;
      }
      if (c === '`' || (c === '$' && command[i + 1] === '(')) {
        return { ok: false, verdict: reject('禁止命令替换或反引号执行') };
      }
      if (c === '$' && (command[i + 1] === "'" || command[i + 1] === '"')) {
        return { ok: false, verdict: reject('禁止 ANSI-C 或本地化引号编码') };
      }
      if ((c === '<' || c === '>') && command[i + 1] === '(') {
        return { ok: false, verdict: reject('禁止进程替换') };
      }
      if (c === '$' && isExpansionNext(command[i + 1])) expansion = true;
      if (/[\s;|()]/.test(c)) break;
      if (c === '&' && !outputRedirect && !inputRedirect) break;
      if (c === '>') outputRedirect = true;
      if (c === '<') inputRedirect = true;
      if ('*?[]{}'.includes(c)) glob = true;
      value += c;
      i++;
    }
    if (quote) return { ok: false, verdict: ask('命令存在未闭合引号') };
    if (i === start) {
      return { ok: false, verdict: ask('无法解析 shell 命令') };
    }
    segments[segments.length - 1]!.push({
      value,
      raw: command.slice(start, i),
      outputRedirect,
      inputRedirect,
      expansion,
      glob,
    });
  }
  if (segments[segments.length - 1]!.length === 0) {
    return { ok: false, verdict: ask('命令在控制符后缺少内容') };
  }
  return { ok: true, segments };
}

function skipWorkspaceOption(args: string[], i: number): number | null {
  const arg = args[i]!;
  if (arg === '-w' || arg === '--workspace') return i + 1 < args.length ? i + 2 : null;
  if (arg.startsWith('--workspace=') || /^-w.+/.test(arg)) return i + 1;
  return null;
}

function safeRepoRelativePath(value: string): boolean {
  if (!value || value.startsWith('-') || value.startsWith('/') || value.startsWith('~') || /^[A-Za-z]:[\\/]/.test(value)) {
    return false;
  }
  return !value.replace(/\\/g, '/').split('/').includes('..');
}

const TSC_WRITE_OPTION_RE = /^--(?:build|generateTrace|generateCpuProfile|tsBuildInfoFile|incremental|composite|outDir|outFile|out$|declaration|declarationDir|emitDeclarationOnly|sourceMap|inlineSourceMap)/i;

function validateTsc(args: string[], requireNoEmit = true): Verdict {
  let noEmit = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--noEmit') {
      if (args[i + 1] === 'false') return reject('禁止关闭 --noEmit');
      noEmit = true;
      continue;
    }
    if (arg === '--noEmit=true') {
      noEmit = true;
      continue;
    }
    if (arg === '--noEmit=false' || arg === '-b' || TSC_WRITE_OPTION_RE.test(arg)) {
      return reject(`tsc 参数可能写入产物或执行构建：${arg}`);
    }
    if (arg === '-p' || arg === '--project') {
      const project = args[++i];
      if (!project) return ask(`${arg} 缺少项目路径`);
      if (!safeRepoRelativePath(project)) return reject('tsc 项目路径必须是仓库内相对路径');
      continue;
    }
    if (arg.startsWith('--project=')) {
      const project = arg.slice('--project='.length);
      if (!safeRepoRelativePath(project)) return reject('tsc 项目路径必须是仓库内相对路径');
      continue;
    }
    if (arg === '--pretty' || arg === '--skipLibCheck') {
      if (args[i + 1] === 'true' || args[i + 1] === 'false') i++;
      continue;
    }
    if (/^--(?:pretty|skipLibCheck)=(?:true|false)$/.test(arg)) continue;
    if (arg === '--listFilesOnly' || arg === '--listFilesOnly=true') continue;
    return ask(`未列入只读白名单的 tsc 参数：${arg}`);
  }
  if (requireNoEmit && !noEmit) return ask('tsc 只有显式 --noEmit 才允许自动执行');
  return allow('只读类型检查命令');
}

type TestRunner = 'node' | 'vitest' | 'npm-test';

const NODE_TEST_VALUE_OPTIONS = new Set([
  '--test-name-pattern', '--test-skip-pattern', '--test-concurrency', '--test-timeout', '--test-shard',
]);
const NODE_TEST_FLAG_OPTIONS = new Set([
  '--test', '--test-only', '--test-force-exit', '--test-isolation=none', '--test-isolation=process',
]);
const VITEST_VALUE_OPTIONS = new Set(['-t', '--testNamePattern', '--test-name-pattern']);
const VITEST_FLAG_OPTIONS = new Set([
  '--run', '--silent', '--no-color', '--passWithNoTests', '--bail', '--sequence.shuffle=false',
]);
const SAFE_REPORTERS = new Set([
  'default', 'verbose', 'dot', 'json', 'junit', 'tap', 'spec', 'github-actions', 'hanging-process',
]);

function testOptionExecutionRisk(arg: string, runner: TestRunner): string | null {
  if (arg === '-r' || /^-r.+/.test(arg) || /^--(?:require|import|loader|experimental-loader)(?:=|$)/.test(arg)) {
    return `${arg} 可能预加载或执行外部模块`;
  }
  if (/^-c.*$/.test(arg) || /^--config(?:File)?(?:=|$)/i.test(arg)) {
    return `${arg} 可能加载外部测试配置`;
  }
  if (/^--(?:setupFiles|setup-files|globalSetup|global-setup)(?:=|$)/i.test(arg)) {
    return `${arg} 可能执行外部 setup 文件`;
  }
  if (/^--inspect/.test(arg)) return `${arg} 开放调试执行入口`;
  if (/^--(?:outputFile|output-file|test-reporter-destination|coverage|experimental-test-coverage)(?:=|$|\.)/i.test(arg)) {
    return `${arg} 可能写入报告或覆盖率文件`;
  }
  if (runner !== 'node' && (arg === '-u' || arg === '--update' || /^--update(?:Snapshot|Snapshots)?(?:=|$)/i.test(arg))) {
    return `${arg} 会更新快照或写入测试产物`;
  }
  return null;
}

function validateTestReporter(value: string): boolean {
  return value.split(',').every((reporter) => SAFE_REPORTERS.has(reporter.trim()));
}

/** Strict test-runner args: no preload/config/setup/custom reporter/output modules. */
function validateTestRunnerArgs(args: string[], runner: TestRunner): Verdict {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--') continue;
    const executionRisk = testOptionExecutionRisk(arg, runner);
    if (executionRisk) return reject(executionRisk);

    if (!arg.startsWith('-')) {
      if (!safeRepoRelativePath(arg)) {
        return reject(`测试目标必须是仓库内相对路径或名称：${arg}`);
      }
      continue;
    }

    const eq = arg.indexOf('=');
    const name = eq >= 0 ? arg.slice(0, eq) : arg;
    const inlineValue = eq >= 0 ? arg.slice(eq + 1) : undefined;

    if (name === '--reporter' || name === '--test-reporter' || name === '--testReporters') {
      const reporter = inlineValue ?? args[++i];
      if (!reporter || !validateTestReporter(reporter)) {
        return reject(`自定义 reporter 可能加载外部代码或写文件：${reporter ?? '(空)'}`);
      }
      continue;
    }

    if (NODE_TEST_VALUE_OPTIONS.has(name) || VITEST_VALUE_OPTIONS.has(name)) {
      const value = inlineValue ?? args[++i];
      if (!value) return ask(`${name} 缺少参数值`);
      continue;
    }
    if (runner === 'npm-test' && arg === '--runInBand') continue;
    if (NODE_TEST_FLAG_OPTIONS.has(arg) || VITEST_FLAG_OPTIONS.has(arg)) continue;
    return ask(`未列入只读白名单的测试参数：${arg}`);
  }
  return allow('仓库内只读测试命令');
}

function validateNodeTest(command: 'node' | 'tsx', args: string[]): Verdict {
  if (args.some((arg) => arg === '-e' || arg === '--eval' || arg === '-p' || arg === '--print')) {
    return ask('内联脚本需要人工审批');
  }
  if (!args.includes('--test')) return ask(`${command} 只有 --test 模式才允许自动执行`);
  return validateTestRunnerArgs(args, 'node');
}

function validateVitest(args: string[]): Verdict {
  if (args[0] !== 'run') return ask('vitest 只允许 run 模式');
  return validateTestRunnerArgs(args.slice(1), 'vitest');
}

const GIT_WRITE_SUBCOMMANDS = new Set([
  'add', 'commit', 'push', 'reset', 'checkout', 'switch', 'merge', 'rebase', 'cherry-pick',
  'clean', 'stash', 'apply', 'am', 'rm', 'mv', 'clone', 'init', 'fetch', 'pull', 'restore',
  'tag', 'notes', 'update-ref', 'reflog',
]);

const GIT_READ_SUBCOMMANDS = new Set([
  'status', 'diff', 'log', 'show', 'rev-parse', 'merge-base', 'ls-files', 'ls-tree', 'cat-file',
  'grep', 'blame', 'shortlog', 'describe', 'name-rev', 'for-each-ref', 'rev-list', 'diff-tree',
  'show-ref', 'symbolic-ref',
]);

function validateGitLsRemote(args: string[]): Verdict {
  const allowedFlags = new Set(['--heads', '-h', '--tags', '-t', '--refs', '--quiet', '-q', '--exit-code', '--get-url', '--symref']);
  let optionsEnded = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (!optionsEnded && arg === '--') {
      optionsEnded = true;
      continue;
    }
    if (!optionsEnded && arg.startsWith('-')) {
      if (arg === '-u' || arg.startsWith('-u')
        || /^--(?:upload-pack|receive-pack|exec|config|output|ou|o$|open|ext(?:$|-d)|external|paginate|pager)/i.test(arg)) {
        return reject(`git ls-remote 参数可能执行外部程序、注入配置或写文件：${arg}`);
      }
      if (arg === '--sort') {
        if (!args[++i]) return ask('git ls-remote --sort 缺少参数值');
        continue;
      }
      if (arg.startsWith('--sort=')) continue;
      if (allowedFlags.has(arg)) continue;
      return ask(`未确认的 git ls-remote 参数：${arg}`);
    }
    if (/^(?:ext|fd)::/i.test(arg)) {
      return reject(`git ls-remote 禁止外部传输协议：${arg}`);
    }
    if (touchesSensitivePath(arg)) {
      return reject('git ls-remote 目标指向敏感路径');
    }
  }
  return allow('只读 git ls-remote');
}

function validateGitBranch(args: string[]): Verdict {
  const allowed = new Set(['--list', '-l', '-a', '--all', '-r', '--remotes', '--show-current']);
  const valueOptions = new Set(['--contains', '--merged', '--no-merged']);
  let positional = 0;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (valueOptions.has(arg)) {
      if (i + 1 < args.length && !args[i + 1]!.startsWith('-')) i++;
      continue;
    }
    if (/^--(?:contains|merged|no-merged)=/.test(arg)) continue;
    if (allowed.has(arg)) continue;
    if (/^--(?:delete|move|copy|force|set-upstream|unset-upstream|edit-description|track|no-track|create-reflog)/.test(arg)
      || /^-[dDmMcCufF]/.test(arg)) {
      return reject(`git branch 包含修改分支的参数：${arg}`);
    }
    if (arg.startsWith('-')) return ask(`未确认的 git branch 参数：${arg}`);
    positional++;
  }
  const queryMode = args.some((arg) => arg === '--list' || arg === '-l' || arg === '-a' || arg === '--all'
    || arg === '-r' || arg === '--remotes' || arg === '--show-current'
    || arg.startsWith('--contains') || arg.startsWith('--merged') || arg.startsWith('--no-merged'));
  if (positional > 0 && !queryMode) {
    return reject('git branch 带位置参数且不是查询模式，会创建或修改分支');
  }
  return allow('只读 git branch 查询');
}

function validateGitSymbolicRef(args: string[]): Verdict {
  let positional = 0;
  for (const arg of args) {
    if (arg === '--short' || arg === '--quiet' || arg === '-q') continue;
    if (arg === '--delete' || arg === '-d' || arg === '-m' || arg === '--message') {
      return reject(`git symbolic-ref 包含修改参数：${arg}`);
    }
    if (arg.startsWith('-')) return ask(`未确认的 git symbolic-ref 参数：${arg}`);
    positional++;
  }
  if (positional > 1) return reject('git symbolic-ref 同时给出名称和值，会修改引用');
  return allow('只读 git symbolic-ref 查询');
}

function validateGitWorktree(args: string[]): Verdict {
  const sub = args[0];
  if (sub === 'list') {
    if (args.slice(1).some((arg) => arg !== '--porcelain' && arg !== '-z')) {
      return ask('未确认的 git worktree list 参数');
    }
    return allow('只读 git worktree list');
  }
  if (sub && ['add', 'remove', 'move', 'prune', 'repair', 'lock', 'unlock'].includes(sub)) {
    return reject(`git worktree ${sub} 会修改工作区或元数据`);
  }
  return ask('未确认的 git worktree 子命令');
}

function validateGit(args: string[]): Verdict {
  let i = 0;
  while (i < args.length) {
    const arg = args[i]!;
    if (arg === '-C' || arg === '--git-dir' || arg === '--work-tree') {
      const path = args[i + 1];
      if (!path) return ask(`${arg} 缺少目录参数`);
      if (touchesSensitivePath(path)) return reject('git 目录参数指向敏感路径');
      i += 2;
      continue;
    }
    if (/^-C.+/.test(arg) || /^--(?:git-dir|work-tree)=.+/.test(arg)) {
      const path = arg.startsWith('-C') ? arg.slice(2) : arg.slice(arg.indexOf('=') + 1);
      if (touchesSensitivePath(path)) return reject('git 目录参数指向敏感路径');
      i++;
      continue;
    }
    if (arg === '--no-pager' || arg === '-P') {
      i++;
      continue;
    }
    if (arg === '-c' || arg.startsWith('-c') || arg === '--config-env' || arg.startsWith('--config-env=')
      || arg === '--exec-path' || arg.startsWith('--exec-path=') || arg === '--paginate' || arg === '-p') {
      return reject(`禁止通过 git 全局参数注入配置或执行路径：${arg}`);
    }
    if (arg.startsWith('-')) return ask(`未确认的 git 全局参数：${arg}`);
    break;
  }
  const sub = args[i];
  if (!sub) return ask('git 命令缺少只读子命令');
  const rest = args.slice(i + 1);
  if (GIT_WRITE_SUBCOMMANDS.has(sub)) return reject(`git ${sub} 会写入仓库、工作区或远端`);
  if (sub === 'branch') return validateGitBranch(rest);
  if (sub === 'symbolic-ref') return validateGitSymbolicRef(rest);
  if (sub === 'worktree') return validateGitWorktree(rest);
  if (sub === 'ls-remote') return validateGitLsRemote(rest);
  if (!GIT_READ_SUBCOMMANDS.has(sub)) return ask(`未列入只读白名单的 git 子命令：${sub}`);

  for (const arg of rest) {
    // Git accepts unambiguous long-option abbreviations. Reject every prefix that could resolve
    // to an output writer, pager, external converter or config loader.
    if (arg === '--o' || /^--(?:ou|open|ext(?:$|-d)|external|textc|exec|config|paginate|pager|upload-pack|receive-pack)/i.test(arg)) {
      return reject(`git 选项可能写文件、执行外部程序或注入配置：${arg}`);
    }
    if (sub === 'grep' && (arg === '-O' || arg.startsWith('-O'))) {
      return reject('git grep 的 -O pager 参数可能执行外部程序');
    }
    if (sub === 'cat-file' && /^--filt/.test(arg)) {
      return reject('git cat-file --filters 或其缩写可能执行仓库配置的过滤器');
    }
  }
  return allow(`只读 git ${sub}`);
}

const NPM_WRITE_COMMANDS = new Set([
  'install', 'i', 'ci', 'uninstall', 'remove', 'rm', 'update', 'upgrade', 'publish', 'build',
]);

function validWorkspaceValue(value: string | undefined): boolean {
  return Boolean(value && /^[A-Za-z0-9_@/.-]+$/.test(value) && safeRepoRelativePath(value));
}

function validateNpmTestArgs(args: string[], mode: 'test' | 'typecheck' | 'publish' = 'test'): Verdict {
  const separator = args.indexOf('--');
  const before = separator >= 0 ? args.slice(0, separator) : args;
  const passthrough = separator >= 0 ? args.slice(separator + 1) : [];
  for (let i = 0; i < before.length; i++) {
    const arg = before[i]!;
    if (arg === '-w' || arg === '--workspace') {
      if (!validWorkspaceValue(before[++i])) return reject('npm workspace 必须是仓库内的合法包名或相对路径');
      continue;
    }
    if (arg.startsWith('--workspace=')) {
      if (!validWorkspaceValue(arg.slice('--workspace='.length))) return reject('npm workspace 路径不安全');
      continue;
    }
    if (/^-w.+/.test(arg)) {
      if (!validWorkspaceValue(arg.slice(2))) return reject('npm workspace 路径不安全');
      continue;
    }
    if (arg === '--script-shell' || arg.startsWith('--script-shell=')) {
      return reject('npm --script-shell 可能执行任意 shell');
    }
    if (arg.startsWith('-')) return ask(`未确认的 npm 参数：${arg}`);
    return ask(`npm 脚本前出现未知位置参数：${arg}`);
  }
  if (mode === 'typecheck') return validateTsc(passthrough, false);
  if (mode === 'publish') {
    return passthrough.length ? ask('check:publish 不接受未确认的透传参数') : allow('发布敏感信息检查');
  }
  return validateTestRunnerArgs(passthrough, 'npm-test');
}

function validateNpm(args: string[]): Verdict {
  const separator = args.indexOf('--');
  const npmArgs = separator >= 0 ? args.slice(0, separator) : args;
  for (let i = 0; i < npmArgs.length; i++) {
    const arg = npmArgs[i]!;
    if (arg === '-w' || arg === '--workspace') {
      if (!validWorkspaceValue(npmArgs[i + 1])) return reject('npm workspace 必须是仓库内的合法包名或相对路径');
      i++;
    } else if (arg.startsWith('--workspace=') && !validWorkspaceValue(arg.slice('--workspace='.length))) {
      return reject('npm workspace 路径不安全');
    } else if (/^-w.+/.test(arg) && !validWorkspaceValue(arg.slice(2))) {
      return reject('npm workspace 路径不安全');
    }
  }
  let i = 0;
  while (i < args.length) {
    const skipped = skipWorkspaceOption(args, i);
    if (skipped !== null) {
      i = skipped;
      continue;
    }
    break;
  }
  const command = args[i];
  if (!command) return ask('npm 命令缺少子命令');
  if (NPM_WRITE_COMMANDS.has(command)) return reject(`npm ${command} 会安装依赖、写入构建产物或发布`);
  if (command === 'test') return validateNpmTestArgs(args.slice(i + 1));
  if (command === 'run' || command === 'run-script') {
    let scriptIndex = i + 1;
    while (scriptIndex < args.length) {
      const skipped = skipWorkspaceOption(args, scriptIndex);
      if (skipped === null) break;
      scriptIndex = skipped;
    }
    const script = args[scriptIndex];
    if (!script) return ask('npm run 缺少脚本名');
    if (script === 'build' || script === 'publish' || script === 'install') {
      return reject(`npm run ${script} 会写入产物、依赖或发布`);
    }
    if (script !== 'typecheck' && script !== 'check:publish' && !/^test(?::[A-Za-z0-9_.*-]+)*$/.test(script)) {
      return ask(`未列入只读白名单的 npm 脚本：${script}`);
    }
    const mode = script === 'typecheck' ? 'typecheck' : script === 'check:publish' ? 'publish' : 'test';
    return validateNpmTestArgs([...args.slice(i + 1, scriptIndex), ...args.slice(scriptIndex + 1)], mode);
  }
  if (command === 'exec') {
    const separator = args.indexOf('--', i + 1);
    if (separator < 0 || separator !== i + 1) {
      return ask('npm exec 只允许 `npm exec -- <command>` 形式');
    }
    const inner = args.slice(separator + 1);
    if (inner[0] === 'tsc') return validateTsc(inner.slice(1));
    return ask('npm exec 只允许自动执行 tsc --noEmit');
  }
  return ask(`未列入只读白名单的 npm 子命令：${command}`);
}

function validateNpx(args: string[]): Verdict {
  const pkg = args[0];
  if (pkg === 'tsc') return validateTsc(args.slice(1));
  if (pkg === 'vitest') return validateVitest(args.slice(1));
  if (pkg === 'tsx') return validateNodeTest('tsx', args.slice(1));
  return ask(`npx 只允许 tsc/vitest/tsx，收到：${pkg ?? '(空)'}`);
}

function validateRg(args: string[]): Verdict {
  for (const arg of args) {
    if (arg === '--pre' || arg.startsWith('--pre=') || arg === '--pre-glob' || arg.startsWith('--pre-glob=')) {
      return reject(`rg ${arg} 可能执行外部预处理器`);
    }
  }
  return allow('只读 rg 搜索');
}

function validateFind(args: string[]): Verdict {
  const exactReject = new Set(['-exec', '-execdir', '-ok', '-okdir', '-delete']);
  for (const arg of args) {
    if (exactReject.has(arg)) return reject(`find ${arg} 会执行命令或删除文件`);
    if (arg === '-fls' || arg.startsWith('-fls') || arg.startsWith('-fprint')) return reject(`find ${arg} 会把结果写入文件`);
  }
  return allow('只读 find 查询');
}

function validateFd(args: string[]): Verdict {
  for (const arg of args) {
    if (/^-x/.test(arg) || /^-X/.test(arg) || arg.startsWith('--exec')) {
      return reject(`fd ${arg} 会执行外部命令`);
    }
  }
  return allow('只读 fd 查询');
}

const SORT_LONG_FLAGS = new Set([
  '--reverse', '--unique', '--numeric-sort', '--ignore-case', '--ignore-leading-blanks',
  '--dictionary-order', '--general-numeric-sort', '--human-numeric-sort', '--month-sort',
  '--random-sort', '--version-sort', '--check', '--stable', '--zero-terminated',
  '--ignore-nonprinting',
]);
const SORT_LONG_VALUE_OPTIONS = new Set(['--key', '--field-separator']);
const SORT_SHORT_FLAG_CHARS = new Set([
  'r', 'u', 'n', 'f', 'b', 'd', 'g', 'h', 'M', 'R', 'V', 'c', 'C', 's', 'z',
]);

function validateSort(args: string[]): Verdict {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '-o' || arg.startsWith('-o') || arg === '-T' || arg.startsWith('-T')
      || /^--o/.test(arg) || /^--compress/.test(arg) || /^--temp/.test(arg) || /^--files0/.test(arg)) {
      return reject(`sort ${arg} 可能写文件、执行压缩程序或读取文件列表`);
    }
    if (SORT_LONG_FLAGS.has(arg)) continue;
    if (SORT_LONG_VALUE_OPTIONS.has(arg)) {
      if (!args[++i]) return ask(`sort ${arg} 缺少参数值`);
      continue;
    }
    const longName = arg.includes('=') ? arg.slice(0, arg.indexOf('=')) : arg;
    if (SORT_LONG_VALUE_OPTIONS.has(longName) && arg.includes('=')) continue;
    if (arg === '-k' || arg === '-t') {
      if (!args[++i]) return ask(`sort ${arg} 缺少参数值`);
      continue;
    }
    if (/^-[A-Za-z]*[oT]/.test(arg)) return reject(`sort ${arg} 包含输出文件或临时目录选项`);
    if (/^-[kt].+/.test(arg)) continue;
    if (/^-[A-Za-z]+$/.test(arg)) {
      const chars = arg.slice(1);
      if ([...chars].every((ch) => SORT_SHORT_FLAG_CHARS.has(ch))) continue;
    }
    if (arg.startsWith('-')) return ask(`未列入只读白名单的 sort 参数：${arg}`);
  }
  return allow('只读 sort');
}

function validateUniq(args: string[]): Verdict {
  let positional = 0;
  let optionsEnded = false;
  const valueOptions = new Set(['-f', '-s', '-w', '--skip-fields', '--skip-chars', '--check-chars']);
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (!optionsEnded && arg === '--') {
      optionsEnded = true;
      continue;
    }
    if (!optionsEnded && valueOptions.has(arg)) {
      i++;
      continue;
    }
    if (!optionsEnded && arg.startsWith('-')) continue;
    positional++;
  }
  if (positional > 1) return reject('uniq 的第二个位置参数是输出文件');
  return allow('只读 uniq');
}

function parseSedAddress(script: string, start: number): number {
  let i = start;
  const parseOne = (from: number): number => {
    let j = from;
    if (script[j] === '/') {
      j++;
      while (j < script.length) {
        if (script[j] === '\\') {
          j += 2;
          continue;
        }
        if (script[j] === '/') return j + 1;
        j++;
      }
      return -1;
    }
    if (script[j] === '$') return j + 1;
    if (/[0-9]/.test(script[j] ?? '')) {
      while (/[0-9]/.test(script[j] ?? '')) j++;
      return j;
    }
    return from;
  };
  const first = parseOne(i);
  if (first < 0) return -1;
  if (first === i) return i;
  i = first;
  if (script[i] === ',') {
    const second = parseOne(i + 1);
    if (second < 0 || second === i + 1) return -1;
    i = second;
  }
  if (script[i] === '!') i++;
  return i;
}

function parseSedSubstitute(script: string, start: number): Verdict & { next?: number } {
  const delimiter = script[start + 1];
  if (!delimiter || delimiter === '\\' || delimiter === '\n') return ask('sed 替换命令缺少分隔符');
  let j = start + 2;
  for (let part = 0; part < 2; part++) {
    let closed = false;
    while (j < script.length) {
      if (script[j] === '\\') {
        j += 2;
        continue;
      }
      if (script[j] === delimiter) {
        j++;
        closed = true;
        break;
      }
      j++;
    }
    if (!closed) return ask('sed 替换命令不完整');
  }
  let flags = '';
  while (j < script.length && !/[\s;]/.test(script[j]!)) {
    flags += script[j];
    j++;
  }
  if (/[wW]/.test(flags)) return reject('sed 的 w/W 标志会写入文件');
  if (/[eE]/.test(flags)) return reject('sed 的 e 标志会执行命令');
  if (!/^[0-9gpiImMxX]*$/.test(flags)) return ask(`sed 替换包含未确认的标志：${flags}`);
  while (j < script.length && script[j] === ' ') j++;
  if (j < script.length && script[j] !== ';') return ask('sed 替换命令后存在未确认内容');
  return { ...allow('只读 sed 打印替换'), next: j };
}

function validateSedScript(script: string): Verdict {
  let pos = 0;
  let commands = 0;
  while (pos < script.length) {
    while (pos < script.length && /[\s;]/.test(script[pos]!)) pos++;
    if (pos >= script.length) break;
    const addressed = parseSedAddress(script, pos);
    if (addressed < 0) return ask('sed 地址表达式无法确认');
    pos = addressed;
    while (pos < script.length && /\s/.test(script[pos]!)) pos++;
    const command = script[pos];
    if (!command) return ask('sed 脚本缺少命令');
    if (command === 'w' || command === 'W') return reject('sed w/W 命令会写入文件');
    if (command === 'e') return reject('sed e 命令会执行外部程序');
    if (command === 'r') return ask('sed r 命令会读取额外文件，需要人工确认');
    if (command === 'p') {
      pos++;
      while (pos < script.length && script[pos] === ' ') pos++;
      if (pos < script.length && script[pos] !== ';') return ask('sed p 命令后存在未确认内容');
    } else if (command === 's') {
      const result = parseSedSubstitute(script, pos);
      if (result.decision !== 'allow_readonly') return result;
      pos = result.next!;
    } else {
      return ask(`sed 只允许 p 和纯打印 s 替换，收到命令 ${command}`);
    }
    commands++;
    if (commands > 100) return ask('sed 脚本过长或命令过多');
  }
  if (commands === 0) return ask('sed 脚本没有可确认的打印命令');
  return allow('只读 sed 打印或替换');
}

function validateSed(args: string[]): Verdict {
  const scripts: string[] = [];
  let sawExpression = false;
  let positional = 0;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '-i' || arg === '--in-place' || /^-i[A-Za-z.]/.test(arg) || arg.startsWith('--in-place=')) {
      return reject('sed -i/--in-place 会直接修改文件');
    }
    if (arg === '-f' || arg === '--file' || arg.startsWith('--file=')) {
      return ask('sed -f 从文件加载脚本，需要人工确认');
    }
    if (arg === '-e' || arg === '--expression') {
      const script = args[++i];
      if (!script) return ask('sed -e 缺少脚本');
      scripts.push(script);
      sawExpression = true;
      continue;
    }
    if (arg.startsWith('--expression=')) {
      scripts.push(arg.slice('--expression='.length));
      sawExpression = true;
      continue;
    }
    if (arg === '-n' || arg === '--quiet' || arg === '--silent' || arg === '-E' || arg === '-r'
      || arg === '-G' || arg === '-z' || arg === '-s' || arg === '--separate' || arg === '--posix'
      || arg === '-b' || arg === '--binary') {
      continue;
    }
    if (arg.startsWith('-')) return ask(`未确认的 sed 参数：${arg}`);
    if (!sawExpression && positional === 0) scripts.push(arg);
    positional++;
  }
  if (!scripts.length) return ask('sed 缺少脚本');
  for (const script of scripts) {
    const result = validateSedScript(script);
    if (result.decision !== 'allow_readonly') return result;
  }
  return allow('只读 sed 打印或替换');
}

function validateFile(args: string[]): Verdict {
  if (args.some((arg) => arg === '-C' || arg === '--compile')) {
    return reject('file -C/--compile 会写入编译后的 magic 文件');
  }
  return allow('只读 file 查询');
}

const HELP_TRAILING_FLAGS = new Set(['--help', '-h', '--version', '-V']);
const SHORT_HELP_DENIED_COMMANDS = new Set([
  'mysql', 'mysqldump', 'psql', 'redis-cli', 'mongo', 'mongosh', 'sqlite3',
  'ldapsearch', 'ping', 'nc', 'dig', 'host',
]);
const HELP_SUBCOMMAND_RE = /^\+?[a-zA-Z0-9][a-zA-Z0-9:_-]{0,40}$/;
const HELP_COMMAND_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const HELP_DENIED_COMMANDS = new Set([
  'sh', 'bash', 'zsh', 'dash', 'ksh', 'csh', 'tcsh', 'fish', 'ash',
  'env', 'sudo', 'su', 'doas', 'eval', 'exec', 'xargs', 'nohup', 'setsid', 'timeout', 'watch',
  'command', 'builtin', 'source', 'time', 'nice', 'ionice', 'stdbuf', 'chroot', 'unshare', 'nsenter',
  'python', 'python2', 'python3', 'perl', 'ruby', 'php', 'awk', 'gawk', 'mawk', 'nawk',
  'lua', 'node', 'nodejs', 'deno', 'bun', 'tsx', 'java', 'javac', 'go', 'rustc', 'osascript',
  'powershell', 'pwsh', 'cmd', 'busybox',
  'curl', 'wget', 'ssh', 'scp', 'sftp', 'rsync', 'nc', 'ncat', 'netcat', 'telnet', 'ftp', 'socat',
  'make', 'cmake', 'ninja', 'crontab', 'at', 'docker', 'podman', 'systemctl', 'journalctl',
  'useradd', 'userdel', 'usermod', 'groupadd', 'passwd', 'visudo', 'ip', 'iptables', 'nft',
]);

function arePureHelpSubcommands(tokens: string[], maxCount: number): boolean {
  if (tokens.length > maxCount) return false;
  return tokens.every((token) =>
    !token.startsWith('-') && HELP_SUBCOMMAND_RE.test(token) && !touchesSensitivePath(token),
  );
}

function isPureHelpOrVersionCommand(command: string, args: string[]): boolean {
  if (args.length === 0) return false;
  const lower = command.toLowerCase();
  if (!HELP_COMMAND_NAME_RE.test(command) || command.includes('..')) return false;
  if (WRITE_COMMANDS.has(lower) || HELP_DENIED_COMMANDS.has(lower)) return false;
  if (touchesSensitivePath(command)) return false;

  // Form (b): leading `help` subcommand followed by 0..3 pure subcommand tokens.
  if (args[0] === 'help') {
    return arePureHelpSubcommands(args.slice(1), 3);
  }

  // Form (a): trailing `--help`/`-h`/`--version`/`-V` preceded by 0..4 pure subcommand tokens.
  const last = args[args.length - 1]!;
  if (!HELP_TRAILING_FLAGS.has(last)) return false;
  if ((last === '-h' || last === '-V') && SHORT_HELP_DENIED_COMMANDS.has(lower)) return false;
  return arePureHelpSubcommands(args.slice(0, -1), 4);
}

const LARK_IM_READ_ACTIONS = new Set([
  '+chat-search', '+chat-list', '+chat-messages-list', '+messages-search', '+messages-mget', '+chat-members-list',
]);
const LARK_IM_READ_TWO_TOKEN = new Set(['chats list', 'messages list', 'messages get']);
const LARK_CONTENT_READ_DOMAINS = new Set([
  'docs', 'docx', 'wiki', 'drive', 'sheets', 'bitable', 'calendar', 'minutes', 'vc',
]);
const LARK_CONTENT_READ_ACTIONS = new Set([
  '+fetch', '+search', '+list', '+get', 'get', 'list', 'search', 'info', 'read',
]);
const LARK_WRITE_TOKEN_RE = /(?:^|[-_+:])(?:send|reply|forward|create|update|delete|remove|patch|write|upload|batch[-_]?delete|add[-_]?member|kick|grant|apply)(?:$|[-_+:])/i;
const LARK_BAD_FLAG_RE = /^(?:-o|--output(?:-[a-z-]+)?(?:=|$)|--out(?:=|$)|--save(?:-[a-z-]+)?(?:=|$)|--dest(?:=|$)|--write(?:=|$)|--download(?:-[a-z-]+)?(?:=|$)|--upload(?:=|$)|--config(?:-file)?(?:=|$)|--exec(?:=|$)|--script(?:=|$)|--body-file(?:=|$)|--data-file(?:=|$)|--input-file(?:=|$)|--params-file(?:=|$)|--cookie(?:=|$)|--app[-_]?secret(?:=|$)|--(?:access|auth|refresh|api)[-_]?token(?:=|$))/i;

const BYTEDCLI_SINGLE_READ_ACTIONS: Record<string, Set<string>> = {
  log: new Set(['search-psm-log', 'get', 'search', 'query', 'list']),
  codebase: new Set(['search', 'get', 'list', 'read', 'diff']),
  meego: new Set(['get', 'list', 'search', 'query']),
  tcc: new Set(['get', 'list', 'diff']),
  bits: new Set(['get', 'list', 'status', 'log']),
};
const BYTEDCLI_TWO_TOKEN_READ_ACTIONS = new Set(['codebase mr get', 'codebase mr list']);
const BYTEDCLI_WRITE_TOKEN_RE = /(?:^|[-_+:])(?:create|update|delete|release|deploy|publish|merge|apply|grant|request|approve|trigger|submit|write)(?:$|[-_+:])/i;
const BYTEDCLI_BAD_FLAG_RE = /^(?:-o|--output(?:-[a-z-]+)?(?:=|$)|--out(?:=|$)|--save(?:-[a-z-]+)?(?:=|$)|--dest(?:=|$)|--write(?:=|$)|--download(?:=|$)|--upload(?:=|$)|--config(?:-file)?(?:=|$)|--exec(?:=|$)|--apply(?:=|$)|--submit(?:=|$)|--publish(?:=|$)|--deploy(?:=|$)|--app[-_]?secret(?:=|$)|--(?:access|auth|refresh|api)[-_]?token(?:=|$))/i;

function leadingSubcommands(args: string[]): string[] {
  const out: string[] = [];
  for (const arg of args) {
    if (arg.startsWith('-')) break;
    out.push(arg);
  }
  return out;
}

function skipLeadingProfileFlag(args: string[]): string[] {
  let i = 0;
  while (i < args.length) {
    const arg = args[i]!;
    if (arg === '--profile') {
      const value = args[i + 1];
      if (!value || !/^[A-Za-z0-9._-]+$/.test(value) || touchesSensitivePath(value)) return args;
      i += 2;
      continue;
    }
    if (arg.startsWith('--profile=')) {
      const value = arg.slice('--profile='.length);
      if (!value || !/^[A-Za-z0-9._-]+$/.test(value) || touchesSensitivePath(value)) return args;
      i += 1;
      continue;
    }
    break;
  }
  return args.slice(i);
}

function validateLarkCli(args: string[]): Verdict {
  const trimmed = skipLeadingProfileFlag(args);
  const subs = leadingSubcommands(trimmed);
  const domain = subs[0]?.toLowerCase() ?? '';
  const action = subs[1]?.toLowerCase() ?? '';
  const third = subs[2]?.toLowerCase() ?? '';

  const isAllowedRead = (domain === 'im' && (LARK_IM_READ_ACTIONS.has(action) || LARK_IM_READ_TWO_TOKEN.has(`${action} ${third}`)))
    || (LARK_CONTENT_READ_DOMAINS.has(domain) && LARK_CONTENT_READ_ACTIONS.has(action));

  if (isAllowedRead) {
    for (const arg of args) {
      if (arg.startsWith('-') && LARK_BAD_FLAG_RE.test(arg)) {
        return reject(`lark-cli 参数可能写盘、修改配置或执行操作：${arg}`);
      }
    }
    return allow(`只读 lark-cli ${domain} ${action}${domain === 'im' && LARK_IM_READ_TWO_TOKEN.has(`${action} ${third}`) ? ` ${third}` : ''}`);
  }

  if ((domain === 'config' && action === 'init') || (domain === 'auth' && action === 'login')) {
    return reject(`lark-cli ${domain} ${action} 会修改配置或登录态`);
  }
  const hitWrite = subs.find((token) => LARK_WRITE_TOKEN_RE.test(token));
  if (hitWrite) {
    return reject(`lark-cli 写/发/申权子命令禁止自动放行：${hitWrite}`);
  }
  if (isPureHelpOrVersionCommand('lark-cli', args)) {
    return allow('只读帮助或版本查询：lark-cli');
  }
  return ask(`未列入只读白名单的 lark-cli 命令：${subs.slice(0, 3).join(' ') || '(空)'}`);
}

function validateBytedCli(args: string[]): Verdict {
  const subs = leadingSubcommands(args);
  const service = subs[0]?.toLowerCase() ?? '';
  const action = subs[1]?.toLowerCase() ?? '';
  const third = subs[2]?.toLowerCase() ?? '';

  const twoTokenKey = `${service} ${action} ${third}`;
  const isTwoTokenRead = BYTEDCLI_TWO_TOKEN_READ_ACTIONS.has(twoTokenKey);
  const isSingleRead = Boolean(BYTEDCLI_SINGLE_READ_ACTIONS[service]?.has(action));

  if (isTwoTokenRead || isSingleRead) {
    for (const arg of args) {
      if (arg.startsWith('-') && BYTEDCLI_BAD_FLAG_RE.test(arg)) {
        return reject(`bytedcli 参数可能写盘、修改配置或执行变更：${arg}`);
      }
    }
    return allow(`只读 bytedcli ${isTwoTokenRead ? twoTokenKey : `${service} ${action}`}`);
  }

  const hitWrite = subs.find((token) => BYTEDCLI_WRITE_TOKEN_RE.test(token));
  if (hitWrite) {
    return reject(`bytedcli 写/发布/申权子命令禁止自动放行：${hitWrite}`);
  }
  if (isPureHelpOrVersionCommand('bytedcli', args)) {
    return allow('只读帮助或版本查询：bytedcli');
  }
  return ask(`未列入只读白名单的 bytedcli 命令：${subs.slice(0, 3).join(' ') || '(空)'}`);
}

function validateBareCommand(command: string, args: string[]): Verdict {
  if (WRITE_COMMANDS.has(command)) return reject(`${command} 会修改文件、进程或系统状态`);
  if (command === 'git') {
    const verdict = validateGit(args);
    if (verdict.decision === 'ask_human' && isPureHelpOrVersionCommand(command, args)) {
      return allow(`只读帮助或版本查询：${command}`);
    }
    return verdict;
  }
  if (command === 'lark-cli') return validateLarkCli(args);
  if (command === 'bytedcli') return validateBytedCli(args);
  if (command === 'npm') return validateNpm(args);
  if (command === 'npx') return validateNpx(args);
  if (command === 'node') return validateNodeTest('node', args);
  if (command === 'tsc') return validateTsc(args);
  if (command === 'vitest') return validateVitest(args);
  if (command === 'perl') {
    if (args.some((arg) => /^-[A-Za-z]*i/.test(arg))) return reject('perl -i 会原地修改文件');
    return ask('perl 可执行任意代码，需要人工确认');
  }
  if (!READ_COMMANDS.has(command)) {
    if (isPureHelpOrVersionCommand(command, args)) {
      return allow(`只读帮助或版本查询：${command}`);
    }
    return ask(`未列入只读白名单的命令：${command}`);
  }
  if (command === 'find') return validateFind(args);
  if (command === 'rg') return validateRg(args);
  if (command === 'fd') return validateFd(args);
  if (command === 'sort') return validateSort(args);
  if (command === 'uniq') return validateUniq(args);
  if (command === 'sed') return validateSed(args);
  if (command === 'file') return validateFile(args);
  return allow(`只读命令 ${command}`);
}

function validateSegment(words: LexedWord[]): Verdict & { cd?: boolean } {
  const argv = words.map((word) => word.value);
  let index = 0;
  while (index < argv.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(argv[index]!)) {
    const assignment = argv[index]!;
    const eq = assignment.indexOf('=');
    const name = assignment.slice(0, eq);
    const value = assignment.slice(eq + 1);
    if (DANGEROUS_ENV_RE.test(name)) return reject(`禁止通过 ${name} 影响命令执行`);
    const valuePattern = SAFE_ENV_VALUES[name];
    if (!valuePattern || !valuePattern.test(value)) {
      return ask(`环境变量 ${name} 不在无害白名单内`);
    }
    index++;
  }
  const command = argv[index];
  if (!command) return ask('命令段只有环境变量，没有可执行命令');
  const args = argv.slice(index + 1);

  // Never guess which files an unquoted glob/brace expression expands to. Quoted patterns are
  // literal arguments and remain usable (for example `git diff -- '*.ts'`).
  for (let j = index + 1; j < words.length; j++) {
    const word = words[j]!;
    if (word.glob && !(command === '[' && word.value === ']')) {
      return ask(`未加引号的通配符或花括号展开需要人工确认：${word.value}`);
    }
  }

  if (command === 'cd') {
    if (args.length !== 1 || args[0]!.startsWith('-')) return ask('cd 只允许一个非选项目录参数');
    if (touchesSensitivePath(args[0]!)) return reject('cd 目标指向敏感路径');
    return { ...allow('只读目录切换'), cd: true };
  }

  if (command.includes('/')) {
    const base = command.slice(command.lastIndexOf('/') + 1).toLowerCase();
    if (WRITE_COMMANDS.has(base)) return reject(`${base} 会修改文件、进程或系统状态`);
    if (/^(?:\.\.\/)*node_modules\/\.bin\/(?:tsc|tsx)$/.test(command)
      || /^\.\/node_modules\/\.bin\/(?:tsc|tsx)$/.test(command)) {
      if (base === 'tsc') return validateTsc(args);
      return validateNodeTest('tsx', args);
    }
    return ask(`未列入白名单的路径可执行文件：${command}`);
  }
  return validateBareCommand(command, args);
}

function classifyShell(command: string): Verdict {
  if (/\$\(|`|<\(|>\(/.test(command)) {
    return reject('禁止命令替换、反引号或进程替换');
  }
  if (touchesSensitivePath(command)) return reject('命令访问敏感凭据或系统路径');
  const lexed = lexShell(command);
  if (!lexed.ok) return lexed.verdict;

  for (const segment of lexed.segments) {
    for (const word of segment) {
      const assignment = /^([A-Za-z_][A-Za-z0-9_]*)=/.exec(word.value);
      if (assignment && DANGEROUS_ENV_RE.test(assignment[1]!)) {
        return reject(`禁止通过 ${assignment[1]} 影响命令执行`);
      }
      if (word.outputRedirect && word.raw !== '2>&1' && word.raw !== '2>/dev/null') {
        return reject(`禁止输出重定向：${word.raw}`);
      }
      if (word.inputRedirect) return ask('输入重定向需要人工确认');
      if (word.expansion) return ask('shell 变量展开可能改变命令或参数，需要人工确认');
    }
  }
  const unquotedValues = lexed.segments.flat().map((word) => word.value).join(' ');
  if (touchesSensitivePath(unquotedValues)) return reject('命令访问敏感凭据或系统路径');

  let cdSegments = 0;
  let cdSegmentIndex = -1;
  let otherSegments = 0;
  for (let segmentIndex = 0; segmentIndex < lexed.segments.length; segmentIndex++) {
    const segment = lexed.segments[segmentIndex]!;
    const executableWords = segment.filter((word) => !word.outputRedirect);
    const result = validateSegment(executableWords);
    if (result.decision !== 'allow_readonly') return result;
    if (result.cd) {
      cdSegments++;
      cdSegmentIndex = segmentIndex;
    } else otherSegments++;
  }
  if (cdSegments > 1) return ask('一条命令只允许一个 cd 前缀');
  if (cdSegments === 1 && (cdSegmentIndex !== 0 || otherSegments === 0)) {
    return ask('cd 只能作为其他只读命令前的目录切换');
  }
  return allow('命令的每一段都通过只读白名单');
}

function collectReadPaths(toolCall: Record<string, unknown>): string[] {
  const raw = (toolCall.rawInput ?? {}) as Record<string, unknown>;
  const paths: string[] = [];
  const keys = [
    'path', 'file_path', 'filePath', 'Path', 'TargetFile', 'target_file', 'file', 'File',
    'cwd', 'dir', 'directory', 'root',
  ];
  for (const key of keys) {
    const value = raw[key];
    if (typeof value === 'string' && value.trim()) paths.push(value);
  }
  for (const key of ['paths', 'files']) {
    const value = raw[key];
    if (Array.isArray(value)) {
      for (const item of value) {
        if (typeof item === 'string' && item.trim()) paths.push(item);
        else if (item && typeof item === 'object') {
          const path = (item as Record<string, unknown>).path;
          if (typeof path === 'string' && path.trim()) paths.push(path);
        }
      }
    }
  }
  return paths;
}

/**
 * Strict fail-closed gate for blind reviewers and drift checkers. Explicit writes and dangerous
 * shell escapes are rejected; known local reads and narrowly parsed read-only commands may be
 * approved once; everything else waits for a person.
 */
export function classifyReadOnlyCheckerApproval(
  approval: ApprovalLike,
  opts: RiskOpts = {},
): ReadOnlyCheckerApprovalResult {
  const tc = approval.toolCall ?? {};
  const toolName = String(tc.name ?? tc.toolName ?? tc.title ?? '').trim().toLowerCase();
  const compactToolName = toolName.replace(/[_-]/g, '');
  const kind = String(tc.kind ?? '').trim().toLowerCase();

  if (kind === 'edit' || kind === 'filechange' || kind === 'write' || kind === 'delete'
    || LOCAL_FILE_EDIT_TOOLS.has(toolName)
    || /(?:write|edit|patch|createfile|deletefile|multiedit|notebookedit)/.test(compactToolName)) {
    return reject(`编辑或写入工具：${toolName || kind || 'unknown'}`);
  }

  const risk = classifyApprovalRisk(approval, opts);
  if (risk.risk !== 'safe') return reject(`触及红线：${risk.reason ?? '高风险操作'}`);

  const command = approvalCommandOf(tc);
  const isShell = SHELL_TOOLS.has(toolName) || kind === 'command' || kind === 'execute' || command !== null;
  if (isShell) {
    if (command === null || !command.trim()) return ask('shell 审批缺少完整命令，无法确认只读');
    return classifyShell(command);
  }

  const readPaths = collectReadPaths(tc);
  if (readPaths.some((path) => touchesSensitivePath(path))) {
    return reject('读取请求涉及敏感凭据或系统路径');
  }

  if (['read', 'search'].includes(kind) || LOCAL_READ_TOOLS.has(toolName)) {
    return allow(`只读文件或搜索工具：${toolName || kind}`);
  }
  return ask(`未知或非本地工具，不能自动放行：${toolName || kind || approval.title}`);
}
