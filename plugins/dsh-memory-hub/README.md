# dsh-memory-hub —— 工作区记忆中枢

**版本 1.0.0（v1：资源台账 + 需求重放 + 侧栏面板）**

治两类顽疾：

| 病根 | 对策 |
|---|---|
| **未发现资源**（配好了的代理/服务，智能体不知道存在，连该搜的关键词都没有） | 资源在诞生那一刻登记（memory_register）；冷启动速览让每个请求都看到"有什么、叫什么" |
| **需求遗忘**（前几轮的要求被上下文压缩清掉） | 需求提取落盘，每轮从磁盘重放——压缩只删对话，删不了台账 |

一句话原则：**重要信息两处存放——对话里（用完即弃）+ 磁盘台账（每轮重放）。**

## 架构

- **账本**（append-only，只增不删）：`$DSH_HOME/memory-hub/ledgers/<slug>--<sha1-8>.json`，一工作区一份；条目改状态不改存在。
- **重放视图**：status === 'active' 的条目（+ 未裁定冲突的标注），装配期注成 `memory:hub` section，预算默认 4096 字节。
- **裁定权全在人**：模型捕获的工作区级条目一律 pending（不重放，面板批准才生效）；疑似矛盾进"待裁定"，对话里问或面板里裁都行；一切裁定（confirm/retire/supersede/coexist/merge）留痕于 adjudications。

## 三个半边

| 文件 | 职责 |
|---|---|
| `store.js` | 纯逻辑：建账/登记/冲突检测/裁定/重放渲染；TTL 热读（人手改文件下一轮生效）；原子写 |
| `index.js` | host：`system-prompt/assemble` 瀑布注入；4 个模型工具；`/dsh-memory-hub/*` 同源路由 |
| `client.js` | 浏览器：右侧边栏「记忆中枢」标签页（待裁定/生效中/全部/历史裁定四页 + 登记表单）；侧栏契约不符时自动回退底部按钮+浮层 |

## 模型工具

- **memory_register**：登记需求（"以后/必须/不要/一律"类跨轮指示，引用原话）或资源（刚配置完的能力：是什么+什么时候用+文档路径）。
- **memory_list / memory_search**：查账本。
- **memory_adjudicate**：把用户在对话里做出的裁定记录进账（只执行用户决定，不自行取舍）。

## 安装 / 激活

1. 插件位于 `D:\WorkSpace\projects\dsh\plugins\dsh-memory-hub`（本地 link 包）。
2. profile（`C:\Users\cheng\.dsh\profiles\desktop\package.json`）：
   - `dependencies` 加 `"dsh-memory-hub": "link:D:/WorkSpace/projects/dsh/plugins/dsh-memory-hub"`；
   - `dsh.profile.bundles` 加 `"dsh-memory-hub"`；
   - 在 profile 目录跑 `pnpm install`（或走设置页插件管理器装 link 规格）。
3. **重启 DSH** 生效（host 半边随进程装载；本 profile 未开 host 模块热载）。
4. 验证：新会话问"这个工作区有哪些已登记的资源和需求"看模型能否答出；右侧边栏 guide 页应出现「记忆中枢」入口。

## 自测

```
node plugins/dsh-memory-hub/selftest.mjs
```
24 项断言：store 层 14 + host 半边全链路 10（假 cordis 跑 apply：装配插入位置、四工具 execute/render、降级路径）。全绿退出码 0。

## 维护须知（同 workspace-context 的坑）

- 本 profile 未开模块热载：改实现后要让运行实例生效，改 `cordis.patch.yml` 里该行的 `name`（指向新文件，如 `./entry-v2.js` 再 `export * from './index.js'`）或重启 dsh；只改 config 不改 name 走同 id 的 dispose→start 路径，安全。
- 重放正文过 `renderPrompt` 严格插值：store 已把 `{{` 拆开、`</memory-hub` 转义——新增注入路径必须同样处理。
- 工具返回值必须 lossless JSON（undefined 键会被判 INVALID_TOOL_OUTPUT）：每个 return 都过 `lossless()`。
- 冲突检测是词元重叠启发式（≥3 共享词元且 Jaccard ≥0.25），宁可漏报：漏了对话还在，误取代就回不来了（且本插件从不自动取代）。

## 设计取舍备忘

- **为什么每轮重放而不是只在压缩后**：压缩时机是黑盒；固定小成本买确定性。预算超限**本身成为一次待裁定事件**，不静默截断人心。
- **为什么 workspace 级模型捕获要人确认才重放**：写错的长期规范会污染所有未来会话；session 级误捕成本极低（用户说一句"不对"就是一次新捕获）。
- **与 workspace-context 的分工**：那是人手写的权威硬规则；本插件是机器捕获的动态需求。成熟稳定的需求建议由用户"转正"进 workspace-context（人肉操作，本插件不自动写那个文件，避免双通道重复注入）。

## 路线图

- v2：扫描文档自动起草资源条目（人确认后生效）；压缩事件挂钩记录"被压掉的轮次"。
- v3：意图触发投递（会话信号命中触发词时把条目全文投进当轮）；命中反馈调权。
