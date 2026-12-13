# dsh-auto-continue — 输出截断自动续推（工作箱动作行）

用户指令（2026-11-21）：「在工具箱增加一个工具：当 dsh 抛出"已达到输出 token 上限
回答被截断，已有输出保留在对话中。发送"继续"可让模型接着输出"时，若此工具启用
则自动续推对话」。

## 它做什么

模型一轮输出撞到请求级 maxTokens 被截断时，界面上会出现那条「已达到输出 token
上限…」提示，等人手打一句「继续」。本插件把这一步自动化：**若本会话的开关已拨开，
自动把「继续」（文本可配）作为一条普通用户消息投回该会话**，与人手发送完全同一条
链路（sessionController.prompt → agent.followup → inbox 持久入列 → 驱动自动开
新一轮）。对话转录里呈现为：截断提示 + 一条用户消息「继续」+ 模型接着输出——
不伪造任何系统事件。

## 文件与边界

| 文件 | 职责 |
|---|---|
| index.js | host 半边全部逻辑：session/event 监听、判定、注入、四条路由 |
| selftest.mjs | 离线纯逻辑自测（node selftest.mjs） |
| cordis.patch.yml | 装载行（id: auto-continue） |
| DESIGN.md | 设计书：信号链证据、决策记录、护栏与竞态分析 |

**边界**：只读会话事件、只经公开服务 sessionController.prompt 注入、只写自己的
$DSH_HOME/dsh-auto-continue/state.json。不碰 inbox 内部状态、不改宿主、不装/卸插件。
路由守卫与 inject-switch/admin-channel 同一套：仅本机回环 + 拒绝任何带
Origin / Sec-Fetch-Site 的请求（浏览器页面一律 403，只有工作箱 host 内 fetch 能调）。

## 护栏（任一不满足即跳过，绝不硬来）

1. **开关**：本会话 override > 全局默认（默认**关**，显式 opt-in）。
2. **子代理会话**默认跳过（origin === 'subagent'；菜单里可开）。
3. **goal 驱动轮**跳过：该轮唤醒消息 source.kind === 'goal' 时交给官方
   goal-round-driver（它对 max-tokens 的既定策略是 disarm，双写只会互相踩）。
4. **排队优先**：注入前 inbox 已有待处理输入则跳过——人正在输入/别的驱动者已入列。
   注入延迟 injectDelayMs（默认 400ms）也让人手抢跑者赢。
5. **连续预算**：每会话连续自动续推 ≤ maxContinues（默认 8）；任何非截断收尾
   （正常完成/中止/出错/被打断）自动清零。注入失败也计一次，杜绝失败风暴。
6. **去重**：自动注入用确定性 requestId auto-continue-<sid>-t<turn>，同轮重放被
   prompt 回执账本幂等吞掉；同轮只自动注入一次。
7. **拨开即接手**：开关拨开的瞬间若正停在截断尾巴上，立即补一发（显式手势，
   允许绕过预算）；菜单里也有「立即续推一次」按钮。

## 工作箱契约（本插件零前端代码）

行注册表在 dsh-workbench/index.js 的 ACTIONS（row id 'auto-continue'），属主四条路由：

    GET  /dsh-auto-continue/status?sessionId=… → { running, phase, note, hint, menu }
    POST /dsh-auto-continue/action             ← { sessionId, enabled }
    GET  /dsh-auto-continue/menu?sessionId=…    → { title, refreshMs, items:[…] }
    POST /dsh-auto-continue/menu               ← { sessionId, op, id, value }

二级菜单项：本会话启用（开关）、实况 note、立即续推一次 / 清零连续计数（按钮）、
新会话默认启用（开关）、子代理也续推（开关）、连续续推上限（下拉 1/2/4/8/16/32）、
续推文本（输入框）。每次 POST 回一整份新 spec，工作箱整块重绘。

## 安装（本机 desktop profile，2026-11-21 已完成）

1. 插件源码：D:\WorkSpace\projects\dsh\plugins\dsh-auto-continue\（pnpm link 目标）。
2. profile 依赖与层注册（C:\Users\cheng\.dsh\profiles\desktop\package.json）：
   dependencies 增加 "dsh-auto-continue": "link:D:/WorkSpace/projects/dsh/plugins/dsh-auto-continue"，
   dsh.profile.bundles 追加 "dsh-auto-continue"。
3. node_modules Junction：
   C:\Users\cheng\.dsh\profiles\desktop\node_modules\dsh-auto-continue
   → D:\WorkSpace\projects\dsh\plugins\dsh-auto-continue。
4. 工作箱行：dsh-workbench/index.js 的 ACTIONS 追加 auto-continue 条目（v15）；
   host-selftest.mjs 同步补了夹具与断言。
5. **重启 DSH 生效**（代码层改动不走热载；详见下「换代码纪律」）。

也可以用官方安装器替代 2-3 步：dsh plugin --profile desktop add
link:D:/WorkSpace/projects/dsh/plugins/dsh-auto-continue（GUI：设置→插件→安装）。config 覆盖
写在 profile cordis.patch.yml 的 {id: auto-continue, config: …} 行（整表替换语义，
未知键被 normalizeConfig 回退默认值）。

## 换代码纪律

- 改本插件 index.js：重启 DSH 生效（同 URL 的 ESM 缓存只在进程内有效）。
  要免重启可仿 workbench 的 entry-vN 换名法（patch 行 name 指到新 entry 文件）。
- 改 dsh-workbench/index.js（比如再调 ACTIONS）：重启；或按其 README 的
  remove → install 流程热换。
- 状态文件坏掉/想重置：删 $DSH_HOME/dsh-auto-continue/state.json 即可，全部回到默认。

## 卸载 / 回滚

1. 删 profile package.json 里的 dep 与 bundles 项（或 dsh plugin --profile desktop
   remove dsh-auto-continue）；删 node_modules Junction。
2. 删 dsh-workbench/index.js 里 v15 注释块那一条目（或用备份
   index.js.bak-before-autocontinue-20261121-120254 还原）。
3. 重启 DSH。备份清单：
   - dsh-workbench/index.js.bak-before-autocontinue-20261121-120254
   - dsh-workbench/host-selftest.mjs.bak-before-autocontinue-20261121-120254
   - profiles/desktop/package.json.bak-before-autocontinue-20261121-120254

## 自测

    node selftest.mjs                         # 本插件纯逻辑（34 项）
    node ..\dsh-workbench\host-selftest.mjs   # 工作箱夹具（43 项，含 auto-continue 8 项）
    # 路由（DSH 重启后，端口取 webServer.port）：
    curl.exe -s "http://127.0.0.1:<port>/dsh-auto-continue/status?sessionId=x"
    curl.exe -s "http://127.0.0.1:<port>/dsh-auto-continue/menu?sessionId=x"

实测记录（2026-11-21）：selftest 34/34 通过；workbench host-selftest 43/43 通过
（v15 后新增 8 项 auto-continue 断言）；workbench/index.js 与本插件在普通 node 下
动态导入形状校验均通过。

## 常见问题

- **为什么 goal 轮不自动续推？** goal-round-driver 对 max-tokens 的官方策略就是
  disarm（停），自动续推会跟它抢方向盘。goal 轮截断请人工处理或调大 maxTokens。
- **为什么子代理默认不续推？** 子代理被截断通常意味着任务太大，续推决定权在父
  会话；菜单里可打开。
- **连续上限到了怎么办？** 每次截断都会让计数 +1，任何一轮正常收尾就清零。
  卡在上限时菜单里有「清零连续计数」；更常见的是模型配置的 maxTokens 太小，
  建议在模型设置里调大。
- **重启前拔掉的截断尾巴？** 重启后打开该会话，拨一下开关（或菜单里点
  「立即续推一次」）即可接上；插件不做启动期自动补单（避免意外续推陈旧会话）。