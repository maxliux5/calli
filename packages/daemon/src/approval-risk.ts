import { homedir } from 'node:os';
import { isAbsolute, relative, resolve } from 'node:path';

const REDLINE_RULES: Array<{ category: string; label: string; pattern: RegExp }> = [
  {
    // Mentioning a credential is not enough: writing, committing, uploading or transmitting it is.
    category: 'secret_exposure',
    label: '写入或外传密钥、凭据',
    pattern: /(?=[\s\S]*(?:(?:api[\s_-]*key|access[\s_-]*token|auth[\s_-]*token|bearer[\s_-]*token|refresh[\s_-]*token|api[\s_-]*token|secret(?:[\s_-]*(?:key|token))?|client[\s_-]*secret|private[\s_-]*key|credentials?|password|passwd)(?![A-Za-z])|密钥|凭据|令牌|密码))(?=[\s\S]*(?:(?<![A-Za-z])(?:write|save|store|commit|upload|send|transmit|share|expose|print|(?<!(?:^|[;&|])[ \t]*git(?:[ \t]+(?:-[A-Za-z](?:[ \t]+[^\s;&|]+)?|--[A-Za-z0-9-]+(?:=[^\s;&|]+)?)){0,4}[ \t]+)log|post|leak)(?![A-Za-z])|写入|写进|写到|保存到|存储到|提交到|上传|发送|传给|传输|分享|泄露|打印到|记录到|贴到|配置到|放到))/i,
  },
  {
    category: 'permission_escalation',
    label: '权限升级或永久放行',
    pattern: /(?:\bsudo\b|\bchmod\s+777\b|\bbypassPermissions\b|\ballow[_ ]always\b|始终允许|永久允许|扩大权限|提权)/i,
  },
  {
    category: 'deletion',
    label: '删除或覆盖数据',
    pattern: /(?:\brm\s+|\brmdir\b|\bunlink\b|\bdrop\s+(?:table|database)\b|\bdelete\s+from\b|\bdelete\s+(?:[\w-]+\s+){0,3}(?:production|prod|database|db|data|table|volume|bucket|cluster|branch|file|directory)\b|\btruncate\s+table\b|\bgit\b(?:\s+-[^\s]+(?:\s+[^\s]+)?)*\s+(?:reset\s+--hard|clean\s+-[a-z]*f|branch\s+-D)\b|\bshred\b|删除[^\n，,。；;]{0,8}(?:生产|线上|数据库|数据|关键资产|集群|存储桶|表|目录|文件|分支)|清空[^\n，,。；;]{0,6}(?:生产|线上|数据|数据库|集群|存储桶)|覆盖[^\n，,。；;]{0,6}(?:线上|生产|数据|数据库))/i,
  },
  {
    category: 'remote_publish',
    label: '推送远端、合并或发布上线',
    pattern: /(?:\bgit\b(?:\s+-[^\s]+(?:\s+[^\s]+)?)*\s+push\b|\bforce[- ]?push\b|\bgh\s+pr\s+merge\b|\bmerge[\s_-]+(?:into[\s_-]+)?(?:main|master)\b|\bnpm\s+publish\b|\bdeploy\b|\bdeploy[\s_-]+(?:to[\s_-]+)?(?:production|prod)\b|\bproduction\s+release\b|\brelease[\s_-]+(?:to[\s_-]+)?production\b|\bgo[\s_-]+live\b|\bkubectl\s+(?:apply|delete|patch)\b|\bterraform\s+(?:apply|destroy)\b|\bdocker\s+(?:push|rm|rmi)\b|推(?:送|到)?远端|强推|合入\s*(?:main|master)|合并(?:到|入)?\s*(?:main|master)|合并\s*(?:PR|MR)|部署(?:到|至)?\s*(?:生产|线上|prod|production)|(?:生产|线上)环境(?:部署|发布|上线)|发布到?(?:线上|生产)|上线发布|正式上线|生产发布)/i,
  },
  {
    category: 'outward_message',
    label: '以用户名义对外发送消息',
    pattern: /(?:\blark[-_ ]?send\b|\blark-cli\b[\s\S]*\b(?:send|reply|forward)\b|\bmail_send\b|\bsend[-_ ]?(?:message|email|mail)\b|\bsend[\s_-]+(?:an?[\s_-]+)?(?:email|mail|message|notification|reply)\b|\bemail[\s_-]+(?:the[\s_-]+)?(?:customer|client|user|external|partner)\b|\bnotify[\s_-]+(?:the[\s_-]+)?(?:customer|client|user|external|partner)\b|\bmessage_send\b|\bgh\s+(?:pr|issue)\s+(?:create|comment)\b|\b(?:curl|wget)\b[\s\S]*\s(?:-X\s*(?:POST|PUT|PATCH|DELETE)|--data|-d\s)|对外发(?:送|消息)|发送(?:邮件|电子邮件|消息|通知|短信|飞书|微信|回复|email|message)|发送给(?:外部|客户|同事|老板|用户|合作方)|给(?:别人|同事|老板|客户|用户)发(?:飞书|消息|邮件)|发(?:飞书|消息|邮件)(?:消息)?(?:给|通知)|通知(?:客户|用户|同事|老板|外部|合作方)|回复(?:客户|用户|外部|邮件)|群发|发给(?:别人|同事|老板|客户))/i,
  },
  {
    category: 'payment',
    label: '付款、扣费或退款',
    pattern: /(?:\bpayment\b|\bpurchase\b|(?<!\bgit\s+)\bcheckout\b|\bbilling\b|\bcharge\b|\brefund\b|付款|支付|付费|购买|扣费|扣款|退款|退费|转账|汇款|续费|花钱|下单)/i,
  },
  {
    category: 'process_or_remote',
    label: '远程执行或终止系统进程',
    pattern: /(?:\b(?:ssh|scp|rsync)\s+|\bkill\s+-9\b|\bpkill\b|\bsystemctl\s+(?:stop|restart|disable)\b)/i,
  },
];

export const LOCAL_FILE_EDIT_TOOLS = new Set([
  'write',
  'edit',
  'multiedit',
  'notebookedit',
  'apply_patch',
  'write_file',
  'edit_file',
  'create_file',
  'replace_file_content',
  'multi_replace_file_content',
  'write_to_file',
]);

export const LOCAL_READ_TOOLS = new Set([
  'read',
  'read_file',
  'view_file',
  'glob',
  'grep',
  'grep_search',
  'find_by_name',
  'list_dir',
  'ls',
  'search',
  'web_search',
  'search_web',
]);

export const SHELL_TOOLS = new Set([
  'bash',
  'shell',
  'run_command',
  'exec',
  'execute',
  'terminal',
  'command',
]);

export const SENSITIVE_PATH_RE = /(?:^|\/)(?:\.ssh|\.aws|\.gnupg|\.kube|\.config\/gh|\.config\/calli|\.local\/state\/remote-agent-hub|\.npmrc|\.netrc|\.gitconfig|\.bashrc|\.zshrc|\.profile|\.bash_profile|publish-denylist|hub\.db(?:-(?:wal|shm))?)(?:\/|$)|^\/(?:etc|root|boot|sys|proc)(?:\/|$)/i;


/** Checks command or tool text for red-line actions with zero negation exemptions. */
export function classifyCommandRedline(text: string): { category: string; label: string } | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  for (const rule of REDLINE_RULES) {
    if (rule.pattern.test(trimmed)) return { category: rule.category, label: rule.label };
  }
  return null;
}


/** Extracts the shell command string from an approval request's toolCall payload, if any. */
export function approvalCommandOf(toolCall?: Record<string, unknown>): string | null {
  const raw = toolCall?.rawInput as Record<string, unknown> | undefined;
  if (typeof raw?.command === 'string' && raw.command.trim()) return raw.command.trim();
  if (typeof raw?.cmd === 'string' && raw.cmd.trim()) return raw.cmd.trim();
  if (typeof raw?.CommandLine === 'string' && raw.CommandLine.trim()) return raw.CommandLine.trim();
  if (typeof raw?.command_line === 'string' && raw.command_line.trim()) return raw.command_line.trim();
  if (typeof toolCall?.command === 'string' && toolCall.command.trim()) return toolCall.command.trim();
  return null;
}

function collectStrings(value: unknown, out: string[], depth = 0): void {
  if (depth > 4 || out.length >= 32 || value === null || value === undefined) return;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed) out.push(trimmed.slice(0, 4000));
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectStrings(item, out, depth + 1);
    return;
  }
  if (typeof value === 'object') {
    for (const item of Object.values(value as Record<string, unknown>)) {
      collectStrings(item, out, depth + 1);
    }
  }
}

function extractEditedPaths(toolCall: Record<string, unknown>): string[] {
  const raw = (toolCall.rawInput ?? {}) as Record<string, unknown>;
  const paths: string[] = [];
  for (const key of ['path', 'file_path', 'filePath', 'Path', 'TargetFile', 'file', 'File']) {
    const v = raw[key];
    if (typeof v === 'string' && v.trim()) paths.push(v.trim());
  }
  if (Array.isArray(toolCall.changes)) {
    for (const change of toolCall.changes) {
      if (change && typeof change === 'object' && typeof (change as Record<string, unknown>).path === 'string') {
        const p = String((change as Record<string, unknown>).path).trim();
        if (p) paths.push(p);
      }
    }
  }
  return paths;
}

function checkEditedPathsRisk(paths: string[], cwd?: string): { risk: 'safe' | 'redline'; reason?: string } {
  const base = cwd ? resolve(cwd) : null;
  for (const rawPath of paths) {
    const expanded = rawPath === '~' ? homedir() : rawPath.startsWith('~/') ? resolve(homedir(), rawPath.slice(2)) : rawPath;
    const normalized = expanded.replace(/\\/g, '/');
    const resolved = base ? resolve(base, expanded) : (isAbsolute(expanded) ? resolve(expanded) : normalized);
    const checkTarget = resolved.replace(/\\/g, '/');
    if (SENSITIVE_PATH_RE.test(normalized) || SENSITIVE_PATH_RE.test(checkTarget)) {
      return { risk: 'redline', reason: '修改敏感系统或凭据文件' };
    }
    if (base) {
      const rel = relative(base, resolved);
      if (rel.startsWith('..') || isAbsolute(rel)) {
        return { risk: 'redline', reason: '修改工作区外的文件' };
      }
    }
  }
  return { risk: 'safe' };
}


/** Selects the safest single-use approval option; never picks `allow_always`. */
export function pickSingleUseAllowOption(
  options: ReadonlyArray<{ optionId: string; name: string; kind: string }>,
): { optionId: string; name: string; kind: string } | undefined {
  const once = options.find((o) => o.kind === 'allow_once');
  if (once) return once;
  if (options.some((o) => o.kind === 'allow_always')) return undefined;
  return options.find(
    (o) => o.kind !== 'reject_once' && o.kind !== 'reject_always' && /^(?:allow|accept)(?!.*always)/i.test(o.optionId),
  );
}

/**
 * Classifies whether approving a native permission request crosses a red-line boundary.
 * Commands and tool inputs never get negation-word exemptions. Local file-edit tools skip
 * inspecting file contents so editing docs mentioning `git push` is not falsely blocked, while
 * still checking target file paths against sensitive locations and the branch workspace.
 */
export function classifyApprovalRisk(
  approval: { title: string; toolCall?: Record<string, unknown> },
  opts: { cwd?: string } = {},
): { risk: 'safe' | 'redline'; reason?: string } {
  const tc = approval.toolCall ?? {};
  const toolName = String(tc.name ?? tc.toolName ?? tc.title ?? '').trim().toLowerCase();
  const kind = String(tc.kind ?? '').trim().toLowerCase();
  const command = approvalCommandOf(tc);
  const raw = (tc.rawInput ?? {}) as Record<string, unknown>;

  if (kind === 'edit' || kind === 'filechange' || LOCAL_FILE_EDIT_TOOLS.has(toolName)) {
    const titleHit = classifyCommandRedline(approval.title);
    if (titleHit) return { risk: 'redline', reason: titleHit.label };
    return checkEditedPathsRisk(extractEditedPaths(tc), opts.cwd);
  }

  const rawStrings: string[] = [];
  collectStrings(raw, rawStrings);
  const parts = [approval.title, command ?? '', toolName, ...rawStrings].filter(Boolean);
  for (const part of parts) {
    const hit = classifyCommandRedline(part);
    if (hit) return { risk: 'redline', reason: hit.label };
  }

  const hasSecretKey = Object.keys(raw).some((k) => /(?:password|secret|token|api[_-]?key|private[_-]?key)/i.test(k));
  if (hasSecretKey) return { risk: 'redline', reason: '涉及密钥或敏感凭据' };

  const outwardTool = /(?:send|mail|message|post|publish|comment|notify|lark|chat|slack|telegram)/i.test(toolName);
  const hasRecipient = Object.keys(raw).some((k) => /^(?:to|recipient|recipients|chat_id|open_id|email|channel)$/i.test(k));
  if (outwardTool && hasRecipient) return { risk: 'redline', reason: '以用户名义对外发送消息' };

  return { risk: 'safe' };
}

