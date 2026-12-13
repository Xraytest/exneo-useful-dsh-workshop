# dsh-collapsible-models

DeepSeek Harness 客户端插件：让模型选择界面（Model Selection / `ModelSelect`）支持按供应商折叠与展开模型列表。

## 背景与问题

在 DeepSeek Harness 中配置了多个模型供应商（如 DeepSeek、OpenAI、Anthropic、Ollama、Groq、SiliconFlow 等）时，点击模型选择菜单，弹出的模型列表会平铺显示所有供应商的所有模型，列表冗长、查找不便。

本插件为模型选择菜单增加了原生的供应商分组折叠交互：
- 默认保持精简清晰，支持单个折叠/展开；
- 支持持久化记忆（重开面板不丢失配置）；
- 当前选中的模型所在供应商默认保持展开（选中项保护）；
- 在搜索框过滤模型时自动临时全部展开，搜索清空自动还原；
- 顶部提供「全部折叠 / 全部展开」一键收整按钮；
- 键盘无障碍（Enter/Space）支持与 DSH 出厂设计系统一致的视觉语言（Design Tokens + Chevron 平滑旋转）。

## 架构与核心机制

1. **Client Plugin 加载规范**：
   通过 `window.__ModuleLoader__.load` 注册自身，注入 `slots` 依赖。
2. **非侵入式增强 (Non-invasive DOM Enhancement)**：
   - 精准定位菜单组 `[data-menu-group]` 与标题 `[data-menu-group-heading]`；
   - 折叠时通过属性 `data-collapsed="true"` 配合高性能 CSS `display: none !important` 隐藏组内模型按钮，对原有 React 状态无破坏性改动；
   - 标题上注入旋转 Chevron 图标与模型数量徽标（如 `(5)`）；
3. **状态持久化**：
   - 存储在 `localStorage['dsh:collapsible-models:collapsed']` 中，跨会话保留；
4. **智能感知**：
   - **选中保护**：组内有 `aria-checked="true"` 的已选模型时，默认优先展开；
   - **搜索联动**：监听搜索框 `input` 事件，有搜索词时展开全部组，清空时恢复折叠。

## 目录结构

```
dsh-collapsible-models/
├── package.json          # 插件元信息与 DSH client 配置
├── cordis.patch.yml      # 插件加载声明文件
├── index.js              # Host 端入口（空占位）
├── client.js             # 客户端增强主程序
├── client-selftest.mjs   # 沙盒自动化测试套件（11 项全量通过）
└── README.md             # 本文档
```

## 沙盒验证状态

已在隔离沙盒目录 `D:\WorkSpace\_tmp\dsh-collapsible-models` 中通过自动化单元测试，未修改本机运行环境：
```bash
node client-selftest.mjs
```
通过测试项：
1. 模块加载契约验证通过 (`dsh-collapsible-models`)
2. 样式注入与 CSS 作用域隔离
3. Chevron 与模型数量徽标正确注入
4. 顶部折叠工具栏生成（全部折叠/全部展开）
5. 单组点击折叠/展开与 localStorage 持久化
6. 选中项保护（已选模型组不被错误折叠）
7. 搜索过滤自动展开与清空还原联动
8. 工具栏一键全部折叠与全部展开
9. 键盘无障碍支持（Enter/Space）
10. 卸载与清理钩子生效
