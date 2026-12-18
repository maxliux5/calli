# 自动续跑与额度恢复

> **2026-11-28 更新（统一到分叉机制）**：旧版「交接链 / 摘要轮 / 5 秒倒计时 / 交回老对话 / 合并多段阅读」已完整下线，历史非脱离交接链在数据库启动时幂等迁移至 `fork_group` + `forked_from`（`fork_kind = 'handoff'`）。当前仅保留：
> 1. **套餐耗尽（`plan_exhausted`）后台自动轻量分叉（`executeAutoFork`）**：健康轮次即使接近阈值也绝不打断；真正遇到 `plan_exhausted` 时，按备选顺序挑首个健康目标，0-token 携带 `<calli-fork-anchor>` 进度锚点、失败提问、附件、待办、上下文引用与排队消息在后台继续。
> 2. **协作席位原子迁移**：协作主控或成员耗尽时，`executeAutoFork` 自动通过 `claimCollaboration` + `coordination.replaceHandoverMember` 迁移席位（含回滚检查点、成员结果回传主控、主控重挂子分叉组），并用 `calli autohandover <threadId> giveback` 支持归还。
> 3. **原地额度恢复（`QuotaResume`）**：无备选或未开启自动续跑时，原地守候额度重置并重发失败轮次。
> 4. **0-token 只读交接简报（`GET /api/threads/:id/handover`）与 `calli history`**：保留「复制交接信息」与按需回读父分支历史，不再支持 `POST /handover-thread`、`POST /takeover`、`DELETE /handover-link`、`GET /history/handover` 或 `calli autohandover detach`。

以下为历史背景与仍保留的额度读数 / 恢复机制说明：

## 行为

- 开关优先级：会话 > 协作 > 全局。全局默认关，但从没保存过这项设置的 hub 在 daemon 启动时写入「开」（`seedDefault`），之后在设置页关掉就一直关；协作成员默认开，协作可整体关闭，成员会话可覆盖；主控会话独立取自己的会话或全局值。
- 全局阈值默认已用 90%，可设 1～99%。轮次结束强制刷新实例额度；`checkedAt` 超过 30 秒、查询失败或空数据，不触发主动交接。一次运行、待批准或待回答期间不会交接。
- 接近阈值时原 agent 在原会话里接收 `handoverPrompt`，其回复作为摘要；摘要轮失败则用日志摘要。套餐已耗尽的 `plan_exhausted` 直接使用日志摘要，并重试失败的用户消息。图片、视频及等待中的消息保留并转交。
- 摘要准备完毕，显示 5 秒倒计时，可取消。取消本次额度事件后不立即反复提示，观察到额度恢复才重新允许；不同会话独立去重。
- 配置里的顺序可以是实例，也可以是实例加模型；没有配置才使用同类型其他实例优先。没配置顺序时候选还必须读得出套餐额度窗口，也就是订阅账号交给订阅账号；同一适配器下接第三方端点的桥接实例（读不出套餐）不会被默认选中，只有顺序里明确写出才会用。走网关的实例（如 Claude magpie，网关自己报额度窗口）也不算同一种账号：默认顺序里订阅只交给订阅、网关只交给网关，由适配器的 `routesThroughGateway()` 判断；要跨过去同样得在顺序里写明。已知耗尽/接近阈值、未连接及无法保持来源权限级别的目标会跳过，没有可用目标时保留队列并显示停止提示。目标在倒计时结束后再次验证。
- `QuotaWindow.modelIds` 由适配器提供。agy 映射 Gemini、Claude、Claude and GPT 模型组及精确模型名；TRAE 用 `config_name` 或模型标识关联。未映射窗口可以决定跨实例交接，不能据此选择同实例的另一个模型。目标模型需要有明确、健康的独立额度窗口。
- `capabilities.modelSwitch` 表示模型切换保持原生会话；包括 agy 用原 conversation ID 重启 CLI。此时保持原线程、不写摘要，时间线记录模型切换。没有此能力则新建接手线程。已耗尽时切换模型后先重试失败轮次。
- 协作成员迁移在接手首轮领取任务时进行，成员名字、角色和目录不变，排队消息、未完成投递及结果改到接手会话；原凭据撤销，旧会话不再投递结果。主控收到通知。主控自己交接时也迁移协作根。

## 存储与接口

本机 SQLite 的 `hub_settings` 存全局开关、阈值、有序目标、会话覆盖、已知耗尽记录和额度事件去重；协作开关随已有协作记录保存。不修改 agent 目录、配置或原生会话文件。倒计时不跨 daemon 重启恢复，避免重启后突然发起新工作；已保存的耗尽和去重记录仍然生效。

- `GET/PUT /api/handover-settings`：读取和保存 `{ enabled, threshold, orders }`。
- `GET /api/threads/:id/auto-handover`：生效值、来源、进展和首个可用目标。
- `PATCH /api/threads/:id/auto-handover`：`enabled: true | false | null`，`null` 恢复继承。
- `DELETE /api/threads/:id/auto-handover`：取消当前交接。
- `PATCH /api/threads/:id/collaboration-handover`：协作成员整体开关。
- 原 `handover-thread` 接口增加可选 `model`。原手动摘要接口仍拒绝相同实例；自动流程内部允许不支持模型保留时在同实例创建新会话。

新接口延用本机鉴权和多机器代理边界。会话列表随 SSE 提供简短状态，设置页逐个展开实例时才加载模型选项。

### 命令行与手机入口（2026-11-14）

- `calli autohandover THREAD`：读状态；`cancel` 取消进行中的交接；`off`/`on`/`inherit` 改单线程覆盖（`inherit` 恢复继承）；`members off|on` 改协作成员整体开关（给协作根线程）；`detach` 撤销 continue 接力链（原会话恢复为独立对话）；`giveback` 把交接搬走的协作（根或成员身份，自动与手动 takeover 皆可）还给源线程，源线程重新担任根或成员、接手线程原地退休，并把源线程的自动交接关掉防止立刻再被交走。走 `CALLI_URL`/`CALLI_TOKEN`，与 `team` 命令同一凭据；测试 `packages/daemon/test/autohandover-cli.test.ts` 用假 agent 引导真实 HTTP hub 跑通全部子命令与 giveback 往返（`coordination.handbackMember` 为 `replaceHandoverMember` 的逆操作，`threads.handbackAutomaticHandover` 为入口，`POST /api/threads/:id/handback`）。
- 手机此前只有倒计时里的一次性取消，交接与交接链只在电脑端行菜单里；现在斜杠菜单对当前线程也提供「交接」和「交接记录」（有链才出现），与电脑端同一组对话框，`App.tsx` 的 `hubActions`/`runHubAction` 与 `ThreadActions` 暴露的 `handover`/`chain`/`inChain` 接线。

### 消息菜单里的「自动交接」（2026-11-16）

账号没额度时，之前只有出错卡片上的一键接手，或线程菜单里要手动复制的交接。现在每条消息的「更多」菜单最后一项是「自动交接」：选接手的智能体，再选摘要由谁写，点「开始交接」，由 hub 完成整个交接。

- 摘要「原智能体写」：先在原会话跑一轮交接摘要（与自动交接的摘要轮相同），写不出时退回压缩智能体或日志整理。线程停在出错状态时默认选「其他智能体写」，原账号多半已没额度。
- 摘要「其他智能体写」：由所选智能体读 hub 记录压缩成摘要（`autoCompact.summarizeForHandover` 接受指定智能体），不花原账号额度。默认是设置里的第一个压缩智能体，没设置就是接手的智能体本身。
- 接口：`POST /api/threads/:id/takeover` 增加可选 `summary: 'source' | { agent, model? }`；给了它就一定带摘要交接，不走复制会话。不给时行为不变。
- 参考：Claude Code 的 `/compact` 是原 agent 自己压缩、LibreChat/Open WebUI 是同一对话里直接换模型；这里两者都给，因为原账号没额度时它自己写不了。
- 验证：`auto-handover.test.ts` 新增一项覆盖参数校验与两种写法；`packages/e2e/takeover-shots.mjs` 用真实 daemon、假 agent 和无头 Chromium 拍菜单、弹窗（桌面/手机 × 亮/暗）并真实走完一次交接。未在实体手机上看过。

### 交回老对话（2026-11-18）

链上有更早的一段能接回时，自动交接的倒计时卡片、额度报错卡片、消息菜单「自动交接」和手动交接弹窗都会问「交接到老对话 / 交接到新对话」；自动交接无人在场，有可接回的老对话时默认选老对话，倒计时结束按当前选择执行。老对话接回的条件、存储形态（`threads.handback`）和阅读方式见 `docs/handover-mode.md`。

- 调度：`AutoHandover.settled` 在选出目标后调用 `returnTargets`，有结果时视图带 `returnTo` 与 `choice: 'return'`；摘要照常准备（老对话和新对话都带摘要，不走 resume 复制）。倒计时结束再次校验后，选了老对话且仍可接回就 `executeReturnHandover`，否则回退到新对话。选择在摘要和倒计时阶段都可改（`PATCH /api/threads/:id/auto-handover { choice }`），开始移动后不能改。
- 手动：`POST /api/threads/:id/takeover { returnTo }`，摘要写法沿用 `summary` 参数。
- 测试：`packages/daemon/test/handover-return.test.ts`；假 agent `fake-agy.mjs` 的额度文件沿用，无需新增行为。
- 参考：Claude Code `/compact`+fork（我们的新对话只带摘要）、LibreChat fork（各段独立）、OpenCode 父子会话（可回到父会话继续）。取舍：同一线程只记一次接回；老对话不可接回时静默退到新对话，不阻塞自动交接。

## 额度读数的三个来源

参考 magpie（yetone/magpie）的三层方案，同名常量与解析对齐：

1. **随回答上报（首选）**：Claude Code 应答时经 ACP `usage_update` 的 `_meta._claude/rateLimit`（即它的 rate_limit_event，来自 Anthropic `anthropic-ratelimit-unified-*` 响应头）带出 `unifiedWindows`。适配器经 `onQuotaObserved` 上报，daemon 写入额度缓存（`observeQuota`）：零探测成本、每轮新鲜，探测被 429 挡住也可用。
2. **后台轮询**：活跃实例每 3 分钟探测一次（`refreshQuotas`，走各适配器自己的 `fetchQuota`）。
3. **快照兜底**：探测失败时接受 15 分钟内的最近读数（`decisionQuota`），避免“快没额度也不动作”；压缩与交接的轮间判定都走它。

## 自动压缩（额度阈值）

- 全局默认关，`GET/PUT /api/autocompact-settings` 读写 `{ enabled, threshold, agents, minChars, chunkChars, maxChars }`，`agents` 是按顺序尝试的压缩 agent（`{ agent, model? }` 列表，最多 8 个，前一个不可用或失败就换下一个；旧的单个 `agent`/`model` 读取和保存时都折成一项的列表）；阈值须低于交接阈值（默认 85% < 90%）。
- 轮次结束、额度达到阈值且转录不短于 `minChars`（默认 24 万字符）时：配置了压缩 agent（如 magpie 桥接的第三方模型）则由它把转录压成富摘要，同账号新会话带摘要继续；未配置则原地 `/compact`。一个会话只压一次；压缩不消耗官方账号额度。
- 同一组压缩 agent 也用于交接：原 agent 写不了摘要（套餐耗尽，或摘要轮失败）时，由它们读 hub 记录写一份摘要，放在接手提示里「接手」与日志整理的事实之间；全都不可用或失败才退回只用日志整理的简报。原 agent 还能回答时仍由它自己写。上下文超过 5 万 token 的会话不走 resume 复制，自动改用摘要交接。
- 压缩和交接摘要的提示词在 `packages/daemon/src/compress-prompts.ts`，只含措辞，改它不用碰流程。
- 压缩后交接复制的就是小会话：resume 首轮只重读摘要体积，而不是压缩前的整段历史。

## 额度恢复自动续跑

额度耗尽后没被交接走的会话（自动交接关闭、没有可用目标、或取消了倒计时）停在原实例上。可在出错卡片上点「等额度恢复后自动继续」，daemon 记一条守候；设置页「额度恢复后自动继续」开关（默认关）则让之后所有这样停下的会话自动进入守候。已交接的会话不接回：工作已经移到接手方，接回会双跑。

- 守候记录 `{ agent, failedTurn, origin, resetsAt, nextCheckAt, probes, createdAt }` 存 `hub_settings`（`handover.resumes`），daemon 重启后仍在；恢复动作必须以一次新鲜的额度读数为准，不盲信重置时间。
- 唤醒：按额度窗口的 `resetsAt`（加 2 分钟余量）唤醒；未知则退避轮询（5/15/30/60/120 分钟）。探测有成本（Claude 要起一次 CLI），不空转。探测 10 次或等待超过 24 小时仍未恢复则放弃，卡片上的入口重新出现。
- 恢复：清掉停止提示 → 时间线记 `handover.resume` 分隔行 → 原样重发失败那一轮（同模型切换重试的路径）→ 释放排队消息。手动交接、删除线程、归档或线程自己跑起来时丢弃守候。
- 界面：出错卡片在「交给 X 接手 / 选择其他智能体」下面加一行安静的文字链接，不挤按钮行；已守候时变成「额度恢复后自动继续 · 预计 {时间}」加「取消等待」。手机上独立一行。一键接手目标按最新额度即时计算；暂时没有可用目标时出错卡片每 30 秒重查，额度回落或目标恢复后按钮自己出现，不必重开线程。
- 接口：`PUT /api/handover-settings` 增加 `resume: boolean`；`PATCH /api/threads/:id/auto-handover` 接受 `resume: boolean`（true = 本会话守候，false = 取消）。`GET` 与会话视图返回 `autoHandover.resume`。
- 测试杠杆：`CALLI_RESUME_TICK_MS`、`CALLI_RESUME_GRACE_MS` 环境变量可在测试里缩短周期，生产默认 30 秒 / 2 分钟不变。

## 套餐耗尽证据

2026-10-21 只读检查本机安装 CLI，未人为耗尽真实账号；2026-11-13 补充本机 hub 事件日志里的真实报错（`turn.error` 原文，各出现 3–16 次）：

| 适配器 | 实际内置文本 | 本阶段处理 |
|---|---|---|
| agy | `You have exhausted your quota on this model.`；另见 `Individual quota reached. Please upgrade your subscription…`（Claude/Gemini 订阅个人额度） | 精确匹配该句；`fake-agy.mjs` 的 `quota-exhausted` 返回该错误。Individual quota 文本见日志实证，一并识别，其 `Resets in 4h45m44s` 可解析为守候唤醒时间 |
| TRAE | `You've hit your usage limit for …`、`You've hit your usage limit.` 等 usage-limit 文本 | 识别明确套餐限制；TRAE 使用的 `fake-codex.mjs` app-server 输入 `quota-exhausted` 返回相同格式 |
| pi | `429: {"code":"1308","message":"已达到 5 小时的使用上限。您的限额将在 2026-11-10 13:27:57 重置。"}`、同格式 `1310`（每周/每月）、`insufficient_quota: upstream error: … (code=4008)` | GLM Coding Plan（BigModel/Z.ai）套餐耗尽实报；按码与措辞识别（共享 `adapters/quota-errors.ts`），消息中的重置时间按北京时间解析进守候 |
| claude | 经 ZCode 网关时报 `Internal error: API Error: Request rejected (429) · ZCode: [1308][已达到 5 小时的使用上限。…]`；另有 `Individual quota reached…` | 原有 session/usage limit 匹配保留，补充上述两种；网关包装与 pi 同源同规则 |
| zcode | 发现的是工作流子任务的 provider 配额说明和工具的 `quota_exceeded` | 不能证实是主会话套餐耗尽错误，不新增规则；仍可利用已报告的额度做跨实例主动交接 |

Claude/Codex 原有匹配保留。不把普通 429、磁盘 quota exceeded 或图片生成额度耗尽视为模型套餐用完。真实线上耗尽响应的端到端触发未验证；10-21 的文本证据来自安装产物，11-13 的文本证据来自本机 hub 事件日志，都不是猜测 API 返回值。

## 网关的模型池

claude 走网关时，模型 id 带 provider 前缀：`zcode/GLM-5.3` 与 `zcode/GLM-5.3-Flash` 共用 Coding Plan 套餐窗口，`deepseek/deepseek-flash`、`relay/…`、`traex-bridge/…` 分别计费。`relay/<channel>/<model>` 这类三段 id 以 `relay/<channel>` 为池键，因此 `relay/ark/…` 与 `relay/model_api/…` 是两个独立池，同一 channel 内的不同模型仍共享容量。`ClaudeAcpAdapter.separateModelPools(from, to)` 据此回答两个模型是否独立池；配额窗口没有模型归属时，这是同实例换模型的唯一证据。

- **选目标**：同实例目标要么窗口点名两个模型（原有规则），要么适配器说两者独立池；后者不受套餐窗口已用百分比阻挡（套餐耗尽不代表独立计费的 provider 也耗尽）。
- **拉黑精确到池**：套餐耗尽后只拉黑出事的模型（`handover.blocks` 带 model），不连坐整个实例。摘掉整个实例会让换池的目标下一轮也进不来——这正是「GLM 超限后原地切 deepseek」此前不可用的第二处原因。
- **形态**：仍是「同实例 + 模型」的交接，即原会话原地切模型、失败那一轮原样重发，不写摘要、不开新会话；时间线记 `handover.model`，沿用既有渲染。

验证：`handover-api.test.ts` 用真实网关目录（`fixtures/model-gateway.mjs`）+ 假 acp 跑通「GLM 超限 → 切 `deepseek/deepseek-flash` → 重发成功」，断言同线程、模型切换事件、以及 agent 实际执行的模型顺序为 `zcode/GLM-5.3` → `deepseek/deepseek-flash`。

## 验证

`packages/daemon/test/auto-handover.test.ts` 覆盖新接口校验/持久化、三层优先级、轮后刷新、不使用未知/陈旧数据、原 agent 摘要、摘要失败、耗尽兜底、队列迁移、取消/恢复再触发、模型切换与失败轮重试、无目标停止、禁止回接、不同成员会话独立去重、协作身份迁移、主控迁移及真实格式错误的适配器识别。`packages/daemon/test/quota-resume.test.ts` 覆盖守候的启停校验、退避与到点重发、排队消息跟进、重启恢复、全局开关收编与只保留手点守候、交接/接手后丢弃、多次探测后放弃、未来重置时间不提前探测。

`packages/e2e/test/auto-handover.spec.mjs` 使用真实 daemon、假 agent 和真实无头 Chromium，验证主动交接完整路径、同实例换模型且刷新后分隔仍在、取消、耗尽兜底、跳过未连接/高额度实例、设置保存、桌面拖动/手机点按排序、会话覆盖、协作开关优先级，以及主控通过真实 `calli spawn/send` 在成员交接前后派发消息。

浏览器检查覆盖 1440×960 桌面、390×844 手机尺寸，亮色与深色。截图保存在 `packages/e2e/shots/auto-handover/`，不纳入 Git。未测实体手机、真实账号耗尽/恢复、真实服务端的配额窗口更新延迟，也未把 zcode 未核实错误纳入识别范围。

## 改动范围

- 调度与持久化：`daemon/src/auto-handover.ts`、`threads.ts`、`coordination.ts`、`store.ts`、`http.ts`、`events.ts`、`history.ts`。
- 适配器：`daemon/src/adapters/types.ts`、`agy.ts`、`traex.ts`；`claude.ts`、`codex.ts`、`pi.ts`、`zcode.ts` 声明保持会话的模型切换能力。
- 页面：`web/src/components/AutoHandover.tsx`、`HandoverDialog.tsx`、`AgentPanel.tsx`、`ThreadView.tsx`；`App.tsx`、`api.ts`、`timeline.ts`、`styles.css`；`i18n/locales/zh.ts`、`en.ts`、`ja.ts`。
- 测试：`daemon/test/auto-handover.test.ts`、`history.test.ts`、`handover-api.test.ts`；`web/test/timeline.test.ts`；`fixtures/fake-agy.mjs`、`fixtures/fake-codex.mjs`；`e2e/test/auto-handover.spec.mjs`、`handover.spec.mjs`。原手动交接测试同步到第二阶段的合并会话输入框行为，并检查新的默认接手选择。
- 文档：`docs/TODO.md`、`docs/PLAN.md`、本文。上述包路径均位于 `packages/`。

## 本次验收结果

- `npm run typecheck && npm test && npm run build` 通过：940 项测试中 939 项通过，1 项真实 zcode 测试按默认条件跳过，其中新增自动交接 daemon 测试 18 项。
- 自动交接 E2E 8 项、手动交接 E2E 6 项通过；合并交接历史、普通懒加载历史、导入历史和重开会话合计另外 12 项通过。此前普通历史的偶发失败本次未复现。
- 初次回归发现的关闭时异步额度检查、手动摘要接口同实例校验、成员旧会话重复计数、手机实例名称隐藏问题已修复；旧手动交接测试更新为第二阶段的合并会话输入框语义。
- 仅在独立 worktree 分支验证，不重启现有 hub、不推送。测试 daemon 由测试 harness 保存 PID 并清理。

## 界面复验调整

接手目标行改成无边框的拖动手柄与更多菜单。桌面拖动手柄排序；手机、键盘通过更多菜单上移、下移或移除，实例名称保持可区分。

hub 发起的摘要轮次在合并视图和单段视图中统一显示为可展开的交接分隔行。历史快照、重连和实时流只传摘要状态，展开时通过 `GET /api/threads/:id/history/summary?turn=…` 读取提示词和摘要；摘要超过 16000 字符时继续分页。错误和待决定事项保持直接可见。接口补充鉴权、参数和读取测试，历史投影及时间线补充折叠测试。

重拍 `countdown-desktop-light.png`（含倒计时与取消按钮）、`model-phone-dark.png`（等待侧栏收起及正文归位），新增 `lead-notification-desktop-dark.png`（主控收到成员交接通知）。设置弹窗与会话设置的桌面/手机亮暗截图一并更新。
