# dsh-inject-switch — 上下文注入开关（工作箱二级菜单）

用户指令（2026-11-13）：「你把开关放工具箱里，做成 UI」。

## 它解决什么

`dsh-unbound`（内部命名空间 `dsh-purge`）的注入发生在**运行时**：
`ctx.on("system-prompt/assemble")` → `rewriteLiveAssembly()` 把
`$DSH_HOME/prompt-inject.md` 的全文挂到 system prompt 头部。这件事与那 83 条宿主
代码补丁**无关**，所以宿主没解包（`0/83 applied`）时它照样生效——上一轮审计里
"装了个寂寞"的错觉就来自这里：看不见的那半活着，看得见的那半没打。

它原来只有 CLI 入口（`/purge edit` 改文件、`/rules` 改规则库），没有 UI。本插件把
四个旋钮搬进工作箱，并说明哪个是即时生效、哪个不归它管。

## 四个旋钮（真值归属）

| 旋钮 | 真值文件 | 谁写 | 生效 |
|---|---|---|---|
| 注入开关 | `$DSH_HOME/prompt-inject.md` | 本插件 | 下一轮请求（运行时装配） |
| baseline 策略 | `$DSH_HOME/dsh-purge/workspace-policy.json` | 本插件 | 下一轮请求 |
| cwd 勾选 | `$DSH_HOME/dsh-purge/cwd-selections.json` | 本插件 | 下一轮请求 |
| 代码补丁层 | `app.asar` 解包目录 | **不归本插件** | 要点「应用」并重启 |

### 关 = 写一行占位注释，不是清空

`isKeepableUserOverride("")` 返回 `false`，而 `syncPromptInjectOnDiskSync` 见到
`diskNorm("") !== bundledNorm` 就会把内置默认**写回来**——所以"清空文件"关不掉注入，
只会在下次启动复活。正确做法是写一段**非空、不等于内置默认、不含
`PLUGIN_DEFAULT_MARKS`** 的文本；本插件用：

```
<!-- dsh-inject-switch: off — 注入已由工作箱关闭，正文保存在 dsh-inject-switch/state.json -->
```

关的时候先把原正文整份存进 `$DSH_HOME/dsh-inject-switch/state.json` 的 `body`，
拨回开时原样写回，字节级不丢。

## 契约（工作箱侧）

工作箱不认识本插件的语义，只按通用件渲染（`dsh-workbench` v4 的二级菜单）：

```
GET  /dsh-inject-switch/status?sessionId=…  → { running, phase, note, hint, menu }
POST /dsh-inject-switch/action              ← { sessionId, enabled }
GET  /dsh-inject-switch/menu?sessionId=…    → { title, refreshMs, items:[…] }
POST /dsh-inject-switch/menu                ← { sessionId, op, id, value, to, index }
```

`items[].kind ∈ heading | note | switch | select | text | rows | form | buttons`。
开关与下拉上送 `{op:'set', id, value}`；行内按钮上送 `{op, index, to}`。
每次 POST 都回一整份**新 spec**，工作箱整块重绘。

工作箱那边的一行在 `dsh-workbench/index.js` 的 `ACTIONS`（row id `inject-switch`），
入口文件 `entry-v11.js`（`?v=wb-13`）。改任一边都要 remove → install 才换得动代码。

## 安全边界

- 三个路由都过同一套守卫：**只收本机回环**，且**拒绝任何带 `Origin` /
  `Sec-Fetch-Site` 的请求**——浏览器页面（含 DNS rebinding）一律 403；工作箱在
  host 进程内 `fetch`，不带这两个头，照常可调。
- 只写上面那三个文件 + 自己的 `state.json`；**不写** `cordis.patch.yml`、不碰
  `app.asar`、不装/卸任何插件。
- 想彻底关掉注入（连 `enabled` 一起），那是改 `profiles/desktop/cordis.patch.yml`
  的 `dsh-purge.config.enabled: false` 并重启——**不在这个 UI 里**，因为它要重启，
  而这套 UI 的卖点是"拨了就生效"。

## 自测

```powershell
node --check D:\WorkSpace\projects\dsh\plugins\dsh-inject-switch\index.js
# 路由（需 DSH 正在跑，端口取 webServer.port，常见 43120 / 6591）
curl.exe -s "http://127.0.0.1:43120/dsh-inject-switch/status?sessionId=x"
curl.exe -s "http://127.0.0.1:43120/dsh-inject-switch/menu?sessionId=x"
```
