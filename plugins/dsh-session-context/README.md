# dsh-session-context

会话级上下文窗口覆写。三个落点、一份「会话 + 模型」记录：

1. **输入栏（只读显示，仅在有覆盖时出现）**：选过挡位后，模型控件里 `Max` 的右边紧跟那个值（`500K`）；
   「跟随模型」时这里**什么都不显示**，恢复原样。它**不是**新控件：宽度/字号/颜色全部来自核心自己的
   `.triggerEffort`（就是 `Max` 那个 span），`pointer-events: none`，点上去等于点模型控件（照常开菜单）。
   核心没有这个位置的插槽（`conversation.input.model.label` 在 `Max` **左边**），所以这一段是「在触发按钮内部、
   effort span 之后就地接一个 span，并克隆它的 class」，再用 MutationObserver 在 React 重渲染后复位、
   且每次渲染都收敛成「有且仅有一个」。

推理强度那一格**下面再一格**「会话上下文」，与「模型」「推理强度」逐值对齐
（34px / `padding: 0 8px` / `gap: 6px` / 13px·20px / 值色 `--dsw-alias-label-tertiary` / 12px 箭头）。
点一下就地展开挡位，**展开出来的行用的是核心自己的 `.option` 语汇**：`min-height: 34px`、
`padding: 5px 7px`、无边框、左侧 14px 勾选位（`--dsw-alias-label-primary`）、hover 用
`--dsw-alias-interactive-bg-hover`——不是 12px 描边胶囊那种外来样式，也不是独立分区。

```
输入栏（触发按钮内部，从左到右）：

  [⌄] DeepSeek V4.1 Flash 1017   Max   500K   ▾   ← 仅当选了具体挡位
                                  ↑      ↑      ↑
                              核心 effort  本插件（同款字）  菜单箭头

，点击它以后：

  模型        DeepSeek-V4.1-Flash   ▸
  推理强度    中                    ▸
  会话上下文  500K                  ▸   ← 就在这两个选项下面，点一下就地展开
    ✓ 跟随模型                        ← 核心 .option 行语汇
      200K
    ✓ 500K
      1M
```

- 覆盖只对**当前会话 + 当前模型**生效（`sessionId` 与 `provider`/`model` 三者精确匹配）。
- 子代理（含 `dsh-subagent` / 任何插件派生的子代理）**不受影响**：它们是另一个会话 id。
- 换模型 → 旧记录自动失效（格子里写「模型已切换」）；换回来 → 自动重新生效。
- 想看「现在到底有没有覆盖」：菜单里那一格的值就是答案（跟随模型 / 200K / 500K / 1M）。
- **浏览器拿不到模型路由时也不会报错**（0.2.3）：新会话、刚打开的冷会话、页面刚加载时
  `modelSelection` 投影还是 `{lastUsed:null,next:null}`，此时浏览器**不再**把空 `provider` 发上来；
  宿主按「实时 Agent → 已载入 Session 的投影 → `sessionQuery` 预备的冷会话」自己解析路由。
  只有 `sessionQuery` 明确回 `SESSION_QUERY_SESSION_NOT_FOUND` 才 `404`；超时 / 日志损坏 / 读盘失败 /
  组合里没有查询服务都只说明「现在读不到」，一律按「路由未知」继续写（旧版这里会回 `400 provider 非法`）。
- 会话里**还没有任何模型记录**时（真·新会话），记录先按「未定路由」保存，菜单 tooltip 标「未定路由」；
  这个会话**自身**第一次真实调用模型时由宿主**钉死**到那条路由并落盘（辅助 LLM 调用——标题/翻译等用别的模型的
  请求——既不套用也不钉死，否则记录会被永久钉到错误模型上），之后回到「换模型即失效」的常规语义。
  万一那一次没钉上（例如那一刻 `agents.get()` 读不到会话），下一次 `GET /state` 会在解析出会话路由时**自愈钉死**。
- 路由**未知**时菜单不替用户断言：记录还在就照常显示它的值（tooltip 说明「现在拿不到路由」），
  输入栏那段也不抹掉；只有「路由已知且对不上」才写「模型已切换」并清掉后缀。
- 保存时如果没能绑定路由（未定路由 / 会话状态读不出来），菜单**不会**自动收起，而是把原因直接写在挡位下面一行。

### 尺寸都是内联的，并且**实测与核心逐值相等**

外观全部写在 `style` 上，注入的 `<style>` 只提供 `:focus-visible` 焦点环。这样样式注入被拦、被 CSP 挡、
或时序错位都不会掉字体尺寸。

插件的 `/diagnostics` 路由收浏览器回传的自检回执：它用**隐藏探针**在 `body` 里按核心样式表的哈希类名
（`_xxxx_cell` / `_xxxx_option`）与插件自己的内联样式各造一个离屏节点，量 `getComputedStyle` 后立刻移除；
再顺带量输入栏里的真实节点（触发按钮、它里面的 `Max`、以及本插件那一段）。当前实测（深色主题，DPR 1.5）：

| 属性 | 菜单格 · 核心 `.cell` | 菜单格 · 本插件 | 展开行 · 核心 `.option` | 展开行 · 本插件 |
| --- | --- | --- | --- | --- |
| font-size | 13px | 13px | 13.3333px | 13.3333px |
| line-height | 20px | 20px | normal | normal |
| font-weight | 400 | 400 | 400 | 400 |
| height | 34px | 34px | 34px | 34px |
| padding | `0 8px` | `0 8px` | `5px 7px` | `5px 7px` |
| gap | 6px | 6px | 6px | 6px |
| border-radius | 12px | 12px | 12px | 12px |

输入栏那一段的实测（同一份回执里量的真实节点）：

| 属性 | 核心 `Max`（`.triggerEffort`） | 本插件后缀 |
| --- | --- | --- |
| class | `_9r0rkG_triggerEffort` | `_9r0rkG_triggerEffort`（克隆，逐字相同） |
| font-size / line-height | 13px / 20px | 13px / 20px |
| color | `rgb(129, 133, 140)` | `rgb(129, 133, 140)` |
| 高度 / 盒 | 20px / 29×20 | 20px / 29×20 |
| 在触发按钮里的位置 | 第 3 个子节点 | 紧随其后（第 4 个），chevron 之前 |
| 节点数 | — | 恒为 1（重复渲染不堆叠） |

三个坑值得记下来：

- 核心 `.option` **没有**设 `font-size`，它落到 UA 按钮默认的 **13.3333px**；所以本插件也不许用 `font: inherit`
  （那会变成 body 的 16px，比核心大半号），只写 `font-family: inherit`。
- 探针不能用 `Object.assign(node.style, …)` 直接抄样式对象：CSSOM 不认裸数字（`height: 34` 会被丢掉），
  要先序列化成 `34px` 再写 —— 这条同样是「量出来不一样」的假阳性来源。
- 往 React 管的节点里插外来 DOM 必须**幂等**：先按标记属性把所有旧节点收敛成一个再定位，
  否则每次重渲染都可能多出一个（自测里的假 DOM 一开始没实现「移动语义」的 `insertBefore`，
  正好把这个问题放大成 2 个节点）。

## 它到底改了什么

改的是**本机对「这个模型能装多少上下文」的认知**，不是供应商的真实上限：

| 会跟着变 | 位置 |
| --- | --- |
| 上下文占用率百分比、token-meter 统计 | `request/context` 事件（agent-loop 写） |
| 自动压缩阈值 | `dsh-compaction-basic` 读 `llm.resolveModelInfo()` |
| 其它第三方压缩/预算实现 | 同上，凡读 `contextWindow` 的地方 |

**不会**改变发往供应商的报文（`modelInfo.context` 不进 HTTP payload），所以挡位设到模型真实能力之上时，
请求仍可能被供应商侧拒绝——本插件的作用是「让它先别压缩 / 让它早点压缩」，而不是「扩容」。

## 实现

宿主半边在 `llm` 服务的**实例自有属性**上打补丁（不改 prototype，不 import 任何 `@deepseek-ai/dsh-llm`，
因此不会撞上插件自己 `node_modules` 里的第二份副本）：

1. 首选 `normalizeModelInfo` —— `resolveModelInfo` 与 `prepareCall` 的共同收敛点，一处补丁两个消费方都正确；
2. 该方法不存在（版本改名/被裁剪）时退回 `resolveModelInfo` + `prepareCall` 双公共方法；
3. 两者都没有时**什么都不做**，`ctx.logger.warn` 一条明确告警，并在 `/dsh-session-context/state` 里把
   `patchMode` 报成 `none`，让界面能看见「本版本不支持」而不是静默无效。

细节：

- 会话归属靠 `agents.currentInitiator()`（AsyncLocalStorage）；**取不到发起会话就一律不覆盖**（fail-closed），
  所以 HTTP 请求、维护任务、`/compact` 这类无归属调用都不受影响。
- `PreparedLlmCall` 与其 `context` 都是深冻结的，包装器只做「读出来 → 重建 → 重新冻结」，不原地改。
- 补丁记录挂在 `Symbol.for('dsh-session-context/patch')` 上，HMR 重入时后来的 fiber **只接管状态盒、不重复包装**；
  卸载只把盒子置空，包装器退化成直通（实测：卸载后立即回到适配器真值）。
- 任何异常都退回「不覆盖」，绝不把错误带进模型调用链。

## 挡位

三层来源，后者覆盖前者：

1. `cordis.patch.yml` 的 `config.tiers`（出厂 200K / 500K / 1M，可写数字或 `"200K"`/`"1M"`）；
2. `$DSH_HOME/dsh-session-context/settings.json`（设置页保存的那份，存在就以它为准）；
3. 设置页「会话上下文」里现编辑（每行一个，支持 `200K` / `1.5M` / `200000`；非法行丢弃、重复去重、升序、最多 12 个）。

解析规则在 `logic.js`（纯函数、零依赖）：`parseTokens` / `formatTokens` / `normalizeTiers`；
框架外的调用方（含自测）可以直接 `import { … } from './logic.js'`。

## HTTP 接口

全部同源校验（无 `Origin` 放行、`Origin: null` 拒绝、其余必须同 host）；插件路由不鉴权，所以只读是 GET、写入是 POST。

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/dsh-session-context/state?sessionId=…&adapter=1` | 挡位、本会话记录、**宿主解析出的会话路由 `route`**、`warning`、适配器真值、命中统计 |
| POST | `/dsh-session-context/session` | `{sessionId, tokens, provider?, model?, label?}` 写入；`{sessionId, op:'clear'}`、`tokens:null` 或**缺 `tokens`** 清除 |
| GET | `/dsh-session-context/settings` | 当前挡位 + 出厂挡位 + 文件路径 |
| POST | `/dsh-session-context/settings` | `{tiers:[…]}` 归一化保存；`{op:'reset'}` 恢复 200K/500K/1M |
| GET/POST | `/dsh-session-context/diagnostics` | 浏览器半边回传的计算样式自检回执（只驻留最近 20 条，不落盘） |

写入语义的几条边界（都有自测覆盖）：

- `provider`/`model` 是**成对**的可选项：**要么都给、要么都不给**。两者都空时由宿主解析；
  只给一半会被 `normalizeOverrideRecord` 拒（`provider 非法` / `model 非法`）——v0.2.3 起的浏览器不会发半条路由，
  这条只对第三方/旧客户端生效。空的 `provider:""` + `model:""`（缓存里的旧 bundle）按「没给」处理。
- `tokens` 接受 `contextWindow` 别名；**缺 `tokens` 等同清除**（不是「保持原值」）。
- 路由解析不出来时回包带 `warning`（例如「会话状态暂时读不出来（会话日志读取超时）」），记录仍是「未定路由」；
  浏览器收到非空 `warning` 时**不收起菜单**，把它显示在挡位下面一行（只放 tooltip 等于没告诉用户）。
- `route` 只对**已载入/已准备**的会话有值；冷会话的冷读只发生在 POST 写入路径（GET 不做冷读，避免打开菜单就翻日志）。
  冷读除了 `AbortSignal.timeout(4s)`（协作式取消）之外还有一道 4.5s 的**硬上限**，持久层不理会 signal 也不会挂住点击。
- 回包**不再**顺带探测适配器真值（那是最多 2.5s 的适配器往返）：需要它时用 `GET /state?adapter=1`。

`state.stats.lastApplied` / `lastPin` 是审计字段：最近一次真正命中的 `{sessionId, provider, model, contextWindow, at}`，
以及最近一次把「未定路由」记录钉死到真实路由的时刻。
想看「子代理有没有被影响」，就在父会话里设一次覆盖、派一个子代理干活，然后确认 `lastApplied.sessionId` 始终是父会话。

## 数据文件

```
$DSH_HOME/dsh-session-context/settings.json   { version, tiers:[{tokens,label}], updatedAt }
$DSH_HOME/dsh-session-context/sessions.json   { version, overrides:{<sessionId>:{provider,model,contextWindow,tokens,label,at}}, updatedAt }
```

`provider`/`model` 同时为空串表示「未定路由」（会话还没有模型记录），钉死时会把这两段写实、并把 `at` 刷成钉死时刻。
`at` 同时是展示时间与 30 天过期的基准：每次命中（真正套用了覆盖）也会在超过 12h 时刷新它，
所以天天在用的记录不会因为「创建得早」被清掉（代价是 `at` 不再等于用户最初设置的时间）。

原子写（tmp → rename，Windows 上 `EPERM` 换名重试一次；写集合用无原型对象，`__proto__` 这类 sessionId 也不会丢条）；
解析失败不抛、按字段丢弃；超过 30 天的会话记录在载入时丢弃。落盘失败只降级为内存态并告警，不影响覆写生效。
钉死/刷新发生在模型调用热路径上，因此只标脏、下一拍（`setImmediate`）再整表落盘，不在同步准备阶段做 IO；
fiber 卸载时会撤掉未执行的那一拍并停写，免得新 fiber 载入的旧值被尾写反向抹掉。

## 安装

`dsh.profile.bundles` 里加一行即可（`package.json` 的 `dsh.bundle.patch` 会把 `cordis.patch.yml` 插进组合）：

```jsonc
// $DSH_HOME/profiles/<profile>/package.json
"dependencies": { "dsh-session-context": "link:D:/WorkSpace/projects/dsh/plugins/dsh-session-context" },
"dsh": { "profile": { "bundles": [ "…", "dsh-session-context" ] } }
```

`node_modules/<name>` 是 Junction（`link:` 依赖的本来形态）。HMR 监听 `dsh.profile.bundles` 变化，
所以改完不必重启 DSH：下一次重新组合就会把它装进来；此后**磁盘上文件有变化**的已链接包也会在同一次
重新组合里被替换（改 profile patch / bundles / 用插件管理器触发即可）。

浏览器半边由 `package.json` 的 `dsh.client` 声明（`platform: web` + `exports["./client"]`），
注册三处：`conversation.input.model.options`（菜单格，交互面）、`conversation.input.right`（**不渲染任何元素**的镜像，
只把「当前有效长度」推给触发按钮里那段 DOM）、`settings.section`（设置页）；
样式全部走主题变量（`--dsw-radius-*`、`--dsw-alias-label-*`、`--dsw-alias-interactive-bg-hover`），
随浅/深色自动跟随，一条 `data-plugin` 标记的 `<style>` 在 `apply` 里注入、卸载即摘（只含焦点环）。
`client.js` 只 `require('react')`——客户端模块图的 seed 词里最稳的一个。

## 自测

```
node selftest-host.mjs      # 41 项：纯逻辑 / 补丁 / 子代理隔离 / 路由 / 同源 / 落盘 / HMR 接管与重装 / 回退链 / 会话路由解析（三条来源 + 未定路由 + 只钉会话自身路由 + 辅助调用不套用 + not-found 与各种读失败分流 + 自愈 + 延时落盘与卸载取消 + at 刷新 + 老客户端兼容）
node selftest-client.mjs    # 31 项：bundle 契约 / 三处注册 / 样式注入 / 菜单格展开与选挡 / 失效提示 / 路由未知时不发空 provider / 未定路由显示 / 路由未知不误报「已切换」/ 未定路由按生效处理 / 带 warning 时不静默 / 新会话置灰 / 触发按钮后缀 / 失败上报 / 锁定 / 设置页读写
```

宿主测用一个复刻 `LlmRuntime` 结构的假 llm（`resolveModelInfo` 与 `prepareCall` 都收敛到 `normalizeModelInfo`）
加假 `ctx` / 假 `webServer`，再加一个假「会话世界」——同时提供 `agents.get` / `sessions.get` /
`sessionProjections.snapshot` / `sessionQuery.inspectSession` 四个来源（含 `SESSION_QUERY_*` 错误码），
用来逐条验证路由解析与钉死逻辑；不起 DSH。客户端测用一次性渲染的最小 React 垫片加假 `fetch`。

> 假 agents 没有 AsyncLocalStorage：`GET /state?adapter=1` 那条用例会手动摘掉 initiator，
> 以复刻「探测跑在 HTTP 处理器上下文、本来就没有 initiator」的真实语义。

## 已知限制

- `normalizeModelInfo` 是 TS 私有方法（产物里名字保留）。它若在将来版本里改名，本插件自动退到公共双方法，
  行为不变；两条路都断时会有告警 + `patchMode: none`，不会静默失效。
- 覆盖按「会话 + 模型」记账，不随模型离开/回归自动迁移；同一个会话里换了 provider 也会失效（这是刻意的）。
- 手工 `/compact` 走 `runMaintenance`（无 initiator 边界），此时不套用覆盖；但那条路径本来也不读 `contextWindow`。
- 会话记录按 30 天过期；挡位本身不过期。
- 输入栏那一段依赖核心的 `triggerEffort` 类名做「同款字」锚点。核心若改名，插件退化为「取触发按钮里最后一个 span」，
  字号仍随按钮继承，但颜色可能从 caption 变成 label-secondary；`/diagnostics` 的 `triggerSuffixClass.sameClassAsEffort` 会变成 false，可据此发现。
  这一段也不进键盘导航与无障碍树（`pointer-events: none`、无 `role`），只是显示。
- 「未定路由」记录只对**这个会话自己的路由**生效（读不出会话路由时才退化成「任何一个」），并在会话自身第一次调用时钉死；
  万一那一刻读不到会话路由，`GET /state` 会自愈钉死。仍存的窗口：在新会话里先设 1M、再去选一个只支持 128K 的模型，
  那一次请求会按 1M 记账（因为会话记录的那条路由确实是那个模型，插件无法预知它的真实上限），可能被供应商拒。
  设完随手确认菜单里显示的是不是你要的模型。
- 冷会话的 4s 上限是**协作式取消**（`AbortSignal.timeout` + 持久层的检查点），另加一道 4.5s 硬上限；超时只影响
  「能不能自动解析出路由」，不会挡住写入（记录会落成「未定路由」，并给出可见提示）。
- `GET /state` 不做冷读，所以冷会话的 `route` 恒为 `null`；此时界面按「路由未知」显示记录值，等投影到达后自愈。
- `/state` 的 `route` 与 `dataDir` 对**任意 sessionId** 可读（插件路由不鉴权，只做同源校验）。它不比会话列表多泄露信息，
  但同源页面脚本与本地进程都能枚举——要收紧的话应给路由加鉴权，而不是只藏字段。

## 变更

### 0.2.5

第二轮评审（含变异测试：把 0.2.4 的五个分支逐个改回旧行为，36/29 全绿却抓不到）之后的补强，
`codeVersion` → 6、`CLIENT_REV` → 10：

- **「未定路由」不套用到非本会话的调用**：`resolveWindow` 先读会话自身路由，读得到且与本次调用不一致就既不套用也不钉死
  （0.2.4 只挡住了钉死，标题/翻译类辅助调用仍会拿到挡位窗口）。
- **自愈**：`buildState` 解析出会话路由而记录还是未定路由时，顺手钉死（否则那一刻读不到 `agent.model.current()` 的记录会永久 wildcard）。
- **可见提示**：保存时回包带 `warning`（未定路由 / 读不出来 + 原因）时，菜单保持展开并把这句话写在挡位下面；
  不再只塞进 tooltip（tooltip 下一次 `GET /state` 就没了）。
- **延时落盘收口**：`persistLater` 在 fiber 卸载时撤掉未执行的那一拍并停写（此前旧 fiber 的尾写会把新 fiber 从磁盘载入的旧值反向抹掉）；
  写集合改用无原型对象，`__proto__` 一类 sessionId 不会丢条。
- **`at` 真的会随使用刷新**：命中时超过 12h 刷新一次（0.2.4 只在钉死那一次刷新，README 的说法当时不成立）。
- **冷读硬上限**：`AbortSignal.timeout(4s)` 之外再加 4.5s `Promise.race`，持久层不理会 signal 也不会挂住点击。
- **原因分层**：`routeOfSession` 区分「真的没有记录」与「投影服务缺失 / 读取抛错 / 半条路由」，
  前者提示「还没有模型记录」，后者提示「读不出来（原因）」。

### 0.2.4

独立评审（对抗性代码审查 + DSH API 核对 + 文档一致性 + 独立跑测）之后的三处硬化，`codeVersion` → 5、`CLIENT_REV` → 9：

- **404 只在真 not-found 时回**：`sessionQuery` 的 `SESSION_QUERY_ABORTED` / `..._CORRUPT_SESSION` /
  `..._PERSISTENCE_FAILED` / 组合里没有查询服务，都只说明「现在读不到」，不再冒充「会话已删除」；
  这些情况照常写「未定路由」记录，并在回包 `warning` 里写明原因。
- **钉死只认会话自身路由**：`resolveWindow` 里先读 `agent.model.current()`，只有与本次调用的 `provider/model` 一致才钉死。
  否则一次标题/翻译类辅助调用（用别的模型）就会把记录永久钉到错误模型上——那比「永久未定路由」更糟。
- **三态显示**：路由未知时不再显示「模型已切换」，也不再抹掉输入栏后缀（那等于替用户断言）；只有「路由已知且对不上」才算失效。
  钉死改为标脏 + 下一拍落盘（不在模型调用热路径里做同步整表写）；`at` 在钉死时刷新，避免常用的记录因「创建得早」过 30 天被清掉。

### 0.2.3

修 `400 {"error":"provider 非法"}`：在模型菜单点「会话上下文」挡位时，浏览器读的是
`useProjection('modelSelection')`；新会话、刚打开的冷会话、页面刚加载（投影还没到）这三种情况下它是
`{lastUsed: null, next: null}`，旧代码仍把 `provider: ''` 发上来，宿主 `normalizeOverrideRecord`
直接判「provider 非法」——用户看到的就是这一句，而且看不出跟「模型还没定」有关。

- 浏览器：路由未知时**不发** `provider`/`model`（只发 `{sessionId, tokens}`）；`activeOverride`
  在自家路由未知时退回宿主 `/state` 里解析出的 `route`；`CLIENT_REV` → 8。
- 宿主：新增 `resolveSessionRoute()`，按「实时 `agents.get(id).model.current()` → 已载入
  `sessions.get(id)` + `sessionProjections.snapshot(session,['modelSelection'])` →
  `sessionQuery.inspectSession()`（冷会话，4s 超时）」解析；只有明确 not-found 才 `404`。
- 都读到了但会话里没有任何模型记录 → 存「未定路由」记录（`provider:'' / model:''`），
  会话自身第一次真实调用命中时钉死到实际路由并落盘（`logic.isUnpinned` / `matchOverride` 的 wildcard 分支）。
- 宿主 `buildState` 多返回 `route`（解析出的当前路由，供浏览器兜底比对）与 `warning`；`codeVersion` → 4。
- 新会话（没有 session id）挡位置灰但仍从 `/state` 取到列表照常显示，tooltip 写明「先在这个会话里发一条消息」。
