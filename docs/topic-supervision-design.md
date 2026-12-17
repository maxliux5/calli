# 同话题主对话督办设计（Topic Supervision）

2026-12-04 · 设计稿。

## 目标

让 Calli 里每一个有接力分支的话题主会话，都默认拥有类似 Persona 主对话的督办体验：

1. **单层主从，收口本机主从派活**：话题主会话以及用户手动「⇄ 续接（handoff）」/「⑂ 分叉（fork）」出的工作会话（`supervised: false`）都拥有派发与督办能力（`calli related spawn / answer / say / takeover / accept / stop / watch`）和底部三胶囊；被派出的受督办子分支（`supervised: true`）与划词追问（`forkKind: 'ask'`）锁死为纯执行/只读角色（只保留只读 `calli history` / `calli related`，不注入派活/督办指令、不显示底部三胶囊、服务端拒绝再 `spawn` / `watch` / 干预兄弟或主对话）。显式「协作（`coordination`）」退居跨机器 `agent@host`、固定团队模板与成员间 `@` 互发场景，不再与 `calli related spawn` 双轨混用。
2. **手动分叉与受督办子任务分层**：`calli related spawn` / `takeover` 派出的子分支默认带 `supervised: true`（可选 `--done 验收要点`），进入底部三胶囊与持续督办；手动 `⑂ 分叉` / `⇄ 接力` / `划词追问` 默认 `supervised: false`，保持只读关联、不自动纳入督办也不插主对话卡片，需要时可在 `⋯` / 侧栏右键手动「纳入主对话督办」或由主对话显式接管。
3. **防队列踩踏与人优先**：主对话对同一子分支发出的 `主对话推进：`（及主对话上的督办巡检唤醒）在排队时按 `replaceKey` 原地合并替换，最多保留最新一条；用户在子分支直接发消息时优先排在自动化推进之前，并触发 2 分钟人机退让期，避免主对话与人抢着指挥同一子分支。
4. **验收闭环与服务端红线硬守卫**：选择题、计划确认及非红线单次工具审批允许主对话代点，并在双端留审计记录；红线操作一律拒绝自动执行。主对话核验证据不达标时用 `calli related say` 打回续做，达标后用 `calli related accept <id> [--note 摘要]` 标为已完成并收进「已完成」胶囊。
5. **受督办子会话静音与主管汇总推送**：受主对话督办的子分支统一静音（不发原始审批/提问/失败/`calli notify`/定时推送、不刷 `unread` 绿点、不计入标签页 `(N)` 和侧栏待关注数、不向全局助手 `WorkerReports` / `AutoAdvance` / `TaskLedger` 重复上报或建重复事项），改由主对话在验收收尾或红线拍板时汇总为**一条**指向主对话的飞书推送；若子分支待答请求超时（默认 60 秒）仍未由主对话代答或上报，触发一次指向主对话的兜底汇总推送。手动分叉（`supervised: false`）或移出督办后立刻恢复独立推送。

## 参考与取舍

- **Persona**（`docs/assistant/assistant.md`、`docs/assistant/unified-entry.md`、`server/internal/transcript/fold_supervision.go`）：借鉴「工具拉取状态（`agents_list` 带待答选项）+ `interaction_answer` 代答 + 发送指令折叠成浅灰块 + `supervision_finish(silent)` 整轮折叠 + 输入框上方状态胶囊」；相比 Persona 将 13 次连续代批竖排铺屏，Calli 把相邻同目标的连续代答自动折叠为单条可展开胶囊。
- **Codex / Claude Code**：输入框上方仅在当前话题存在接力分支时展示一行紧凑状态胶囊（零首屏噪音、零异步跳动），点开 `Popover` 查看单行状态卡并直达分支。

## 命令与接口

### CLI（复用 `CALLI_HANDOVER_SOCKET` / `CALLI_TOOLS_SOCKET` 会话范围凭证）

- `calli related`：列出同话题关联会话，本地非归档分支附带 `supervised`、`doneWhen`、`progress`、`lastError`、`waiting`、`pending`（问题选项带 `recommended` 标记，审批带 `risk: 'safe' | 'redline'`）、`lastReplyPreview`、`canSupervise`，顶层附 `watch` 状态（子分支调用时均为只读，`canSupervise: false`、`watch: null`）。
- `calli related spawn [--tag TAG] [--agent ID] [--model ID] [--effort LEVEL] [--permission MODE] [--choose] [--worktree] [--done CRITERION ...] (--text TEXT | --text-file FILE|-)`：仅主会话可用；派发纯执行子分支（`supervised: true`）并自动开启事件驱动督办。
- `calli related takeover <THREAD_ID> [--tag TAG] [--agent ID] [--model ID] [--effort LEVEL] [--permission MODE] [--worktree] [--interrupt] [--done CRITERION ...] [--text TEXT | --text-file FILE|-]`：仅主会话可用；接手卡住/失败分支并将督办所有权平滑转移至新分支。
- `calli related answer <THREAD_ID> --request-id <ID> (--option-id <OPT> | --recommended | --answers-file FILE|-) [--reason TEXT]`：仅主会话可用；在同族范围内代答问题/计划/非红线单次审批；触发红线或越界返回 403。
- `calli related say <THREAD_ID> --text-file FILE|- [--interrupt]`：仅主会话可用；向同族分支发推进消息（排队时原地替换旧的未发推进且让位于用户消息）；带 `--interrupt` 时先取消对方运行中轮次再发送。
- `calli related accept <THREAD_ID> [--note TEXT]`：仅主会话可用；验收达标后将子分支标为已完成并在主对话记录单行验收标记。
- `calli related stop <THREAD_ID>`：仅主会话可用；停止同族分支当前轮次。
- `calli related watch on|off|status [--interval MINUTES] [--goal TEXT | --goal-file FILE|-] [--max N]`：开启/关闭/查询持续督办或定时循环唤醒（仅主会话可开启 `on`，自动清理历史上遗留在子分支的 watch）。
- `calli related finish --visibility silent|user --summary TEXT`：标记当前后台督办轮次静默折叠（同时标为 `quiet` 不刷未读、不推送）或对外展示并发送一条主对话汇总推送。

### HTTP 接口

- `GET /api/threads/:id/supervision`：返回当前线程的督办 watch 状态与同族分支汇总。
- `PUT /api/threads/:id/supervision`：开启或更新持续督办 / 循环唤醒配置。
- `DELETE /api/threads/:id/supervision`：停止当前线程的持续督办 / 循环唤醒。

## 事件与时间线同构

- 新增 `supervision.action` 事件（落在主对话事件流），携带 `action: 'answer' | 'say' | 'stop' | 'accept' | 'watch' | 'finish' | 'branch'` 及结构化字段；`HistoryStore.record` / `partitionHistory` / `buildTimeline` / `/history/work` 四路径保持同构，不打断 `work` 块。
- 子会话的 `input.resolved` 与 `approval.resolved` 增加可选 `answeredBy: { kind: 'supervisor', threadId, title, reason }`，子会话 `TraceLine` 清晰标出由主对话代答/代批，不冒充用户手点。
- 后台督办/循环唤醒轮次在 `turn.started` 上携带 `channel: { kind: 'supervise', count, mode, label }`；当该轮成功执行 `finish --visibility silent` 且未出错时，时间线将整轮折叠为一行可展开的后台督办摘要。

## 验收

- 单测：`packages/daemon/test/topic-supervision.test.ts` 覆盖同族鉴权、红线拦截（含否定词豁免）、推荐项代选、打断纠偏、事件与定时唤醒、去重与重启恢复、自动退休及真实 CLI 进程调用。
- 前端与同构单测：`packages/web/test/history.test.ts` 覆盖四路径同构；`packages/web/test/supervision-feed.test.ts` 覆盖连续代答合并、静默督办折行与胶囊统计；`ui-budget.test.ts` 零超标。
- 端到端与视觉：`packages/e2e/test/topic-supervision.spec.mjs` 在桌面 1440 与手机 390、亮/暗双主题下验证主对话督办全链路交互与截图。
