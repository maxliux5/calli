---
name: test-gates
description: 在这个仓库判断测试绿红、验证 UI 改动、对照既有失败基线、以及别把 build 当试验场的门禁方法。跑 npm test / e2e、做截图验收、重启 hub、提交前检查，或任何「测试怎么跑」「失败是不是我带进来的」「怎么看我的改动效果」时使用。
---

# 测试与上线门禁

这个仓库三件事叠在一起：**build 即上线**（线上 hub 服务的就是 `packages/web/dist`）、**测试有既有失败基线**、**多会话共享一棵工作树**。判断「绿不绿」「是不是我的锅」「用户现在看到的是不是我改的」之前，先过这里的门禁。

## 判断绿红

- 判断测试通过与否，不要把输出接在 `tail`/`grep` 后面——管道最后一个命令的退出码会盖掉 npm 的失败码，看着绿其实红。输出写到文件，看退出码加文件里的失败计数。
- 注意 cwd：仓库根的 `npm test` 跑的是快速工作区套件；在 `packages/e2e` 里跑同名命令是完整浏览器套件（先 build，约 25 分钟）。cwd 漂移会把 3 分钟的门禁悄悄换成另一个门禁。
- 根套件用 `&&` 串起各包，daemon 一失败就中止，后面的包根本不跑——根套件红不代表只有一处坏，也不代表后面的包是好的。要分别验证：`npm test -w @calli/<pkg>`、`npm run test:runner -w @calli/e2e`。
- web 单测必须在 `packages/web` 下跑；从仓库根跑会因相对路径挂掉 4 条 locale/catalog 测试。

## 既有失败基线与对照

- 本机基线（会漂，先对照再信，别把基线数字当永恒）：daemon 约 1484 条里 4 条既有失败（`test/claude-gateway.test.ts` 3 条、`test/personal.test.ts` 1 条）；e2e 浏览器套件约 70 条既有失败（多数依赖 VNC/桌面环境或特定账号态）。它们早于你的改动。
- 判断「是不是我带进来的」：用干净检出做对照，不要用 stash（stash 在 worktree 间共享，会踩到别的会话）：

  ```bash
  git worktree add --detach <同盘临时目录> <rev>
  cp -a node_modules <临时目录>/        # 以及 packages/{daemon,web,site}/node_modules
  # 两个版本跑同样的测试文件，逐条比失败集合
  git worktree remove --force <临时目录>
  ```

- 直接跑单个 daemon 测试文件必须带 `--import ./test/home-env.mjs`（或干脆 `npm test -w @calli/daemon`）：home-env 把 HOME 换成临时目录并清掉 `ANTHROPIC_*`/`CLAUDE_*` 环境变量。不带它，适配器会读到真实 HOME 下的真实配置去连真实网关，出现时好时坏的幻影失败。看到模型表/网关相关的莫名失败，先怀疑环境再怀疑代码。

## build 即上线

- `npm run build -w @calli/web` 和 e2e 的 `run.mjs`（它先 build）都会覆盖用户正在看的线上界面。要在不惊动线上的前提下验证 UI 改动：build 进临时目录（`cd packages/web && npx vite build --outDir <临时目录>/web --emptyOutDir`），再用 `CALLI_WEB_DIR` 指向它起临时 daemon（e2e harness/preload 支持）。
- 重启 hub 前，先看 `packages/web/dist/index.html` 的 mtime 与其中引用的资产名，再 `find packages/web/src -newer packages/web/dist/index.html`：只有更新的文件都是你改的，线上 dist 才是干净基线。如果线上 dist 已经含着你要的改动（别的会话 build 上去的），就直接对着它验证，用 `scripts/restart.sh --no-build` 重启，不要在别人改到一半的树上再 build。
- 不要拿 `diff -r` 对比 live dist（历史 hash 资产都留着），只比本次 build 列出的文件。

## e2e harness 须知

- `startDaemon` 起来的测试 daemon 默认没装任何扩展：要 `[进度]` 上报或看板流转，先 `POST /api/extensions/board/install`（body 的 `granted` 从 `GET /api/extensions` 的 `manifest.permissions` 取）。
- 直接跑单个 spec（`node --test test/x.spec.mjs`）绕过了 `run.mjs` 的 build 步骤：harness 跑的是 `daemon/dist/index.js`，先重建 daemon（改了 web 也要重建 web），否则绿的可能是旧行为。
- `POST /api/threads/:id/turns` 在界面报 idle 后仍可能 409（projection 先翻转、daemon 后放锁）：短暂重试，别去轮询状态。
- 用 `FAKE_PI_MESSAGES_FILE` 脚本化假 agent 对话时，提问原文避开「督办、督促、接力分支、子分支、派子、开分支、接手、盯着做完、定时巡检」这类词——它们会触发 `<calli-forks>` 注入，脚本按原文精确匹配就配不上，agent 回默认寒暄。看到假 hub 回默认寒暄，先查这个，再怀疑脚本文件。
- Playwright 的 `locator.waitFor()` 把 opacity-0 的元素当可见；CSS 过渡结束后 `getAnimations()` 为空，`waitForFunction` 等它们永远不 resolve。

## 截图验收

两步都要做：程序化量布局（防跳变、对齐），再裁剪关键区域目检文字本身。几何度量只证明容器布局，证不了文字排版——CJK 逐字竖排断行、省略号误截，只有看图能发现。

## 反例

- `npm test … | tail -6` 看着绿就报全过——退出码是 tail 的，npm 的失败被吞了。
- 在仓库根跑 `npm test` 见红就改代码——4 条是既有失败，先做对照。
- 在主工作区 `npm run build -w @calli/web`「只是看看效果」——线上界面被换，用户手机上直接看到半成品。
- 起新分支前不查 dist mtime——另一个会话已经把你的（或它的）改动 build 上线了，你验证的不是你以为的版本。
- 用坐标量完图例对齐就收工——标签在按钮里逐字竖排，图上看字才知道。
