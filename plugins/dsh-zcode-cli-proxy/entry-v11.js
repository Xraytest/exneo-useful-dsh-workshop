/**
 * 本机入口 v11（不属于上游）：转发上游插件，并额外挂上「ZCode 反代（CLI）」设置页的宿主半边。
 *
 * 为什么单独一层（以及为什么是 vN 而不是 ?v=）：
 *   · lib/ 保持与上游逐行一致（只多一处 Linux 平台目录名的修复 + 计划模型分家）；
 *     本机新增代码全在 local/ 与 client.js，这样上游升级时只需重贴那几处修复；
 *   · **改代码必须换这个文件名**（保持 patch 行的 id 不变）。本 profile 的 loader 按
 *     specifier 缓存模块，而「只改 patch 行里的 name」在本版只更新 include 配置、
 *     不会重挂已在跑的 fiber —— 可靠做法是换 entry 文件名 + 走一次 dispose→start
 *     （见 DEPLOY-NOTES.md）。
 *
 * v11（2026-10-25）修的三件事，对应本机报的三个症状。三者根因彼此独立，
 * 前两个是本机配置/数据问题，不是上游代码 bug：
 *
 *   1. 模型无法请求 —— profile patch 的 cliCwd（C:\Users\cheng\.zcode\dsh-bridge）
 *      在这台机器上从没建过，spawn 遇到不存在的 cwd 直接 ENOENT、app-server 起不来。
 *      现在 start() 先确保工作目录存在（resolveWorkspacePath），并在 spawn 失败时
 *      报出真正的 syscall 原因（原来那条路径既不 reject pending 也不说人话）。
 *   2. 模型列表错误 —— 模型清单把 Start Plan / 标准订阅两组全列出来，而实际注入的
 *      provider 只有一组，点到另一组的条目必然 setModel 失败；另外 GLM-5.3-FlashX
 *      在任何 builtin provider 的 builtinModelIds 里都不存在，是死条目。
 *      现在 listModels 只返回当前注入通道真正支持的模型，并删掉 FlashX。
 *   3. 无法选择模型思考强度 —— resolveModel 不返回 reasoning，模型选择器没有强度菜单；
 *      且 dsh-llm 一见请求里带 reasoningEffort 就抛 UNSUPPORTED_REASONING_EFFORT，
 *      连请求都发不出去。现在按模型声明 effort 白名单（本机对 session/setModel
 *      逐档实测：GLM-5.3* 是 low/high/max，GLM-5.2 是 disabled/high/max，
 *      GLM-5-Turbo 是 disabled/enabled），并把选中的档位翻译成 reasoningLevel。
 */

import base, { resolveOptions, ZcodeAppServerAdapter } from './lib/index.js?v=11'
import {
  START_PLAN_PROVIDER_ID,
  START_PLAN_MODELS,
  CODING_PLAN_MODELS,
  resolveBuiltinRuntime,
} from './lib/app-server.js?v=11'
import { readCredentials, credentialsPath } from './lib/credentials.js'
import { registerHostPanel } from './local/host-panel.js?v=11'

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
    logger: ctx.logger,
  })
}

export default { name, inject, Config, apply }
