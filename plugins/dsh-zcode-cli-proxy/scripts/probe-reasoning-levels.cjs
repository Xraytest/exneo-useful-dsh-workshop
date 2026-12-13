/**
 * 本机诊断（一次性，不属于插件）：实测 ZCode app-server 对
 * account:zai-start-plan 各模型接受哪些 reasoningLevel。
 *
 * 先按插件同款流程注入 Start Plan 账户（provider/updateAccountConfig），
 * 再对每个模型逐个试 reasoningLevel。只做 setModel，不发回合，不烧额度。
 *
 *   node scripts/probe-reasoning-levels.cjs
 */
const { spawn } = require('node:child_process')
const readline = require('node:readline')
const os = require('node:os')
const path = require('node:path')
const fs = require('node:fs')
const { createHash } = require('node:crypto')

const CLI = process.env.ZCODE_CLI_PATH
  || path.join(process.env.LOCALAPPDATA, 'Programs', 'ZCode', 'resources', 'glm', 'zcode.cjs')
const HOME = os.homedir()

function builtin() {
  const root = path.join(HOME, '.zcode', 'v2', 'runtime', 'provider', `windows-${process.arch === 'arm64' ? 'aarch64' : 'x86_64'}`)
  let best
  let bestDev
  for (const version of fs.readdirSync(root, { withFileTypes: true })) {
    if (!version.isDirectory()) continue
    for (const endpoint of fs.readdirSync(path.join(root, version.name), { withFileTypes: true })) {
      if (!endpoint.isDirectory() || !endpoint.name.startsWith('endpoint-')) continue
      const full = path.join(root, version.name, endpoint.name, 'zcode-builtin.json')
      try {
        const stat = fs.statSync(full)
        const candidate = { version: version.name, activeFilePath: full, mtimeMs: stat.mtimeMs }
        if (version.name === '0.0.0-dev') bestDev = bestDev ?? candidate
        else if (best === undefined || stat.mtimeMs > best.mtimeMs) best = candidate
      } catch { /* skip */ }
    }
  }
  return best ?? bestDev
}

const runtime = builtin()
console.log('builtin runtime:', runtime ? `${runtime.version}` : '(none)')

const release = JSON.parse(fs.readFileSync(runtime.activeFilePath, 'utf8'))
const hash = createHash('sha256').update(path.resolve(runtime.activeFilePath)).digest('hex')
const basedOn = `zcode-builtin:${release.revision}:${hash}`

const env = {
  ...process.env,
  ZCODE_SERVICE_AUTHORITY_MODE: 'desktop-local',
  ZCODE_APP_VERSION: runtime.version,
  ZCODE_BUILTIN_PROVIDER_CONFIG_FILE: runtime.activeFilePath,
  ZCODE_PERSONAL_PROVIDER_CONFIG_FILE: path.join(HOME, '.zcode', 'v2', 'provider_config.json'),
  ZCODE_BASE_URL: 'https://zcode.z.ai',
}
delete env.ELECTRON_RUN_AS_NODE

const child = spawn(process.execPath, [CLI, 'app-server', '--surface', 'terminal', '--no-color'], {
  cwd: path.join(HOME, '.zcode', 'dsh-bridge'), env, windowsHide: true,
})

let nextId = 1
const pending = new Map()
const available = []
let jwt = ''
try {
  const creds = JSON.parse(fs.readFileSync(path.join(HOME, '.zcode', 'v2', 'credentials.json'), 'utf8'))
  jwt = creds.zcodejwttoken ?? ''
} catch { /* ignore */ }
console.log('jwt token present:', jwt !== '')

function send(m) { child.stdin.write(JSON.stringify(m) + '\n') }
function request(method, params, timeoutMs = 20000) {
  const id = nextId++
  const p = new Promise((resolve) => pending.set(id, resolve))
  send({ id, method, params })
  return Promise.race([p, new Promise((r) => setTimeout(() => r({ timeout: true }), timeoutMs))])
}

readline.createInterface({ input: child.stdout }).on('line', (line) => {
  const text = line.trim()
  if (text === '') return
  let m
  try { m = JSON.parse(text) } catch { return }
  if (m.id !== undefined && m.method === undefined) {
    const r = pending.get(m.id)
    if (r) { pending.delete(m.id); r(m) }
    return
  }
  if (m.method !== undefined && m.id !== undefined) {
    if (m.method === 'session/requestRuntimePreferences') {
      send({ id: m.id, result: { nativeSearchEnhancementsEnabled: false, memoryEnabled: false, askUserQuestionAutoResolutionEnabled: true, modelContextBudgetStrategy: 'preflight-v1' } })
    } else if (m.method === 'interaction/requestProviderRuntimeHeaders') {
      send({ id: m.id, result: { headersApplied: true, headers: jwt ? { authorization: `Bearer ${jwt}` } : {} } })
    } else {
      send({ id: m.id, result: {} })
    }
    return
  }
  if (m.method === 'state.updated') {
    const model = m.params?.patch?.model ?? m.params?.model
    if (model?.available) { available.length = 0; available.push(...model.available) }
  }
})

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const PROVIDER = 'account:zai-start-plan'
const MODELS = ['GLM-5.3-Flash', 'GLM-5.2', 'GLM-5-Turbo']

;(async () => {
  await sleep(3500)
  const created = await request('session/create', { workspace: { workspacePath: path.join(HOME, '.zcode', 'dsh-bridge'), workspaceKey: 'probe' } })
  const sessionId = created?.result?.session?.sessionId ?? created?.result?.sessionId ?? created?.sessionId
  console.log('sessionId:', sessionId ?? JSON.stringify(created).slice(0, 900))
  if (!sessionId) { child.kill(); process.exit(1) }
  await sleep(2000)

  // 注入 Start Plan 账户（与插件同款）
  const inject = await request('provider/updateAccountConfig', {
    revision: `probe:${Date.now()}`,
    basedOnZCodeBuiltinRevision: basedOn,
    providers: {
      [PROVIDER]: {
        access: { type: 'zhipu-account', entitled: true },
        builtinModelIds: MODELS,
      },
    },
    states: { [PROVIDER]: { availability: 'available', entitled: true, current: true } },
  }, 20000)
  console.log('inject:', inject?.error ? `ERR ${inject.error.message}` : `ok status=${inject?.result?.status} providers=${inject?.result?.providerCount}`)
  await sleep(3000)

  console.log('\n=== 可选模型（注入后）===')
  for (const e of available) console.log(`  ${e.ref?.providerId} / ${e.ref?.modelId}  label=${e.label}`)

  console.log('\n=== setModel reasoningLevel 接受度 ===')
  for (const modelId of MODELS) {
    const row = []
    for (const level of ['max', 'high', 'enabled', 'low', 'disabled', 'none']) {
      const res = await request('session/setModel', {
        sessionId,
        model: { providerId: PROVIDER, modelId, options: { reasoningLevel: level } },
      }, 20000)
      row.push(`${level}=${res.timeout ? 'TIMEOUT' : res.error ? 'ERR' : 'OK'}`)
    }
    console.log(`  ${modelId}: ${row.join('  ')}`)
    // 把最后一次错误原文打出来
    const res = await request('session/setModel', {
      sessionId, model: { providerId: PROVIDER, modelId, options: { reasoningLevel: 'max' } },
    }, 20000)
    if (res.error) console.log(`      (max 原文: ${String(res.error.message ?? res.error).slice(0, 200)})`)
  }
  child.kill()
  process.exit(0)
})()
