# Workspace background transparency / 工作区背景透明度

In **Settings → General → Workspace background opacity**, choose **55–100%** or click **Restore 100%**. At 100% the workspace is painted opaque again. Text, controls, menus and dialogs keep their full opacity; only the workspace background is attenuated. Settings itself is opaque, so close it to judge the effect.

This bundle targets DeepSeek Harness **0.2.2-rc.5** exactly (`engines.dsh`) and requires the custom Windows desktop shell with workspace transparency enabled. Re-release it, and re-check the slot and `hooks` contracts, for any other DSH build.

The row reports one of three states instead of silently doing nothing:

- **ready** — the shell bridge answered and the workspace frame is actually painted translucent.
- **unavailable** — no `window.dshWorkspaceBackdrop`; this is a stock or unpatched shell.
- **unsupported** — the bridge exists but the workspace paint did not become translucent, so the renderer patch is missing from this build.

The bundle saves successfully applied selections in localStorage under `dsh:local-dsh-background-transparency:v1`, independently of the legacy `@local/dsh-window-opacity` key. Unloading asks the shell to restore 100% and keeps the saved preference for next time. Opacity is applied only to this BrowserWindow; because the native window mode is chosen at window creation, a plain restart without the launch argument leaves the window opaque while the saved percentage remains stored — the row shows **unavailable** in that case.

When you run the independent shell, disable the legacy `@local/dsh-window-opacity` plugin. If it stays enabled there, it still fades the entire window, including text and controls.

在「**设置 → 通用设置 → 工作区背景不透明度**」中选择 **55%–100%**，或点击「**恢复 100%**」。100% 时工作区恢复不透明绘制。文字、控件、菜单和弹窗保持原有不透明度，只有工作区背景被淡化。设置页本身是不透明的，请关闭后再判断效果。

此扩展精确对应 DeepSeek Harness **0.2.2-rc.5**，需要已启用工作区透明度的自定义 Windows 桌面版。行内会区分三种状态：可用、不可用（没有 shell 桥接）、以及「桥接存在但未变成半透明」（缺少渲染补丁）。使用独立桌面版时，请禁用旧版 `@local/dsh-window-opacity` 插件——它会让整个窗口连同文字一起变淡。

## Local validation

```powershell
npm test
npm pack --dry-run --ignore-scripts
```

The tests exercise the Client registration, bridge calls, state reporting, and persistence without launching a browser. Visual verification requires the running custom shell.
