# dsh-session-orb 深度代码评审

评审时间：2026-11-11 ~ 2026-11-12（Asia/Shanghai）
评审对象：`D:\WorkSpace\projects\dsh\plugins\dsh-session-orb`（版本 `2.0.0`，profile `C:\Users\cheng\.dsh\profiles\desktop\` 里以 Junction 链接）
评审方式：源码逐行阅读 + 运行态取证（DSH Host 进程内 `/session-orb/state`、`orb.log`、Win32 窗口样式采样、截图）+ 单元测试。

结论先行：**四项诉求全部落地并有实测证据；核心功能（会话完成提示）此前在运行时完全失效，根因已定位并修复，事件通道已在真实会话上跑通。** 剩余 8 项风险不阻塞使用，逐条列在第 6 节，其中 3 条建议尽快处理（本机任意进程可调用 Host 路由、token 比较泄漏长度、重复挂载非原子）。

---

## 1. 架构：三方进程 + 两套 HTTP 面

```
┌──────────────────────────────────────────────────────────────────┐
│ DSH 桌面应用（Electron, DeepSeek Harness.exe）                     │
│                                                                   │
│  Host 进程（Node）                        Renderer（Web UI 10341） │
│  ├─ index.js   路由挂载 / 事件订阅 / 菜单动作   client.js          │
│  ├─ hub.js     状态机：谁跑完了、要不要弹       · 设置页 section    │
│  ├─ store.js   持久化 state.json              · 自报 visible/lang  │
│  ├─ transport.js renderer 路由(8) + bridge(1)  · 命令泵(轮询)      │
│  └─ native.js  csc 编译 + 监督 helper                             │
└───────────────┬───────────────────────────────┬──────────────────┘
                │ bridge（本机回环，x-orb-token）│ /session-orb/*（x-dsh-orb: 1）
                ▼                               │
   SessionOrb.exe（独立进程，pid 见证据栏）        │
   · 分层 + WS_EX_TOPMOST + WS_EX_NOACTIVATE     │
   · 自绘圆球 / 气泡 / 右键菜单（5 行 2 分割线） │
   · 自己解析命令行 token，拒绝无 token 的拉起   │
   · 父进程消失 → 自行退出（parent-gone）        │
```

三处独立性是这次改造的核心：

| 独立性 | 实现 | 证据 |
|---|---|---|
| 独立进程 | Host `native.js` spawn 编译好的 `SessionOrb.exe`，与 DSH 的渲染进程无父子关系 | `Get-Process SessionOrb` 只有 1 个（评审时 `325280`）；此后随 DSH 重启换代多次（`348252` → `20108` → `35232`，2026-11-12），每次都验证独立生命周期与旧代退出 |
| 独立状态 | 设置与位置落在 `%LOCALAPPDATA%\dsh-session-orb\state.json`，不再依赖任何窗口的 `localStorage` | 文件现为 `version:2`，含 `settings` / `position` / `titles`(102) |
| 独立存活 | DSH 窗口最小化 / 收进托盘时 renderer 不可见，但 helper 持续运行；Host 用软静音（不 kill）表达「隐藏」 | 隐藏时 `native.state=running` 且 bridge `clients:1`；日志 `orb hidden (settings.visible=false)` |

两套 HTTP 面不要混用：

- **bridge**（`host\transport.js` → `OrbBridge`）：只服务 helper，端口临时分配，请求必须带 `x-orb-token`；缺失返回 `403 {"ok":false,"error":"orb token required"}`。端口随 DSH 重启变化：评审时 `6352`，其后实测 `3465`、`6584`、`2622`。
- **renderer 路由**（同一个 `webServer`）：`/session-orb/{selfcheck,state,settings,position,titles,report,commands,action}`，必须在 header 带 `x-dsh-orb: 1`（CSRF 标记）。端口跟随 DSH Web 服务（评审时 10341，DSH 重启后 2603）。

---

## 2. 诉求验收

### 2.1 悬浮球是独立页面，不与 DSH 窗口绑定

- 球由 `SessionOrb.exe` 自绘，其窗口属于该 exe 自己，不是 DSH 的子窗口：`GetWindowThreadProcessId` 指向 helper 进程。
- helper 以 `--origin/--token/--parent/--lang` 启动；`--parent` 只用于存活看护，不产生依赖：父进程消失时 helper 主动退出（日志 `exitReason=parent-gone`），而不是变成孤儿。
- 父子解耦后，DSH 重载插件会换一个新 helper，旧 helper 的退出被 generation 守卫忽略：日志 `orb: old helper (pid=27104) exited code=null signal=SIGTERM; ignored`。

### 2.2 真置顶（不是「尽量在前面」）

- 窗口样式实测 `exStyle = 0x08090088`：`WS_EX_TOPMOST | WS_EX_LAYERED | WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW`。
- 置顶判定不是靠「我看得见」，而是 `GetWindowLong(GWL_EXSTYLE) & WS_EX_TOPMOST`；对球与菜单连续采样（4 s 窗口内多次）均为 `topmost=True`。
- `WS_EX_NOACTIVATE` 保证球被点/拖时不抢 DSH 焦点（菜单同样不激活，靠 `SetCapture` 收事件）。
- 置顶是**样式位**而非 `SetWindowPos(HWND_TOPMOST)` 的一次性提升，所以其它程序全屏/置顶时行为由系统 z 序决定 —— 这是 Windows 的真实语义，不再自欺。

### 2.3 DSH 回托盘时球仍然可用

- 语义是**软静音**：`settings.visible=false` 时 helper 隐藏窗口、保留进程与 bridge 连接；`visible=true` 立即重现（无需重编译、无需重启 DSH）。
- 反向可达性已验证：球隐藏后无法右键，唯一的恢复入口是 **设置 → 会话悬浮球 → 显示悬浮球**；Host 的 `summary.visible` 是真相，renderer 的本地猜测不作数。
- 托盘态下「打开会话」依赖 renderer：命令带 60 s TTL 且 renderer 轮询 `/session-orb/commands`，所以菜单动作同时调用 `Reveal.OnWorker()`（worker 侧无 `SetForegroundWindow` 限制）。
- 比托盘更狠的场景也验证过：**DSH 整个退出重启**（2026-11-12，Web 端口 10341→2603），球跟着走完一代收尾（旧 pid 退出）→ 新 Host 起来 → 新 bridge 端口 → 复用缓存的 exe 起新 helper → `position` 从 state.json 恢复原位 `2382,931`，全程无需人工干预。

### 2.4 显示开关

- 设置页新增 `显示悬浮球` 开关（zh/en 双语），写 `POST /session-orb/settings {patch:{visible:false}}` → `store.patchSettings` → `hub.bump()` → bridge 推送 → helper `ShowWindow(SW_HIDE)`；恢复同理。
- 证据：`state-off.png`（球消失、`native.state=running` 不变）、`state-on.png`（球回来，位置未变 `2382,946`）。
- 隐藏是**记忆**的：`state.json` 里 `visible:false` 会跨 DSH 重启保留，所以「隐藏后永远找不回来」这个坑由设置页兜底。

### 2.5 右键菜单

5 个行 + 2 条分隔线（源码 `ShowMenu`：`open-dsh` / `open-latest` / divider / `hide`（带一行小字说明）/ `reset` / divider / info），可点行逐个实测（`menu-verified.png`、`menu-hover.png`、`menu-row896.png`）：

| 行 | 动作 | 状态与实测 |
|---|---|---|
| 打开 DSH | 还原/前置 DSH 主窗口（`RevealDsh`） | ✓ |
| 打开最近会话 | 向 renderer 发 `open-session` 命令 | 无待看时 `Enabled=false`（灰显、不可点）✓ |
| 隐藏悬浮球 | `visible=false`，与设置开关同一路径 | ✓ |
| 复位到右下角 | `POST /session-orb/position` + `store.setPosition` | ✓ |
| info（`版本/语言 · 150%`） | 只读，展示当前缩放 | 恒禁用，点击穿透 ✓ |

菜单几何在 DPI 1.5 下按物理像素计算（基准 12/12/8/30/14/9 × scale ⇒ `margin=18, padX=18, padY=12, rowHeight=45, hintHeight=21, dividerHeight=14`，卡片 `cardHeight=298`，窗口 `255x334`），窗口顶 615 时各行荧幕中心约 667/712/782/838/896。`hits[i]` 下标即行号，`HitTest` 对分隔线、`!Enabled`、空 `Action` 统一返回 -1。

两个交互细节是被真实点击磨出来的：

1. `WS_EX_NOACTIVATE` 窗口拿得到鼠标消息，但**不拿焦点**，因此菜单关闭靠 `Capture`（`SetCapture`）而非失焦；Windows 在按钮抬起结束手势时会自动释放 capture，于是有 900 ms 宽限 + `BeginInvoke`→`RetakeCapture` 的补抓。
2. 宽限的代价：菜单打开后**任何**按住超过 900 ms 的手势都会让它关闭（包括「按住不动想看清楚」）。这是已知取舍，记在第 6 节。

---

## 3. P0：完成提示在运行时完全失效（已定位并修复）

### 3.1 现场

改造前 `/session-orb/state` 返回：

```
degraded: "sessionController has no list()"
```

`tick()` 第一件事就是检查 provider，拿不到行源直接 `return`。于是**所有**真实会话完成都不会弹提示 —— 球在、菜单在、开关在，只有主功能是死的。这个问题不会抛异常、不会写错误日志，属于「静默全损」。

### 3.2 根因（实测 own keys，不是猜）

`ctx.get('sessionController')` 返回的是会话控制器**门面**，它自己的键只有：

```
ctx, name, typertRemote, historyController, stateController, webController,
agents, commands, controlState, listState, openPath, fileApplications
```

**没有 `list`**。真正的行源是 `Service.init` 里创建的内部实例 `listState = new ApiSessionList(ctx, listWorkSliceMs)` —— 它挂在门面上（所以 `provider.listState` 可达），但不是公开 API。旧代码找的是 `list()`，怎么轮询都拿不到。

同时发现四个连带缺陷，全部会独立导致误报或漏报：

| 编号 | 缺陷 | 影响 |
|---|---|---|
| D2 | Remote 侧 `list(_request, signal)` 是**两参**且返回 `{items}`，不是 `{sessions}` | 按 `list()` 调用会拿到 `{items}` 却读 `sessions` → 永远空 |
| D3 | 行对象用 `sessionId` 而不是 `id` | 键取错 → 同一个会话被当成新会话，重复计数 |
| D4 | 行上没有顶层 `title`（标题在 `projections.values` 里） | 气泡只能显示 fallback 标题 |
| D5 | Host 侧 `api-session/*` 事件的实参被丢弃（handler 无参） | 即使收到事件也不知道是哪个会话 |

补充：`listFields(header)` 只透出 `{parentSessionId?, origin?, cwd?}` —— `origin` 在，所以子代理过滤（`origin === 'subagent'` 不弹）仍然有效；标题必须走 `projections.values`。

### 3.3 修复设计

**事件为主，列表为辅**，两条来源共用一份 `previousRunning`，靠去重与 retract 防双弹：

- `index.js` 订阅 6 个事件：`api-session/added|removed|status|error|activity` + `agent/status`，逐个把实参喂给 `hub.noteAdded/noteRemoved/noteStatus/noteEvent`，再 `hub.wake()`。
- `noteAdded(summary)` 顺手学三样东西：`origin`（过滤子代理）、标题、`cwd`；这三样以前只能从「读列表」拿，现在随事件到达，**不需要轮询**。
- `start()` 里 `baseline = true` 并调 `seed()`：一次性 `provider.listState.list(null)`，把启动瞬间已经在跑的会话记成基线（它们完成时要弹，但启动瞬间不弹）。
- `eventsSeen` 一旦为真，`tick()` 直接清空 `degraded` 并返回，轮询退化成「没事件时的安全网」。
- `listState` 是内部实例，所以 `seed()` 的失败被降级为 `degraded` 提示 + 一次 `warn`，绝不影响事件通路。

### 3.4 运行态证据（修复后）

真实子代理跑了一轮（`subagent` 探针，提示词只有 `Reply with exactly the single word: ok`）：

```
degraded : (null)
events   : {"api-session/added":3,"api-session/status":2,"agent/status":2,
            "api-session/activity":1,"api-session/removed":1}
counters : {"confirmed":0,"suppressed":0,"retracted":0,"skipped":1}
running  : 11 → 10
```

解读：事件真的到了（5 类共 9 次）；子代理完成被识别为 `skipped`（`origin` 学到了）；`confirmed` 保持 0，即**没有**为后台子代理弹气泡；`running` 计数随事件增减，说明 `previousRunning` 同步正确。`skipped` 这一条正是「事件→判定→过滤」整条链路的端到端证据。

启动基线同样成立：重载后 `baseline=true`、`running=11`、`runningIds` 11 个（7 个 UUID + 4 个 `session-*`），说明 `listState.list` 的兜底路径可用。

### 3.5 单元测试

`test\detection.test.mjs`（Node 原生 `node:test`，8 条，全部通过）：

```
ok   a finished session raises exactly one notice with the learned title
ok   a cancelled pause is suppressed
ok   a subagent finishing stays silent
ok   a session that was never seen running does not notify
ok   rows keyed by sessionId are read from the provider fallback
ok   removing a session clears its learned state
ok   reading the state document does not advance seq
ok   event delivery clears the degraded flag
all detection tests passed
```

覆盖：真完成只弹一次（重复 idle 事件不再弹）、确认窗内恢复即抑制、子代理静默、从未 running 的会话不弹、`sessionId` 键兼容、`removed` 清理、`seq` 只读、事件到达即清 degraded。

---

## 4. 本轮之前已修（附证据）

| 缺陷 | 症状 | 修复 |
|---|---|---|
| 无 token 复活 | 插件重载后 `spawn` 走的是不带 `--token` 的路径，helper 起来就 403 自杀 | C# `Main` 里校验 token，缺失即 `exitReason=token-missing` 并退出；JS 侧只在拿到 origin/token 后 spawn |
| 双重 spawn | 旧 helper 的 exit 处理器把新 helper 的 `pid` 清空，又排一次启动 | `generation` 计数守卫；非当前代的退出只记日志 |
| 干净退出被当永久失败 | helper 正常退出后 supervisor 停在 `idle` | 退出原因分类（`parent-gone` / `bye` / 崩溃），仅崩溃才进 failed |
| 菜单 47 ms 就关 | `WS_EX_NOACTIVATE` 无焦点，失焦事件立刻触发关闭 | 改 capture 驱动 + 宽限 + 重抓 |
| 探针端口写错 | 用 13198 探 9999 的服务，恒失败 | 端口从 `runtimeStatus()` 取（实测 10341） |
| C# 编译失败 | CS0108（`Control.Paint` 隐藏）、CS0136（内层局部遮蔽） | 改名 `PaintCard`、`content`、`bandHeight` |
| `PrintWindow` 卡死 | 无消息泵 / ULW 窗口上 `PrintWindow` 不返回 | 改 DPI-aware 进程 `CopyFromScreen` |
| `WriteAllText($null)` 截断 | 一次编辑把 `SessionOrb.cs` 写成 0 字节 | 之后所有 C# 编辑严格串行 |

---

## 5. 本轮新修（6 处，均已验证）

| # | 位置 | 问题 | 修复与证据 |
|---|---|---|---|
| 1 | `hub.js` `reconcile()` | 基线行只学标题，不学 `origin`/`cwd`，启动前就在跑的子代理完成时会误弹 | 补齐 `origin` 与 `cwd` 记录（带旧值合并），使子代理过滤对基线行同样生效 |
| 2 | `hub.js` `snapshot()` | 每次读取都 `seq += 1`，原生侧按 `seq` 去重的前提被破坏（永远不相等） | `snapshot()` 改为纯读；`seq` 只在 `bump()` 的 flush 里自增。测试「reading the state document does not advance seq」锁定 |
| 3 | `transport.js` `/session-orb/state` | `bridge` 字段恒为 `null`，设置页永远显示「无 bridge」 | 改读 `runtimeStatus().bridge`；实测返回 `{"origin":"http://127.0.0.1:6352","clients":1,"requests":6,"lastEventType":"ready"}` |
| 4 | `index.js` `onNativeEvent` | `fatal` 被应用两次（先手写 state，再交 `native.handleEvent`），且掩盖真实转场 | 只保留 `log.error`，状态变更统一由 `handleEvent` 做一次 |
| 5 | `index.js` `drag-end` | 任何有限 x/y 都落盘，一次坏坐标能把球存到任何屏幕之外 | 钳到 Win32 坐标域 `±32767`，越界记 `warn`，落盘前钳制 |
| 6 | `native.js` `pruneBuilds` / `runCompiler` | ① 可能删掉正在运行的 helper 所在构建目录；② csc 超时后残留半成品 exe，`existsSync` 会永久复用它 | ① 跳过 `activeBuildDir`，逐目录 try/catch 并 `warn`；② 超时先 `rmSync(exe)` 再 reject |

清理：`cordis.patch.yml` 里两条 `# orb reload probe` 探针注释已删除（392 行），避免把调试痕迹留在用户配置里。

---

## 6. 未修与风险（按严重度）

### 6.1 建议尽快处理

1. **Host 路由无 Origin 校验、无速率限制**。当前唯一的门槛是 `x-dsh-orb: 1` 这个固定头 —— 任何在本机跑着的进程都能读 `state`（含会话标题、位置、版本）、改设置、发菜单动作。建议：校验 `Host`/`Origin` 必须是本机 DSH 端口，并引入一次性 nonce（bridge 的 token 机制可直接复用）。
2. **token 比较泄漏长度**。`timingSafeEqual` 在长度不同时提前返回，攻击者可二分探测长度。建议先各自 sha256 再比较定长摘要。
3. **路由挂载非原子**。`mount(webServer, {onDuplicate})` 的实际调用只传了一个参数，`onDuplicate` 恒为 `undefined`；重复挂载只能靠 `index.js` 的 `/duplicate .*route/i` 重试兜底（12 次 × 250 ms）。建议 mount 内部先查同 path 再替换，或把回调真正传进去。

### 6.2 建议后续处理

4. `readJsonBody` 解析失败时直接 400，未 `req.resume()` 排空请求体，keep-alive 连接上可能半读。
5. `/orb/config` 是死路由（没有 handler 消费），建议删除以免误用。
6. `native.spawn()` 在 helper 报 `ready` 之前就把 `state` 置成 `running`，崩溃循环里状态会短暂撒谎；`status().pid` 在进程退出后仍可读到旧值（有 generation 守卫，但字段本身未清）。
7. `stopChild()` 用 `TerminateProcess`，helper 收不到 `bye`，所以优雅退出路径实际没被走到过（`exitReason` 主要靠 `parent-gone`）。
8. `this.watchdog` 从未被赋值，但 dispose 里有一整套清理逻辑 —— 死代码，容易让人误以为 JS 侧有看门狗（真正的自愈在 C# `Tick()`）。
9. 菜单 `open-dsh` 行不打日志，其余行都打，排障时缺证据。
10. 菜单打开后按住 >900 ms 会被关掉（capture 宽限的副作用），设计取舍，已记录未改。
11. `RevealDsh` 还原窗口时恢复的是**非最大化**几何（实测 `309,185 1941x1243`，而收托盘前是最大化 `-11,-11 2582x1622`），用户会看到 DSH 变回小窗。建议保存/恢复 `WINDOWPLACEMENT`。
12. 多显示器 / DPI 变更未处理：`scale` 只在启动时算一次，拖到另一块不同 DPI 的屏幕后 `MoveTo` 仍是旧缩放。
13. 无 C# 侧单测；「真会话完成 → 气泡」在 2026-11-12 已拿到正向证据：`orb.log` 多条真实顶层会话弹泡，例如 `notice for session-50ba68d7… 增加 MaaEnd 定时流验证` → 6 s 后 `notice dismissed (timeout)`，以及 `session-f27753ab…（上传14个DSH插件到GitHub并排雷）`、`session-754dac6a…（悬浮球插件置顶修复与显示开关）` 等（此前 13 条 `notice suppressed (session resumed)` 为抑制路径，不算弹泡）。但自动断言仍缺：弹泡验证靠日志 + 截图，非测试用例。

### 6.3 与插件规范的偏差

14. `inject` 只声明了 `webServer`，会话能力靠 `ctx.get('sessionController')` 取。规范建议把可选依赖显式写进 `inject`（`{ required: [], optional: ['sessionController'] }`），这样加载顺序与缺失诊断都由框架负责。
15. 轮询仍保留 1200 ms `POLL_MS`。规范原则是事件驱动；现在它只在 `eventsSeen === false` 时工作（安全网），可以接受，但应在注释里写清「降级路径」而不是「主路径」。
16. 设置页「恢复默认外观」按钮（`resetLook()`，client.js:1030）实际复位 10 个键：外观 5 项（fill/opacity/size/radius/bubbleAlpha）**加行为 5 项（bubbleMs/confirmMs/pulse/badge/visible）**。按钮名低估了影响面——比如用户关了球再点它，球会直接重新出现。建议要么改名为「恢复默认设置」，要么把复位范围收窄到外观组。

---

## 7. 现场复核命令

```powershell
# 状态（必须带 CSRF 头）
$h = @{ 'x-dsh-orb' = '1' }
Invoke-WebRequest 'http://127.0.0.1:10341/session-orb/state' -Headers $h -UseBasicParsing |
  Select-Object -Expand Content | ConvertFrom-Json |
  Select-Object -Expand summary |
  Format-List degraded, running, counters, events

# 只读自检（含 native 状态、store 路径、最近 12 条日志）
Invoke-WebRequest 'http://127.0.0.1:10341/session-orb/selfcheck' -Headers $h -UseBasicParsing

# 日志
Get-Content "$env:LOCALAPPDATA\dsh-session-orb\orb.log" -Tail 30

# 单测
cd D:\WorkSpace\projects\dsh\plugins\dsh-session-orb
node --check host\hub.js
node test\detection.test.mjs
```

重载插件（唯一可靠的热重载方式，`target` 必须是 `include:session-orb`）：

```text
plugin_manager set_plugin { target: "include:session-orb", enabled: false }
plugin_manager set_plugin { target: "include:session-orb", enabled: true }
```

---

## 8. 已知边界（写清，不粉饰）

- **只有 Windows**：`native.supported = process.platform === 'win32'`，其它平台球不出现（helper 编译依赖系统 `csc`）。
- **球在、DSH 不在也算「在」**：host 路由与 bridge 都活在 DSH 进程内，DSH 完全退出后球随 helper 一起收尾（`parent-gone`），不会留下孤儿窗口。
- **渲染端不可见时命令堆积**：命令 60 s TTL、最多 8 条，超时即丢；这是「打开最近会话」在托盘态下可能晚一步生效的原因。
- **标题可能落后**：标题来自 `api-session/added` 或 `projections.values`，会话第一次弹泡时若投影未就绪会退回 `会话 <前 8 位>`。
- **设置迁移只做一次**：仅当 `state.position === null` 且 host 设置为默认值时才从 renderer 的旧 `localStorage` 迁移，当前用户已是非默认（`opacity .51`），故跳过。
- 该页面需要登录，像素级验收靠 `CopyFromScreen` 截图 + 逐行命中测试，不是无头浏览器截图。

---

## 9. 证据清单

| 文件 | 内容 |
|---|---|
| `_tmp\session-orb\menu-verified.png` | 菜单展开（5 行 + 2 分隔线，实测几何） |
| `_tmp\session-orb\menu-hover.png` | 悬停高亮行 |
| `_tmp\session-orb\menu-row896.png` | 命中 info 行（荧幕 y≈896）后的状态 |
| `_tmp\session-orb\state-off.png` | 设置开关关闭后球消失、`native.state` 仍 `running` |
| `_tmp\session-orb\state-on.png` | 重新打开后球回到原位置 |
| `C:\Users\cheng\AppData\Local\dsh-session-orb\orb.log` | 全量运行日志（helper 生命周期、菜单 capture、surface 发布、正向弹泡记录） |
| `C:\Users\cheng\AppData\Local\dsh-session-orb\state.json` | 当前持久化设置与位置 |

---

## 10. 2026-11-14 补丁：置顶「有时失效」的根因与修复

### 10.1 现场

用户报告球**有时**不再压在最前面（浏览器/资源管理器一盖就看不见），过一会儿又「好像好了」。
运行态采样（`_tmp\orb-diag\enum-windows.ps1`）显示球的样式位一直是
`exStyle=0x08090088`（`WS_EX_TOPMOST|LAYERED|NOACTIVATE|TOOLWINDOW`）—— 也就是说
2.2 节「`topmost=True` 即通过」的验收标准恰好是盲的：**位是真、z 序是假**。

### 10.2 根因（实测复现，不是推断）

1. `WS_EX_TOPMOST` 只决定「属于置顶带」；带内先后是普通 z 序，**最后被抬起的在带首**。
2. 本机现存置顶窗口不止球一个：`Shell_TrayWnd`、托盘溢出窗、`GPU-Z` 面板、QQ 悬浮条、
   Lenovo Legion Toolkit / SmartEngineTray 的 `GDI+ Window`、电池指示器……任何一个被抬起
   都会插到球**上面**，而球的样式位一个 bit 都不丢。
3. v2.0 的看护（`AssertTopMost`）第一行就是 `if (this.TopMostPresent) return;` —— 于是这个
   最常见的失效形态**永远走不到** `SetWindowPos`，球只能等压它的那个窗口自己消失。

实测：从外部进程建一个置顶窗口，它立刻落在球的上方（球 z=43，新窗口 z=5）；
球的位仍是 `0x08090008`，4 秒、8 秒、12 秒看护都没有任何动作、也没有任何日志。

### 10.3 修复

- `AssertTopMost()` 去掉了「位在就返回」的短路：`SetWindowPos(HWND_TOPMOST)` 是把窗口**重新
  插到置顶带队首**，这既是修复也是唯一手段。
- 新增 `EnsureOnTop(out note)`：先看位、再用 `CoveringWindow()` 沿 `GW_HWNDPREV` 走
  （走到第一个非置顶窗口即停），只把「可见 + 未 `DWMWA_CLOAKED` + 不同进程 + 与球矩形相交 +
  不是 `Progman/WorkerW/tooltips_class32` 之类」的窗口算作遮挡。命中才抬起，抬起后 60 秒内
  的重复只累计成 `+N more`，避免刷日志。
- 看护周期 4 s → **500 ms**（空闲时每次只多一次 `GetWindowLongW`），并在抬起后 1.5 s 内不
  重复查；球整体从「位级看护」升级为「z 序看护」。
- 不抢的场景：`SHQueryUserNotificationState` ∈ {2 busy, 3 D3D 全屏, 4 演示, 6 安静}；右键菜单
  展开时不抬球（否则球会盖住菜单、吞掉点击），改为抬菜单。
- 新增触发点：拖拽结束、球显示、`SystemEvents` 的 `DisplaySettingsChanged` /
  `UserPreferenceChanged` / `SessionSwitch`（解锁）→ `Interlocked` 置标志，下一次 tick 立即补。
- 抬球后若气泡在显示，跟着 `Raise()` 一次，保证「卡片在球之上」这个相对顺序不被修复动作破坏。

### 10.4 验收证据（全部可复跑）

脚本：`_tmp\orb-diag\cover-test2.ps1`（造一个全透明置顶窗口压在球矩形上，然后
`SetWindowPos(HWND_TOPMOST)` 把它抬到带首，再采样 z 序）。

```
orb: z=5 rect=1514,632,1633,751
t=0.06s  orb z=6  cover z=5  coverAboveOrb=True     ← 复现失效
t=0.76s  orb z=5  cover z=6  orbAboveCover=True     ← 看护把球抬回带首
t=1.66s  orb z=5  cover z=6  orbAboveCover=True
t=1.72s (cover re-raised) orb z=6 cover z=5 coverAboveOrb=True
t=3.50s  orb z=5  cover z=6  orbAboveCover=True     ← 可重复，不是一次性
after destroy: orb z=5 rect=1514,632,1633,751
```

日志（`orb.log`）：`orb[helper]: topmost: ball raised above Static pid=76596`。
气泡相对顺序（`_tmp\orb-diag\bubble-order.ps1`，`/session-orb/action {test-notice}`）：
卡片窗口 z=5 在球 z=6 之上，符合设计。

### 10.5 遗留边界

- 真·独占全屏（D3D exclusive）与 UAC 安全桌面下球不可见，系统语义，无解。
- 若某个程序**持续**每帧抢带首（少数游戏 overlay），两边会以 500 ms 为周期互相抬 —— 表现为
  球的可见性闪烁；这种情况下 `SHQueryUserNotificationState` 一般已经是 3，会被跳过。
- 每次抬球都是一次 `SetWindowPos`：无重绘、无激活、无移动，代价 ~10 µs 量级；60 秒一次日志。
