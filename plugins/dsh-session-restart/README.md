# dsh-session-restart — 重启后一键接手被关机打断的会话

DSH 关窗口时正在跑的回合会被切断在中间：日志停在 `tool/call`、`step/start`，或者
`turn/end` 带着 `reason: "interrupted"`。重启后这些会话没人接手，只能自己在侧边栏
里翻回去、点开、再发一句「继续」。

这个插件在侧边栏底部、**全屏按钮右边**加一个按钮。有被打断的会话时按钮右上角带
红点数字；点开是一张清单，默认全选，「重启所选（继续）」一下就把它们逐个恢复并投
一条继续消息。

**它不会自己动手**：不点按钮，启动时不扫、不发消息、不恢复任何会话。

## 怎么判定「被打断」

只读会话日志，不做任何猜测（`index.js` 的 `analyzeSnapshot`）：

1. 找到最后一条 `turn/start` 与最后一条 `turn/end` 的位置。
2. 若 `turn/start` 在 `turn/end` 之后（回合开着没合上）→ 被打断。
3. 否则看最后那条 `turn/end` 的 `reason.kind`：`interrupted` → 被打断；
   `completed` / `aborted` / `error` → 正常收尾，跳过。
4. 顺带算出：最后一个回合的序号、**结果未知**的工具调用数（`tool/call` 没有对应
   `tool/result`，说明命令可能已经执行过）、以及**没发出**的调用数、上一条回复的
   摘录与标题。

被排除的情况：`running: true` 的会话（正跑着，不用救）、子代理会话
（`includeSubagents: false`，父会话恢复后会自己重新派生）、窗口外的老会话、
**已归档的会话**（见下节）。

## 归档会话不参与重启（v2 修复）

归档是**显示层**过滤：`workspaceRegistry.archivedSessionIds` 是权威集合，但它只被
查询侧用——`dsh-client-ui-workspace` 的 `visibleSessionIds`、controller 的
`reusable` 判定、`ArchivedSessionGate` 各读一次。核心列表服务
`ApiSessionList.list()` 的行里**没有 archived 字段**，它按设计返回全部可见会话
（活着的 + 能读出来的冷会话），并按 `updatedAt` 倒序排。

后果（v1 的 bug）：归档会话照样进候选，面板列出来、默认全选、点「继续」——
消息投进去了，但 `ArchivedSessionGate` 在 `agent/pre-step` 拒绝这一步，回合以
`blocked` 收尾、**不发任何请求**。用户看到的是"点了没反应"。

修法（`entry-v2.js`）：

1. **在读日志之前**按 `archivedSessionIds` 过滤（不是读完之后顺手丢），预算和
   `maxSessions` 就全留给真候选。实测：修复前 54 个候选里有 52 个是归档的，
   修复后同一时刻是 2 个候选、0 个归档泄漏。
2. 血缘对齐 controller 的 `underArchivedSession`：自身归档、或沿
   `origin === 'subagent'` 往上的祖先归档都算；**fork 不算**（fork 是被归档会话
   的独立对话）。
3. `POST /restart` 收到归档 id 时返回 `code: "session/archived"`，而不是让它撞上
   门禁变成静默失败。请求体是外部输入（可以是手写 fetch），所以这道拦截必须在宿主侧。
4. `workspaceRegistry` **不是硬依赖**：它是 lazily `ctx.get` 的，缺席时退化成
   "不做归档过滤"并只记一条日志——裸 webServer 装配和单测替身里没有这个服务，
   写成 `inject` 会让插件直接装不上。同样，`archivedSessionIds` 是 getter，
   底层 `requireState()` 在 registry 未启动时会抛 `workspace registry is not started yet`；
   读它也必须包在 try 里，否则整条 `/list` 会 500。

响应里的 `archived`（被跳过的条数）与 `archivedFilterAvailable`（归档集读没读到）
让面板能如实说话：前者 > 0 时显示「已跳过 N 个已归档会话」，后者为 false 时显示
「归档过滤不可用」，不会让人误以为列表已经排除了归档。


## 两种动作

| 按钮 | 做什么 | 什么时候用 |
|---|---|---|
| 重启所选（继续） | 逐个 `resolveAgent` 恢复会话，再投一条 `promptText`（默认「继续」） | 想让它接着干 |
| 只恢复 | 只恢复会话、把界面打开，不发消息 | 想先自己看一眼再决定 |

「只恢复」对应 HTTP 侧的 `mode: "resume"`；「继续」是 `mode: "continue"`（默认）。
未知的 `mode` 直接 400，不会被悄悄当成 continue 发消息。

## 界面

- 按钮挂在 `sidebar.footer.action` 槽位，`order: 97`（全屏按钮是 96），同一行紧挨着。
- 红点数字 = 本次扫出来的被打断会话数；没有就不显示红点。
- 面板：标题、被打断条数的摘要、「扫了 N 个会话 · X ms」、每行（标题 / 第几轮 ·
  多久以前 · 工作区 / 未知结果告警 / 上一条回复摘录）、底部「全不选 / 已选 N 个 /
  只恢复 / 重启所选（继续）」、底部提示当前 `promptText`。
- 打开面板才开始扫（不预扫）；面板打开期间 30 秒内复用缓存，切回页面时若距上次
  刷新超过 60 秒会重扫。

## 配置

| 键 | 默认 | 含义 |
|---|---|---|
| `promptText` | `继续` | 「继续」时投出去的那句话 |
| `mode` | `continue` | 面板默认动作，`continue` 或 `resume` |
| `windowHours` | `168` | 只看最近这么久内活跃过的会话 |
| `maxSessions` | `80` | 一次最多读多少个会话的日志 |
| `scanBudgetMs` | `8000` | 一次扫描的时间预算，到点就返回已扫到的部分 |
| `includeSubagents` | `false` | 是否把子代理会话也列出来 |
| `readWindow` | `32` | 面板里「上一条回复」取尾部多少条事件 |
| `cacheTtlMs` | `30000` | 单会话判定结果的缓存时长 |
| `registerRetryMs` / `registerRetries` | `120` / `8` | 路由被旧行占用时的重试节奏 |

`windowHours` + `maxSessions` + `scanBudgetMs` 三者共同决定"能看多全"：候选先按
最近活跃排序，再按 `maxSessions` 截断，边扫边看预算。要更全就调大这几个值——
成本是每次扫描要多解压、多解析几份日志（本机实测冷缓存约 150–450 ms/会话）。

判定结果按 `(sessionId, updatedAt)` 缓存 10 分钟：日志没变结论就不会变，所以同一批
候选第二次扫描几乎全命中缓存、瞬时完成，**每次打开都会顺着上次的进度多扫一些**，
几次之后就覆盖全部候选。第一次打开在冷缓存下可能等满 `scanBudgetMs`。

面板在"没看全"时会明说：`会话太多：N 个候选里只看了最近的 M 个`。

## HTTP 路由

都在宿主的 webServer 上，`credentials: same-origin`，带跨站校验：

- `GET /dsh-session-restart/list` → `{ generatedAt, windowHours, truncated, candidates,
  considered, listed, archived, archivedFilterAvailable, interrupted, elapsedMs, config,
  items[], failures[] }`
  （`candidates` = 窗口内候选数（**已剔除归档**）；`considered` = 这次真的读了几份
  日志，被预算砍断时会小于 `candidates`；`listed` = 宿主报上来的会话总数；
  `archived` = 因为已归档（含已归档 subagent 血缘）被跳过的条数；
  `archivedFilterAvailable` = 归档集是否读到，false 时 `archived` 恒为 0）
- `POST /dsh-session-restart/restart` → body `{ sessionIds: string[], mode?, promptText?,
  clientTimeZone? }` → `{ results: [{ sessionId, ok, action, error?, code? }] }`

错误码：非 `GET`/`POST` → 405；跨站 → 403；body 超过 64 KiB → 413；`sessionIds`
不是数组 / 为空 / 超过 20 个 / JSON 坏 → 400；`mode` 不合法 → 400。
逐项失败仍是 HTTP 200，`results[].ok === false`：`session/not-found`、
`session/agent-busy`、`session/archived`。

## 已知边界

- **后台任务恢复不了**。关窗口时还在跑的 `job/*` 进程随宿主一起没了，本插件只恢复
  会话与对话，不会重跑那些命令。面板里那行「N 个工具调用结果未知（可能已执行）」
  就是提醒：重跑前先确认副作用。
- 「继续」是一条普通用户消息：模型重新读上下文再动手。它不会精确重放被打断的那
  一步。凭据缺失、模型不可用时，消息照样投递、回合照样开始，然后以 `error` 收尾
  ——这属于"已恢复"，插件不去掩盖它。
- 只有被继续/恢复过的会话才会离开清单（尾部变成 `completed` / `error`）。一直不管
  的旧会话会一直列着，受 `windowHours` / `maxSessions` 约束。
- 判定只看日志尾部，不看内存状态；`running: true` 是宿主给的当下事实，重启后为
  false，所以"关机时在跑"的会话才会被列为候选。
- **归档过滤读不到时是退化而非误判**：`workspaceRegistry` 缺席、或它的
  `archivedSessionIds` getter 抛错时，列表会包含归档会话（面板同时显示
  「归档过滤不可用」）。这是有意的：宁可列出来让人自己判断，也不能因为读不到
  归档集就把整块面板变成 500 或空列表。
- 归档状态按**请求**生效，不进扫描缓存：面板开着的时候归档/取消归档，下次刷新
  立刻就反映出来（缓存只记 `(sessionId, updatedAt)` 的判定结果）。

## 自测

```powershell
cd D:\WorkSpace\projects\dsh\plugins\dsh-session-restart
node selftest.mjs         # 宿主：判定/缓存/路由/错误码/超时/归档过滤 50 项
node client-selftest.mjs  # 客户端纯函数与词典 15 项
```

浏览器端到端（无头 Chrome，跑在沙盒实例上）：

```powershell
cd D:\WorkSpace\dsh-probes
node .cdp-sandbox.mjs 'http://127.0.0.1:<port>/?token=<boot-token>' 'D:\WorkSpace\_tmp\shots'
```

它会断言：按钮与全屏按钮同一行且在其右侧、红点数字、面板行数与默认全选、点「继续」
后每行出现 `✓ 已继续`、控制台无报错，并留三张截图。

## 安装位置

- 源码：`D:\WorkSpace\projects\dsh\plugins\dsh-session-restart\`（本目录）
- 部署副本：`C:\Users\cheng\.dsh\profiles\desktop\plugins\dsh-session-restart\`
- 启用行：`C:\Users\cheng\.dsh\profiles\desktop\cordis.patch.yml` 末尾的
  `- insert: [{ id: session-restart, name: ./plugins/dsh-session-restart/entry-v2.js, config: … }]`

### 为什么 patch 行的 name 是 `entry-v2.js` 而不是 `index.js`

loader 按 specifier 解析并 import 插件模块；改过的实现在**已经跑着的 dsh** 里不一定
生效，因为同一个 URL 可能直接命中模块缓存（`?query` 不改变缓存键）。所以本 profile
用版本化入口约定（与 `dsh-archived-sessions`、`dsh-ofm-compat` 同一套）：

- `entry-v2.js` — 当前实现。下次要改 → 复制成 `entry-v3.js`，把 patch 行的 `name`
  指过去（这样正在运行的 dsh 会 import 一个**新 URL**）。
- `index.js` — 包入口，只有一行 `export * from './entry-v2.js'`。
  `package.json` 的 `main`/`exports` 指着它，任何按包路径装载的用法都仍然可用。

改完源码要同步到部署副本：

```powershell
Copy-Item D:\WorkSpace\projects\dsh\plugins\dsh-session-restart\*.js `
  C:\Users\cheng\.dsh\profiles\desktop\plugins\dsh-session-restart\ -Force
```

`desktop` 这个 profile 的组合层是热重载的，改 `cordis.patch.yml` 后宿主半边会自己
重新挂载（本次验证时进程未重启、`/list` 已经返回 v2 的 `archived` 字段）。客户端
bundle 的 URL 带 `mtimeMs` 做 cache-busting，浏览器刷新一次就会拿到新 `client.js`。

