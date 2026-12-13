# dsh-auto-continue 设计书

- 日期：2026-11-21 · 目标版本：DSH 0.2.2-rc.5（桌面 profile）· 作者：lead（DSH 会话内）
- 用户需求（原文）：「设计dsh插件：在工具箱增加一个工具：当dsh抛出：『已达到输出
  token 上限回答被截断，已有输出保留在对话中。发送"继续"可让模型接着输出。』时，
  若此工具启用则自动续推对话」

## 1. 需求拆解

| 需求点 | 落点 |
|---|---|
| 「当 dsh 抛出…」 | 服务端事件 turn/end·max-tokens（与 UI 提示同一条记录，零误报） |
| 「在工具箱增加一个工具」 | dsh-workbench ACTIONS 行（本机「把开关放工具箱」的既有惯例） |
| 「若此工具启用」 | 每会话 override + 全局默认，工作箱开关拨动，落盘 state.json |
| 「自动续推对话」 | 经 sessionController.prompt 自动投「继续」，与人手发送同链路 |

非目标：不改宿主 asar、不写前端 bundle、不替 goal/子代理系统做决定、不做启动期
自动补单（避免意外续推陈旧会话）。

## 2. 信号链（全部第一手实读，file:line 对 0.2.2-rc.5 镜像）

provider 线（DeepSeek Messages）stop_reason 'max_tokens' →
dsh-llm-deepseek/src/translate.ts:100 映射 FinishReason {kind:'max-tokens'}；
（pi-ai 线）finish_reason 'length' → dsh-llm-pi-ai/src/stream.ts:117 同映射；
FinishReasonMap 见 dsh-llm/src/types.ts:163-169；
→ dsh-agent-loop/src/agent.ts:590：step 以 {kind:'max-tokens'} 收束；
→ 粘性轮结局 agent.ts:374-379（一轮内任一 step 撞顶，后续 completed 不得降级）；
→ 会话事件 turn/end {turn, reason:{kind:'max-tokens'}} agent.ts:428（唯一轮级记录，
  dsh-session/src/types.ts:219-220 官方注释即口径 "At least one step reached its
  output-token ceiling, even if a plugin continued the turn"）；
→ session/event 派发 dsh-session/src/index.ts:972-992（post-commit、逐监听者隔离）；
→ 客户端 turn-max-tokens.ts:42-55 匹配同一字段渲染提示（locale.ts:190-191 文案）。

即：**插件判据 = UI 消费的同一字段 event.data.reason.kind === 'max-tokens'**，
没有第二真相源。

## 3. 决策记录（ADR）

### ADR-1 服务端检测注入 vs 纯客户端实现 —— 选服务端

客户端替代方案（在页面里监听会话事件流、点提示时调 prompt remote）可行——
输入行 slot 的 inputActions.setDraft+submit 也是官方口子——但：

- 只在有页面附着时生效；headless/计划任务/后台会话截断无人续推。
- 开关真值若只在 localStorage，host 行为读不到（本机 15 个插件的实证：凡 host
  要读的开关，真值全在 host 侧）。
- 多页面双发需要 requestId 去重，反正要走到 host。

服务端方案一个监听覆盖全部会话、状态天然集中。缺点（如实记录）：开关只能在
有工作箱 UI 的面上拨；对无 GUI 的场景用「新会话默认启用」兜底。

### ADR-2 注入通路 —— sessionController.prompt(mode:'queue', 真文本)

候选与证据：

- A（选定）：ctx.sessionController.prompt({requestId, sessionId, mode:'queue',
  content:[{type:'text',text:'继续'}]}, signal)。公开 Host 服务；requestId 幂等
  （dsh-api-session-controller/src/commands.ts:390-413，回执账本从日志重建，重启
  也去重）；resolveAgent 自动 resume 冷会话（agent.ts:164-210）；本机实战先例
  dsh-session-restart/entry-v2.js:682-688（它投的就是「继续」）。
- B：直接 agent.followup(createUserMessage(...))（官方 goal 命令 dsh-command-goal
  /src/index.ts:117-123 用法）。可行，但没有幂等层、冷会话要自己 resolve。
- C：agent/turn-stopping 监听 + steer（runtime-types.ts:401-418 的官方救场口）。
  payload 不带结束原因，需旁路推断；且是「同轮续步」语义（见 ADR-3）。
- D（否定）：空 content 重试通道（commands.ts:324-339）只认 CONTINUABLE_FAILURES
  错误轮（continuation.ts:9-11），max-tokens 轮会被拒（'generation continuation
  is unavailable'）。**必须发真文本。**

### ADR-3 新开一轮（followup）vs 同轮续步（steer）—— 选新开一轮

同轮 steer 能让模型在同一轮里接着写，但轮级 max-tokens 是粘性的（agent.ts:374-379）：
同轮续完后 turn/end 仍记 max-tokens，UI 照样弹「被截断」提示——误导。新开一轮与人手
发「继续」完全同构：截断轮留下真实提示（它确实被截断了），新轮以一条用户「继续」
消息开场，模型续写，正常收尾后提示不再出现。粘性语义因此不需要任何特殊处理。

### ADR-4 工具箱呈现 —— workbench ACTIONS 行（模式 B）vs 自占 slot（模式 A）

本机三先例（admin-channel / inject-switch / orchestrator）都走 ACTIONS 行：属主插件
零前端代码、四条回环路由、工作箱通用件渲染。代价是给 dsh-workbench/index.js 加一行
（并同步其 host-selftest 夹具）。自占 conversation.input.left slot（toggle-ui 报告
的模式 A）能完全解耦但要写 client.js（React 组件、样式、乐观翻转、轮询），面积更大。
选模式 B，与用户此前两次「把开关放工具箱」指令的实现惯例一致。

### ADR-5 状态存储 —— 自有 state.json

cordis Config/patch 层是整表替换语义且只能经设置页改；storageDomain 是类型化 KV
但本插件状态简单（几个全局键 + 会话表）。沿用本机开关插件主流做法
（inject-switch/workbench 的 $DSH_HOME/<name>/state.json，tmp+rename 原子写）。

## 4. 护栏与竞态分析（逐条给机制）

| # | 风险 | 机制 | 证据 |
|---|---|---|---|
| 1 | append 重入闸：监听器在 turn/end 发布临界区内，同步再 append 会抛 | 监听器只记账，注入由 injectDelayMs 定时器发出 | dsh-session/src/index.ts:960-962；goal-round-driver 同款异步驱动 |
| 2 | 人手抢跑（人正在打「继续」） | 400ms 延迟 + fire 时复核 inbox.hasPending | agent.ts:171-178 send 语义；inbox.ts:91-94 |
| 3 | 与 goal-round-driver 双写 | 唤醒消息 source.kind === 'goal' 跳过；官方驱动对 max-tokens 本来就是 disarm | goal-round-driver/src/index.ts:194,348-351 |
| 4 | 子代理会话续推越权 | session.header.origin === 'subagent' 默认跳过（可开） | dsh-session/src/types.ts:110-122 |
| 5 | 无限循环（模型每轮都撞顶） | 连续预算 maxContinues=8，注入失败也计数；非截断收尾清零 | 本插件 decideAuto |
| 6 | 同轮双注 | 确定性 requestId auto-continue-<sid>-t<turn>；回执账本幂等 | commands.ts:390-413 |
| 7 | 归档会话 | 归档门禁在 pre-step 就把轮拒成 blocked，不可能产生 max-tokens 轮；不做额外检查 | ArchivedSessionGate（api-session-controller/src/index.ts:222 一带） |
| 8 | 会话已释放/插件卸载 | 事件监听随 fiber 自动回收；定时器 ctx.effect 清；session/disposed 清内存表 | cordis 生命周期 |
| 9 | state.json 损坏 | 版本不符整体重建、逐条消毒、缺键回退默认 | normalizeState + selftest |
| 10 | 浏览器页面直拨开关 | 路由仅回环 + 拒 Origin/Sec-Fetch-Site，页面 403 | inject-switch 同款守卫 |
| 11 | 状态膨胀 | 未启用会话不记账；sessions 表软上限 300 按 touched 淘汰（启用的永远保留） | persist() |
| 12 | 多页面同时拨开关 | 开关 POST 是目标态布尔（工作箱乐观翻转回滚 + 本插件按 sessionId 落盘），末次写入胜 | workbench client.js save() 序守卫 |

## 5. 预算语义（精确表述）

autoCount 在「排定注入」时 +1（不重试）：第 k 次截断时若 autoCount ≥ max 则跳过。
max=8 ⇒ 一条连续截断链最多自动续推 8 次（第 9 次截断停手）。任何 turn/end 非
max-tokens（completed/aborted/error/interrupted/blocked）清零。手动「立即续推」
与「拨开即接手」不受预算限制（显式手势），但仍受 requestId/队列守卫约束。

## 6. 部署面（本次落盘的全部改动）

| 文件 | 改动 | 备份 |
|---|---|---|
| plugins/dsh-auto-continue/（新） | package.json / index.js / selftest.mjs / cordis.patch.yml / README.md / DESIGN.md | 不需（全新目录） |
| plugins/dsh-workbench/index.js | ACTIONS 追加 v15 行 auto-continue | index.js.bak-before-autocontinue-20261121-120254 |
| plugins/dsh-workbench/host-selftest.mjs | 夹具 + 第 9 节断言 | host-selftest.mjs.bak-before-autocontinue-20261121-120254 |
| profiles/desktop/package.json | dependencies + dsh.profile.bundles 各加一行 | package.json.bak-before-autocontinue-20261121-120254 |
| profiles/desktop/node_modules/dsh-auto-continue | Junction → 源目录 | 删即可 |

生效条件：重启 DSH（代码层不走热载）。官方安装器等价路径：
dsh plugin --profile desktop add link:D:/WorkSpace/projects/dsh/plugins/dsh-auto-continue。

## 7. 验证记录（2026-11-21）

- selftest.mjs：34/34（clamp/normalize/decideAuto 七判据与优先级/lastTurnEndOf/
  effectiveEnabled 优先级）。
- dsh-workbench host-selftest.mjs：43/43（v15 新增 8 项：行存在、switch 形状、
  checked 镜像属主、note/menu 透传、enabled true/false/sessionId 转发）。
- workbench/index.js 动态导入形状校验（name/inject/apply）通过。
- profile package.json JSON 解析 + 两处注册确认（deps 17、bundles 25）。
- Junction 建立并核验（LinkType: Junction → D:\WorkSpace\projects\dsh\plugins\dsh-auto-continue）。

运行期验证（重启后）：见 README「自测」一节的 curl 三连；DSH 日志应有
「dsh-auto-continue: 就绪（默认关…）」一行。

## 8. 已知限制与后续可做

- 开关只在有工作箱 UI 的面上可拨；headless 场景靠「新会话默认启用」。
- 续推消息呈现为普通用户气泡（与人手一致）；如想区分呈现，可后续换自定义
  source kind（MessageSourceMap 合并扩展是官方允许的），但客户端触发器对未知
  kind 只给通用标题，收益有限。
- 不做启动期补单（重启前遗留的截断尾巴靠拨开关/立即续推接上）——有意为之。
- pnpm-lock.yaml 未手改：下次在该 profile 跑 pnpm install 会把 link 条目补进
  lockfile，属正常刷新，不影响装载。