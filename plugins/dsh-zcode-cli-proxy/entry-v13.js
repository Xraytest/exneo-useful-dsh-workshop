/**
 * 本机入口 v13（不属于上游）：转发上游插件，并额外挂上「ZCode 反代（CLI）」设置页的宿主半边。
 *
 * 为什么单独一层（以及为什么是 vN 而不是 ?v=）：
 *   · lib/ 保持与上游逐行一致（只多一处 Linux 平台目录名的修复 + 计划模型分家）；
 *     本机新增代码全在 local/ 与 client.js，这样上游升级时只需重贴那几处修复；
 *   · **改代码必须换这个文件名**（保持 patch 行的 id 不变）。本 profile 的 loader 按
 *     specifier 缓存模块，而「只改 patch 行里的 name」在本版只更新 include 配置、
 *     不会重挂在跑的 fiber —— 可靠做法是换 entry 文件名 + 走一次 dispose→start
 *     （见 DEPLOY-NOTES.md）。
 *
 * v11（2026-10-25）修的三件事：
 *   1. 模型无法请求 —— cliCwd（C:\Users\cheng\.zcode\dsh-bridge）在这台机器上从没建过，
 *      spawn 直接 ENOENT、app-server 起不来。现在启动前自动补建目录，spawn 失败时报真实原因。
 *   2. 模型列表错误 —— 模型清单把 Start Plan / 标准订阅两组全列出来，而实际注入的 provider
 *      只有一组，点到另一组的条目必然 setModel 失败。现在只返回当前注入通道支持的模型。
 *   3. 无法选择模型思考强度 —— resolveModel 不返回 reasoning，模型选择器没有强度菜单，
 *      且 dsh-llm 一见请求里带 reasoningEffort 就抛 UNSUPPORTED_REASONING_EFFORT。
 *      现在按模型声明 effort 白名单，并把选中档位翻译成 session/setModel 的 reasoningLevel。
 *
 * v12（2026-10-25）：按用户确认把 Start Plan 收窄成 **GLM-5.3 + GLM-5.3-Flash** 两个模型
 * （删掉 GLM-5.2 / GLM-5-Turbo，以及重复的「标准订阅」条目）。见 lib/index.js 头部注释。
 *
 * v13（2026-10-26）：新增「模型与上下文」设置 UI。cliModels / maxTokens /
 * defaultContextWindow 三个 Config 字段转成 volatile（见 lib/index.js），设置页的
 * 「模型与上下文」卡片经 remote.settings.update 写入、loader/volatile-update 热生效；
 * 宿主半边把设置命名空间（settingsNs）随 /status 透出，浏览器半边不再硬编码 ns。
 */

import base, { resolveOptions, ZcodeAppServerAdapter } from './lib/index.js?v=13'
import {
  START_PLAN_PROVIDER_ID,
  START_PLAN_MODELS,
  CODING_PLAN_MODELS,
  resolveBuiltinRuntime,
} from './lib/app-server.js?v=13'
import { readCredentials, credentialsPath } from './lib/credentials.js'
import { registerHostPanel } from './local/host-panel.js?v=13'

export const name = base.name
export const inject = base.inject
export const Config = base.Config

export function apply(ctx, config) {
  base.apply(ctx, config)
  registerHostPanel(ctx, {
    options: () => resolveOptions(config),
    ZcodeAppServerAdapter,
    START_PLAN_PROVIDER_ID,
    START_PLAN_MODELS,
    CODING_PLAN_MODELS,
    resolveBuiltinRuntime,
    readCredentials,
    credentialsPath,
    settingsNs: ctx.fiber?.entry?.options?.id ?? base.name,
    logger: ctx.logger,
  })
}

export default { name, inject, Config, apply }
