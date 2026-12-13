# 窗口透明度 / Window opacity

Windows 桌面版 DeepSeek Harness 插件。在 **设置 → 常规 → 窗口透明度** 中将主窗口的不透明度设为 **55–100%**。100% 为原始不透明外观，数值越小越能看见桌面或身后的窗口；文字、按钮和标题栏也会一起变淡。不会让鼠标穿透 DSH。用「恢复不透明」一键复原。

- 成功应用的值保存在桌面客户端本机，下次打开时自动恢复。禁用插件会请求还原窗口，已保存的偏好不清除。
- 普通浏览器、macOS 和 Linux 不支持该功能。当前 bundle 针对 DSH Desktop **0.2.2-rc.5**；升级 DSH 前先确认新版兼容性。
- 使用 Windows 自带的窗口分层能力，只作用于当前 DSH Desktop Host 所属的主窗口。插件不修改安装包、不需要管理员权限、不做开机启动。若 Windows 拒绝该窗口模式，请恢复普通窗口后重试。极端情况下助手被强杀、来不及还原，可完全退出 DSH 再重开。

### 安装 / Install

使用 DSH 插件管理器安装此本地目录的 bundle。已打包 `native/WindowOpacity.exe`，运行时不需要构建或下载其他依赖。源码位于 `native/WindowOpacity.cs`；更新助手后要重新编译并增版本。不需要单独启动这个助手。

### 本地开发 / Development

```powershell
node --test test/plugin.test.mjs
& "$env:WINDIR\Microsoft.NET\Framework64\v4.0.30319\csc.exe" /nologo /optimize+ /platform:anycpu /target:exe /out:native/WindowOpacity.exe native/WindowOpacity.cs
npm pack --dry-run --ignore-scripts
```

The Windows desktop main window uses genuine compositor opacity. Go to **Settings → General → Window opacity**, use the **55–100%** slider, or click **Reset**. The setting is local to this desktop client; browser tabs cannot adjust OS window opacity.
