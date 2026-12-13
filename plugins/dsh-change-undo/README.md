# dsh-change-undo — 会话结尾改动总结处的一键撤销

在 DSH 网页端「本轮改动文件卡片」正下方加一条撤销条：一键把这一轮改过的文件恢复成
本轮开始前的内容。新建的文件被删掉，被删的文件被重建，覆盖前先把当前内容整份备份。

## 界面

- **干净的一轮**（有副本、之后没人再改）：按钮本身即撤销，点一下立刻还原。
- **有冲突 / 无法撤销**：自动展开清单，逐文件勾选。冲突文件标「之后被改过」，
  必须点「覆盖并撤销」才动；没有撤销来源的文件标「无法撤销」，永远不会被猜着改。
- **撤销之后**：显示「已还原 N 个文件」，右边一个「撤销此操作」把人带回撤销前，
  「详情」里给出备份目录。
- **多轮会话**：清单底部可切到「整个会话」，把本会话所有已记录的轮次一起还原。

## 撤销的来源（为什么敢点）

1. **文件工具改动**：`fs/write-intent`、`fs/edit-intent`、`fs/delete-intent` 三个
   接缝上，在真正写盘之前把整份原件按 SHA-256 存进本插件的 blob 库（每次改动每个
   路径只存第一份）。这与内置 `workspace-changes` 采的是同一个接缝，所以只要是文件
   工具动过的文件（`write` / `edit` / `apply_patch` / `str_replace_editor`，含
   `run_code` 里嵌套调用的那些），就一定有还原来源。
2. **轮末指纹**：`turn/end` 时给报表里每个文件记一份内容哈希，用来判断「这一轮之后
   是不是又有人改过」。
3. **git 兜底**：仓库内且**轮首 tracked 文件干净**（`git status --porcelain -uno` 为空）
   时，报表里没被文件工具碰过的文件直接取 `HEAD` 的内容还原——shell 命令造成的改动
   也能撤。仓库不干净时不用 HEAD（那会把用户没提交的改动一起抹掉），只撤有副本的文件。

没有来源的路径只会被列出来，不会删、不会写。

## 路由

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/dsh-change-undo/status?sessionId=&seq=[&scope=turn\|session]` | 本轮/本会话的撤销计划：文件、行数、每个文件的状态（ready/conflict/unrevertible/noop） |
| POST | `/dsh-change-undo/undo` | `{sessionId, seq, scope?, paths?, force?}`：执行还原，先备份，逐文件返回结果 |
| POST | `/dsh-change-undo/redo` | `{sessionId, actionId}`：把上一次撤销原样撤回 |
| GET | `/dsh-change-undo/debug` | 已记录会话/轮次，以及客户端行是否进了 boot 图（`client.present`） |
| GET | `/dsh-change-undo/health` | 存活与版本 |

`seq` 是 `workspace/changes` 事件的序号（不是 turn 号）。POST 只接受同源请求
（`Origin` 与 `Host` 不一致即 403）。

## 配置（`cordis.patch.yml` 里的 `config`，全部可选）

| 字段 | 默认 | 含义 |
|---|---|---|
| `maxFileBytes` | 2097152 | 多大的文件才在改动前复制；更大的列为 oversized、不给撤销 |
| `maxFiles` | 500 | 一次撤销最多碰多少文件 |
| `gitTimeoutMs` | 15000 | 单条 git 命令的超时 |
| `gitHead` | true | 是否用 HEAD 兜底（关掉就只撤文件工具改动） |
| `retentionDays` | 14 | 已释放会话的存储保留天数 |

## 存储

`${DSH_HOME}/dsh-change-undo/sessions/<session-slug>/`

- `blobs/<xx>/<sha256>`：改动前的原件（内容寻址，同内容只存一份）
- `trash/<时间戳>/`：每次撤销覆盖前的当前内容，撤销错了可以从这里手工捞

会话释放（关闭/退出）时整目录删除；启动时按 `retentionDays` 清掉旧目录。

## 往期轮次：按内置对比反推

插件装好之前（或宿主重启过、但会话仍活在本进程里）的轮次，只要内置的改动摘要还在内存里，
撤销条**照样会出现**，数据来自 `workspaceChanges.diff()` 的逐 hunk 反推：

- 逐行核对「该轮的 new 侧」与文件当前内容，只有完全一致才写入；不一致就拒绝并报
  `comparison-mismatch`，绝不猜；
- 二进制、超大、没有对比的文件仍然标「无法撤销」；
- 反推不保留「末尾没有换行」这种差异（按 LF 补齐），其余字节原样；
- 这类条目**不预选**任何文件，必须手动勾选后再确认。

**硬边界**：宿主重启后内置摘要就没了，反推没有原料；那时只有本插件自己记录过（落盘）的
轮次可撤。插件安装之前的会话若宿主也重启过，就真的无法还原——系统里从来不存在那份原文。

## 撤不了的轮次会说明原因

会话**最新的一轮**如果连反推都不成立，条会以一行说明出现（「本轮改动无法撤销」＋原因），
不会静默消失。

## 已知边界

- **非 git 仓库里的 shell 改动不可撤**：只被 shell 命令改过、文件工具没碰过，就没有
  副本。卡片里会列出它们并标「无法撤销」，不会假装撤掉。
- **宿主重启后旧轮次无记录**：与内置改动卡片一致——内置的摘要也只在会话存活期间提供。
- **中途装载的那一轮不提供撤销**：插件在某轮进行中装上时，第一次工具调用会开一个
  「未编号」轮次记录，等该轮的 `workspace/changes` / `turn/end` 到达时认领轮号；这
  一轮被标成 `partial`（装好之前的改动没有副本），撤销条不显示，从下一轮起才完整。
  这样不会出现「按了撤销、一半文件没动」的情况。
- **不经过 DSH 沙箱**：还原用进程自己的文件系统写入（与内置插件读文件同一层次）；
  作用范围只有本轮报表过的路径。
- **客户端改动要刷新页面**：host 改动由 HMR 重挂；`client.js` 是构建产物，刷新页面才换。
- 撤销不会改动会话日志：卡片与对话内容都不变，只有磁盘上的文件变。

## 部署

- 源：`D:\WorkSpace\projects\dsh\plugins\dsh-change-undo`
- 部署副本：`%DSH_HOME%\profiles\desktop\plugins\dsh-change-undo`（profile 相对路径行，
  与 `dsh-usage-stats` 等本机插件同一挂法）
- profile 条目：`profiles/desktop/cordis.patch.yml` 末尾

  ```yaml
  - insert:
      - id: change-undo
        name: ./plugins/dsh-change-undo/index.js
        config:
          maxFileBytes: 2097152
          gitHead: true
  ```

- 同步：`pwsh deploy.ps1`（复制 + 触发 profile 重新组合 + 等 health 200）
- 走 `link:` 依赖装的话（`dsh plugin add`），要先删掉 profile patch 里这段，否则
  `id: change-undo` 会重复声明。

## 自测

```powershell
node selftest\engine-selftest.mjs            # 10 项：捕获/计划/执行/冲突/重做/二进制/超大/会话聚合
node selftest\client-selftest.mjs            #  9 项：注册、词典、轮次数据、四种界面状态、按钮行为
node selftest\host-integration-selftest.mjs  #  6 项：事件接缝 → 路由 → 真文件还原（含中途装载、跨源拒绝）
```

三项全绿再同步。UI 侧只能在真浏览器里看，但上面第 2 项已经用桩 React 把四种状态渲染过。

## 排错

1. `GET /dsh-change-undo/health` 不是 200 → host 半边没装上：看 `cordis.patch.yml` 的条目与
   DSH 日志；profile 是 Electron 独占的，`dsh --profile desktop --dump-config` 会被拒绝，
   别用它排查。
2. health 正常但页面没有撤销条 → 刷新页面（Ctrl+R），再看 `/dsh-change-undo/debug` 的
   `client.present` 是否为 true。
3. 有撤销条但显示「无法撤销」→ 该轮改动发生在插件装好之前，或来自 shell 且不在干净的
   git 仓库里。
4. 撤销后卡片上的 +/- 行数还是旧的 → 那是内置卡片自己缓存的上轮对比，刷新即恢复；
   磁盘上的文件已经是撤销后的内容（可用「详情」里的备份目录核对）。
