/**
 * dsh-orchestrator — plan a task DAG, dispatch parallel subagents over
 * ctx.subagents, route roles to provider/model/effort, verify with critic
 * passes, replan on critical failures, and synthesize one final answer.
 *
 * Tools: orch_run (start, awaited or background), orch_status (list/detail),
 * orch_cancel (abort). Runs are journaled under
 * $DSH_HOME/dsh-orchestrator/runs and observed through the cordis events
 * orchestrator/run-start, orchestrator/run-end, and orchestrator/event.
 *
 * Runtime value imports stay at zero @deepseek-ai/dsh-* packages: the tool
 * definitions use the raw registration shape and every other dsh import is
 * type-only, so the plugin loads from a dev-pruned tree.
 * @module dsh-orchestrator
 */
import { randomBytes } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';
import z from '@deepseek-ai/schemastery';
import { Engine } from './core/engine.js';
import { systemClock } from './core/budget.js';
import { DEFAULT_PLAN_LIMITS } from './core/plan.js';
import { DEFAULT_RETRY } from './core/retry.js';
import { mergeRoute } from './core/router.js';
import { emptyUsage } from './core/types.js';
import { FileJournal } from './dsh/journal.js';
import { DEFAULT_TUNING, safeRunId, tuningForCall, tuningFromConfig } from './dsh/config.js';
import { RunRegistry, applyEvent, liveRecord, toolTrigger } from './dsh/runs.js';
import { HarnessSubagents, foldUsage } from './dsh/subagents.js';
import { jsonOf, queryOf, readBody, sameOrigin } from './dsh/http.js';
import { decideGuard } from './dsh/native-guard.js';
import { SessionState } from './dsh/session-state.js';
import { SettingsError, SettingsStore } from './dsh/settings-store.js';
import { attachWorkbenchMenu } from './dsh/workbench-menu.js';
export const name = 'dsh-orchestrator';
// 'webServer' 必须 reactive 注入：dsh-web-app 的 webServer 服务在插件 apply 时可能尚未启动，
// 一次性 ctx.get 会拿到 undefined 并静默跳过路由挂载（2026-11-21 修复：改用工作箱同款
// inject 声明，cordis 会等 webServer 就绪后再 apply，路由必然可挂）。
export const inject = ['tools', 'webServer', 'subagents', 'agents'];
/**
 * 逐字节注入文本：仅当会话级 Orchestrator mode 开关开启时，追加到 system-prompt
 * waterfall 最终结果的 sections 尾部（section 名见 ORCHESTRATOR_MODE_SECTION）。
 */
export const ORCHESTRATOR_MODE_PROMPT = 'Orchestrator mode 已开启：实质性多步工作必须经 orch_run 委派（规划→并行子代理→综合）；主模型只负责拆解、委派、验收与整合，不做文件级扫描/长链路调查/多步构建的亲自动手；琐碎问答与单工具查询可直接回答；长任务优先 wait=background 后用 orch_status 轮询。';
export const ORCHESTRATOR_MODE_SECTION = 'dsh-orchestrator:orchestrator-mode';
export const Config = z.object({
    provider: z.string().default('spawn').description('ctx.subagents backend for workers (spawn = fresh in-process children).'),
    maxDepth: z.union([z.natural(), z.const('provider-managed')]).description('Child delegation depth cap; omitted reads the host subagent depth setting.'),
    dataDir: z.string().description('Directory for run journals; default $DSH_HOME/dsh-orchestrator/runs.'),
    history: z.number().step(1).min(1).max(200).default(20).description('Finished runs kept in memory for orch_status.'),
    defaults: z.object({
        timeoutMs: z.number().step(1).min(1000),
        maxAttempts: z.number().step(1).min(1).max(8),
        verify: z.boolean(),
        maxParallel: z.number().step(1).min(1).max(16),
        maxReplans: z.number().step(1).min(0).max(5),
        maxPlanRepairs: z.number().step(1).min(0).max(5),
        synthesize: z.boolean(),
        dependencyContextChars: z.number().step(1).min(200).max(100000),
    }).default({}),
    limits: z.object({
        maxWallMs: z.number().step(1).min(1000),
        maxActivations: z.number().step(1).min(1),
        maxTasks: z.number().step(1).min(1),
        maxOutputChars: z.number().step(1).min(1000),
        maxTokens: z.number().step(1).min(1000),
    }).default({}),
    routing: z.object({
        roles: z.any().description('Role to route map: { coder: { provider, model, reasoningEffort, maxTokens } }.'),
        rules: z.array(z.object({
            name: z.string(),
            match: z.object({ role: z.string(), taskId: z.string(), titleIncludes: z.string() }),
            route: z.object({
                provider: z.string(),
                model: z.string(),
                reasoningEffort: z.string(),
                maxTokens: z.number().step(1).min(1),
            }),
        })),
        default: z.object({
            provider: z.string(),
            model: z.string(),
            reasoningEffort: z.string(),
            maxTokens: z.number().step(1).min(1),
        }),
        fallbacks: z.array(z.object({
            provider: z.string(),
            model: z.string(),
            reasoningEffort: z.string(),
            maxTokens: z.number().step(1).min(1),
        })).description('Ordered worker retry routes: attempt 2 uses the first fallback, attempt 3 the next, and so on.'),
    }).default({}),
    triggers: z.array(z.object({
        name: z.string(),
        textIncludes: z.string().required(),
        source: z.array(z.union([z.const('user'), z.const('schedule')])),
        goal: z.string().required(),
        context: z.string(),
        once: z.boolean(),
    })),
});
const dshHome = () => {
    const configured = process.env['DSH_HOME']?.trim();
    return configured && configured.length > 0 ? configured : join(homedir(), '.dsh');
};
const newRunId = () => 'run-' + Date.now().toString(36) + '-' + randomBytes(3).toString('hex');
/** Deep-clean a value into lossless JSON (no undefined keys anywhere). */
const clean = (value) => {
    if (Array.isArray(value))
        return value.map(clean);
    if (typeof value === 'object' && value !== null) {
        const out = {};
        for (const [key, entry] of Object.entries(value)) {
            if (entry !== undefined)
                out[key] = clean(entry);
        }
        return out;
    }
    return value;
};
const textBlocks = (value) => [{ type: 'text', text: String(value) }];
export function apply(ctx, config) {
    const log = (message, error) => {
        try {
            (ctx.logger ?? console)['warn']('[dsh-orchestrator] ' + message, error ?? '');
        }
        catch { /* logging must never fail the plugin */ }
    };
    // The subagents service is resolved at call time: a headless composition
    // without it still loads the plugin, and orch_run explains what is missing.
    const subagentsService = () => {
        const service = ctx.subagents;
        if (service === undefined) {
            throw new Error('orchestrator requires the subagents service; this composition does not provide it');
        }
        return service;
    };
    const rolesRaw = config.routing?.roles;
    if (rolesRaw !== undefined && (typeof rolesRaw !== 'object' || rolesRaw === null)) {
        log('config routing.roles is not an object; the entry was dropped');
    }
    const dataDir = config.dataDir ?? join(dshHome(), 'dsh-orchestrator', 'runs');
    const journal = new FileJournal({ dir: dataDir, log });
    // Per-session toolbox settings: the workbench switch and this session's
    // subagent specification (backend + default worker route). Explicit
    // overrides only; absent keys inherit the plugin defaults.
    const sessionState = new SessionState(join(dshHome(), 'dsh-orchestrator', 'sessions.json'), log);
    // Native subagent guard interception counters, keyed by session id.
    // In-memory only (never persisted); surfaced via /status nativeGuard.intercepted.
    const nativeGuardCounts = new Map();
    // 全局设置覆盖（浏览器 Settings 页写入的 settings.json）：
    // stored > bundle config（cordis.patch.yml/profile）> DEFAULT_TUNING。
    // provider/history 额外兜一层 Config schema 默认（'spawn' / 20）：绕过 schemastery
    // 直接调 apply 的调用方（host-selftest）可能只传部分 config，缺字段时按 schema 默认补齐。
    const settingsStore = new SettingsStore(join(dshHome(), 'dsh-orchestrator', 'settings.json'), log);
    const storedSettings = settingsStore.snapshot();
    let baseTuning = tuningFromConfig(storedSettings, tuningFromConfig(config, DEFAULT_TUNING));
    let effectiveProvider = storedSettings.provider ?? config.provider ?? 'spawn';
    let effectiveMaxDepth = storedSettings.maxDepth ?? config.maxDepth;
    const registry = new RunRegistry(storedSettings.history ?? config.history ?? 20);
    /** Settings 路由写入成功后重算全部生效值（history 限立即生效）。 */
    const resyncFromStore = () => {
        const stored = settingsStore.snapshot();
        baseTuning = tuningFromConfig(stored, tuningFromConfig(config, DEFAULT_TUNING));
        effectiveProvider = stored.provider ?? config.provider ?? 'spawn';
        effectiveMaxDepth = stored.maxDepth ?? config.maxDepth;
        registry.setHistoryLimit(stored.history ?? config.history ?? 20);
    };
    // Token accounting per child session, fed by the durable event stream.
    // Bounded: unrelated sessions cannot grow the map without limit.
    const usage = new Map();
    const USAGE_CAP = 600;
    ctx.on('session/event', (session, event) => {
        const record = event;
        if (record?.type !== 'assistant/message')
            return;
        const raw = record.data?.usage ?? record.usage;
        if (typeof raw !== 'object' || raw === null)
            return;
        const entry = usage.get(session.id) ?? emptyUsage();
        foldUsage(entry, raw);
        usage.set(session.id, entry);
        if (usage.size > USAGE_CAP) {
            const oldest = usage.keys().next().value;
            if (oldest !== undefined)
                usage.delete(oldest);
        }
    });
    const forgetUsage = (record) => {
        for (const task of Object.values(record.tasks ?? {})) {
            for (const attempt of task.attempts ?? []) {
                if (attempt.childId)
                    usage.delete(attempt.childId);
            }
        }
    };
    // Native subagent channel guard: when Orchestrator mode is on for the calling
    // session, bare subagent / subagent_fork calls (no explicit provider/model)
    // would inherit the main model and bypass this session's subagent routing.
    // Deny them with actionable guidance; every other call passes through.
    ctx.on('tools/pre-execute', async (exec, next) => {
        const frame = exec;
        if (frame === null || typeof frame !== 'object')
            return next();
        const toolName = typeof frame.name === 'string' ? frame.name : '';
        if (toolName !== 'subagent' && toolName !== 'subagent_fork')
            return next();
        const agentId = typeof frame.agent?.id === 'string' ? frame.agent.id : undefined;
        const settings = agentId !== undefined ? sessionState.stateOf(agentId) : undefined;
        // 防护视图的路由回显：会话级 route 优先；没有会话级选择时投影全局 routing.default，
        // 让「全局子代理设置」对原生通道也有约束力（deny 文案给出可复用的显式重调参数）。
        const globalDefault = baseTuning.routing.default;
        const view = {
            enabled: settings?.enabled === true,
            ...(settings?.nativeGuard === undefined ? {} : { nativeGuard: settings.nativeGuard }),
            ...(settings?.route !== undefined
                ? { route: settings.route, routeSource: 'session' }
                : {}),
        };
        if (settings?.route === undefined && globalDefault !== undefined
            && typeof globalDefault.provider === 'string' && globalDefault.provider !== ''
            && typeof globalDefault.model === 'string' && globalDefault.model !== '') {
            view.route = { provider: globalDefault.provider, model: globalDefault.model };
            view.routeSource = 'global';
        }
        const args = frame.arguments !== null && typeof frame.arguments === 'object' && !Array.isArray(frame.arguments)
            ? frame.arguments
            : undefined;
        const decision = decideGuard(view, toolName, args, agentId !== undefined);
        if (decision.kind === 'allow')
            return next();
        const key = agentId ?? '(no-session)';
        nativeGuardCounts.set(key, (nativeGuardCounts.get(key) ?? 0) + 1);
        log('native subagent call denied for session ' + key);
        return { kind: 'deny', reason: decision.reason };
    });
    const startRun = (args) => {
        const service = subagentsService();
        // Race guard: the toolbox switch can flip while a step is being prepared.
        const sessionSettings = sessionState.stateOf(args.parent.id);
        if (sessionSettings.enabled !== true) {
            throw new Error('本会话已在工具箱里关闭 Orchestrator；拨开工作箱里的开关即可恢复');
        }
        const trigger = args.triggerName !== undefined
            ? { kind: 'session-event', name: args.triggerName }
            : toolTrigger();
        let runId = safeRunId(args.runId, newRunId());
        for (let suffix = 2; registry.get(runId) !== undefined; suffix += 1) {
            runId = safeRunId(args.runId, newRunId()) + '-' + String(suffix);
        }
        const controller = new AbortController();
        const live = liveRecord(runId, args.goal, trigger, Date.now());
        const port = new HarnessSubagents({
            service,
            provider: sessionSettings.backend ?? effectiveProvider,
            ...(effectiveMaxDepth !== undefined ? { maxDepth: effectiveMaxDepth } : {}),
        });
        const engine = new Engine({
            subagents: port,
            clock: systemClock,
            random: () => Math.random(),
            journal,
            emit: (event) => {
                try {
                    applyEvent(live, event);
                    ctx.emit('orchestrator/event', event);
                }
                catch (error) {
                    log('event forwarding failed for ' + runId, error);
                }
            },
            usageOf: (childId) => usage.get(childId),
            log,
        }, DEFAULT_RETRY, {
            ...DEFAULT_PLAN_LIMITS,
            ...(args.tuning.limits.maxTasks !== undefined ? { maxTasks: args.tuning.limits.maxTasks } : {}),
        });
        const settled = engine.run({
            id: runId,
            goal: args.goal,
            ...(args.context !== undefined ? { context: args.context } : {}),
            ...(args.plan !== undefined ? { plan: args.plan } : {}),
            parent: { sessionId: args.parent.id, agent: args.parent },
            limits: args.tuning.limits,
            defaults: args.tuning.defaults,
            routing: (() => {
                const base = args.tuning.routing;
                const chain = [...(base.fallbacks ?? []), ...(sessionSettings.fallbacks ?? [])];
                if (sessionSettings.route === undefined) {
                    return { ...base, ...(chain.length > 0 ? { fallbacks: chain } : {}) };
                }
                // 字段级合并（mergeRoute）：会话选择 provider/model 时保留 config default 的
                // maxTokens 等其余字段；但换模型后沿用旧 reasoningEffort 有硬错风险
                // （UNSUPPORTED_REASONING_EFFORT 不静默降级），会话未显式选档位时丢弃它。
                const merged = { ...(mergeRoute(base.default, sessionSettings.route) ?? sessionSettings.route) };
                if (sessionSettings.reasoningEffort !== undefined)
                    merged.reasoningEffort = sessionSettings.reasoningEffort;
                else if (sessionSettings.route.provider !== base.default?.provider ||
                    sessionSettings.route.model !== base.default?.model)
                    delete merged.reasoningEffort;
                return { ...base, default: merged, ...(chain.length > 0 ? { fallbacks: chain } : {}) };
            })(),
            trigger,
            signal: controller.signal,
        });
        registry.register(live, settled, (reason) => controller.abort(reason));
        ctx.emit('orchestrator/run-start', { runId, goal: args.goal });
        void settled.then((final) => {
            forgetUsage(final);
            ctx.emit('orchestrator/run-end', { runId: final.id, status: final.status });
        }, () => undefined);
        if (args.callerSignal !== undefined) {
            const caller = args.callerSignal;
            const onAbort = () => controller.abort('caller aborted');
            caller.addEventListener('abort', onAbort, { once: true });
            void settled.finally(() => caller.removeEventListener('abort', onAbort));
        }
        return { runId, settled };
    };
    const tuningOverrides = (args) => ({
        defaults: {
            timeoutMs: args['timeoutMs'],
            maxAttempts: args['maxAttempts'],
            verify: args['verify'],
            maxParallel: args['maxParallel'],
            maxReplans: args['maxReplans'],
            synthesize: args['synthesize'],
        },
        limits: {
            maxActivations: args['maxActivations'],
            maxTasks: args['maxTasks'],
        },
    });
    const runTool = {
        name: 'orch_run',
        description: 'Plan and run one orchestrated multi-subagent task: decompose the goal into a DAG of self-contained tasks, run independent tasks in parallel, verify results, and synthesize a final report.'
            + ' Workers are fresh subagents with no memory of this conversation (spawn backend; the fork backend instead inherits the parent session\'s completed turns and multiplies context cost by concurrency), so every task prompt must be self-contained.'
            + ' Returns the final report when wait=await (default) or a run id to poll with orch_status when wait=background.'
            + ' Per-session toolbox settings (model, effort, concurrency, wait mode, fallbacks) apply beneath explicit arguments.'
            + ' Use for fan-out work whose pieces are independent enough to delegate; do not use for a single quick question.',
        parameters: {
            type: 'object',
            additionalProperties: false,
            properties: {
                goal: { type: 'string', description: 'The objective for the whole orchestration, in the user language.' },
                context: { type: 'string', description: 'Optional background for the planner and workers (paths, constraints, prior findings).' },
                plan: { type: 'string', description: 'Optional caller-authored plan as JSON text: a top-level object with a tasks array of {id,title,role,prompt,dependsOn,acceptance,critical,verify,outputSchema,route}. A task route {provider,model,reasoningEffort,maxTokens} wins over role/rule/default routing. Skips the planner stage.' },
                runId: { type: 'string', description: 'Suggested run id (lower-case slug); collides with a live run are suffixed, and a unique one is generated when omitted.' },
                wait: { type: 'string', enum: ['await', 'background'], description: 'await (default) blocks this call until the run settles; background returns the run id immediately.' },
                maxParallel: { type: 'integer', description: 'Per-call override: concurrent workers (default from config).' },
                maxActivations: { type: 'integer', description: 'Per-call override: total subagent activations allowed.' },
                maxTasks: { type: 'integer', description: 'Per-call override: hard task ceiling — the plan is rejected, not truncated, above it.' },
                timeoutMs: { type: 'integer', description: 'Per-call override: per-activation timeout in milliseconds.' },
                maxAttempts: { type: 'integer', description: 'Per-call override: attempts per task (default 2).' },
                maxReplans: { type: 'integer', description: 'Per-call override: replans after critical failures (default 1).' },
                verify: { type: 'boolean', description: 'Per-call override: run a critic pass on every task result.' },
                synthesize: { type: 'boolean', description: 'Per-call override: merge task results into a final synthesis (default true).' },
            },
            required: ['goal'],
        },
        output: { schema: { type: 'string' }, render: (_args, value) => textBlocks(value) },
        async execute(rawArgs, exec) {
            const args = rawArgs;
            const parent = exec.agent;
            if (parent === undefined) {
                throw new Error('orch_run requires a calling agent (exec.agent was undefined)');
            }
            // 会话设置层（工具箱二级菜单）：显式工具参数 > 会话设置 > 插件配置。
            const session = sessionState.stateOf(parent.id);
            const effectiveWait = args.wait ?? session.waitMode;
            const effectiveMaxParallel = args.maxParallel ?? session.maxParallel;
            let plan;
            if (typeof args.plan === 'string' && args.plan.trim().length > 0) {
                try {
                    plan = clean(JSON.parse(args.plan));
                }
                catch (error) {
                    return 'plan is not valid JSON text: ' + String(error.message);
                }
            }
            const tuning = tuningForCall(tuningOverrides({ ...args, maxParallel: effectiveMaxParallel }), baseTuning);
            const { runId, settled } = startRun({
                goal: args.goal,
                ...(typeof args.context === 'string' && args.context.length > 0 ? { context: args.context } : {}),
                ...(plan !== undefined ? { plan } : {}),
                ...(typeof args.runId === 'string' && args.runId.length > 0 ? { runId: args.runId } : {}),
                tuning,
                parent,
                ...(effectiveWait === 'await' || effectiveWait === undefined ? { callerSignal: exec.signal } : {}),
            });
            if (effectiveWait !== 'background') {
                exec.signal.throwIfAborted();
                const final = await settled;
                return final.report ?? '';
            }
            return 'started orchestration ' + runId + ' in the background.'
                + ' Poll orch_status with runId ' + runId + ' after doing other work; the final report lands there and in the journal.'
                + ' Live runs now: ' + String(registry.running().length);
        },
        presentCall: (args) => ({ card: 'generic', title: 'Orchestrate', kind: 'other', rawInput: clean(args) }),
    };
    const statusTool = {
        name: 'orch_status',
        description: 'Inspect orchestrations: without runId, list live and recent runs; with runId, return the full run report (plan, task statuses, failures, synthesis).'
            + ' Works for live runs, finished in-memory runs, and journaled runs from earlier restarts.',
        parameters: {
            type: 'object',
            additionalProperties: false,
            properties: {
                runId: { type: 'string', description: 'Run id to describe; omitted lists all runs.' },
                limit: { type: 'integer', description: 'Listing size (default 20).' },
            },
            required: [],
        },
        output: { schema: { type: 'string' }, render: (_args, value) => textBlocks(value) },
        async execute(rawArgs) {
            const args = rawArgs;
            const limit = typeof args.limit === 'number' && args.limit > 0 ? Math.min(Math.floor(args.limit), 100) : 20;
            if (typeof args.runId === 'string' && args.runId.length > 0) {
                const described = registry.describe(args.runId);
                if (described !== undefined) {
                    return (described.live ? 'LIVE RUN' + String.fromCharCode(10) : '') + described.report;
                }
                const persisted = journal.read(args.runId);
                if (persisted !== undefined) {
                    return 'JOURNALED RUN' + String.fromCharCode(10) + (persisted.report ?? '');
                }
                return 'no orchestration found for runId ' + args.runId;
            }
            const lines = registry.listing(limit);
            const seen = new Set(lines.map((line) => (line.split('] ')[1] ?? '').split(' ')[0]));
            const durable = journal.list(limit).filter((entry) => !seen.has(entry.id));
            const durableLines = durable.map((entry) => '[' + entry.status + '] ' + entry.id + ' - ' + entry.goal.slice(0, 80));
            const all = [...lines, ...durableLines].slice(0, limit);
            return all.length === 0
                ? 'no orchestrations yet; start one with orch_run'
                : 'orchestrations (newest first):' + String.fromCharCode(10) + all.join(String.fromCharCode(10));
        },
        presentCall: (args) => ({ card: 'generic', title: 'Orchestration status', kind: 'read', rawInput: clean(args) }),
    };
    const cancelTool = {
        name: 'orch_cancel',
        description: 'Cancel one live orchestration by run id, or every live orchestration with runId=all. Finished runs are untouched.',
        parameters: {
            type: 'object',
            additionalProperties: false,
            properties: {
                runId: { type: 'string', description: 'Run id to cancel, or the literal all for every live run.' },
            },
            required: ['runId'],
        },
        output: { schema: { type: 'string' }, render: (_args, value) => textBlocks(value) },
        async execute(rawArgs, exec) {
            const args = rawArgs;
            exec.signal.throwIfAborted();
            if (args.runId === 'all') {
                const running = registry.running();
                for (const run of running)
                    run.cancel('cancelled via orch_cancel');
                return 'cancel signal sent to ' + String(running.length) + ' live run(s)';
            }
            const run = registry.get(args.runId);
            if (run === undefined) {
                return 'no live orchestration named ' + args.runId + ' (check orch_status; finished runs cannot be cancelled)';
            }
            run.cancel('cancelled via orch_cancel');
            return 'cancel signal sent to ' + args.runId + '; in-flight children stop at their next checkpoint';
        },
        presentCall: (args) => ({ card: 'generic', title: 'Cancel orchestration', kind: 'other', rawInput: clean(args) }),
    };
    const orchestratorVisible = {
        when: ({ agent }) => agent === undefined || sessionState.stateOf(agent.id).enabled,
    };
    ctx.tools.register(runTool, orchestratorVisible);
    ctx.tools.register(statusTool);
    ctx.tools.register(cancelTool);
    // ---- system-prompt/assemble 注入（会话级开关开启 → 委派纪律常驻提示）----
    // prepend: true 把监听器放到 waterfall 最外层：await next() 拿到下游拼装完成的
    // 完整结果后改写 sections。门控与工具可见性同源（sessionState.stateOf(agent.id)）：
    // 未开启的会话拿到与改动前逐字节相同的 prompt，零注入文本。
    // 宿主签名是 (assembly, context, next)：next 恒为最后一个实参。旧写法把参数命名为
    // (context, next)，实际拿到的是 (assembledPrompt, assembleContext)——await next() 调的是
    // 装配结果对象，直接 TypeError，把整条 assemble 瀑布打断。拿不到 context 时静默跳过注入。
    ctx.on('system-prompt/assemble', async (_assembly, context, next) => {
        const result = await next();
        const agent = context?.agent;
        if (agent === undefined || typeof agent.id !== 'string' || agent.id === '')
            return result;
        if (sessionState.stateOf(agent.id).enabled !== true)
            return result;
        const sections = Array.isArray(result.sections) ? result.sections : [];
        return { ...result, sections: [...sections, { name: ORCHESTRATOR_MODE_SECTION, text: ORCHESTRATOR_MODE_PROMPT }] };
    }, { prepend: true });
    // ---- dsh-workbench 面板（属主契约：/status /action /menu）----
    // 工作箱只画通用件；这三条路由是它与本插件之间的 HTTP 契约（浏览器 Settings 页
    // 另有 settings/sessions/runs 三条，见下方）。webServer 经 inject 声明（见文件头
    // export const inject）：apply 时保证就绪。
    const webServer = ctx.webServer;
    if (webServer === undefined || typeof webServer.register !== 'function') {
        log('webServer 服务不可用：工作箱面板路由未挂载（本会话仍可用 orch_* 工具）');
    }
    if (webServer !== undefined && typeof webServer.register === 'function') {
        const register = (path, handler) => {
            ctx.effect(() => webServer.register({
                kind: 'exact',
                path,
                handler: (req, res) => {
                    const json = jsonOf(res);
                    Promise.resolve(handler(req, res, json)).catch((cause) => json(500, { error: 'orchestrator 路由内部错误：' + String(cause.message) }));
                },
            }), 'dsh-orchestrator: ' + path);
        };
        // ── llm 目录 / 模型元数据缓存：菜单每 3s 轮询一次 spec，绝不能每次都真查 llm ──
        const CATALOG_TTL_MS = 60_000;
        const MODEL_INFO_TTL_MS = 120_000;
        let catalogCache = { groups: [] };
        let catalogAt = 0;
        const modelInfoCache = new Map();
        // 可用子代理后端：菜单下拉与 Settings 路由回显共用（无 subagents 服务的环境得 []）。
        const availableBackends = () => {
            try {
                const service = ctx.subagents;
                if (service === undefined)
                    return [];
                return ['spawn', 'fork'].filter((name) => service.getProvider(name) !== undefined);
            }
            catch {
                return [];
            }
        };
        // provider/model 目录（60s 缓存）：工作箱菜单与 Settings 页下拉共用同源同缓存。
        const buildCatalog = async () => {
            if (Date.now() - catalogAt < CATALOG_TTL_MS)
                return catalogCache;
            const llm = (() => {
                try {
                    return ctx.get('llm');
                }
                catch {
                    return undefined;
                }
            })();
            if (llm === undefined || typeof llm.listProviders !== 'function' || typeof llm.listModels !== 'function') {
                return { groups: [], error: 'llm 服务不可用：无法列出模型' };
            }
            const groups = [];
            let error;
            try {
                for (const info of llm.listProviders() ?? []) {
                    const provider = String(info?.id ?? '');
                    if (provider === '')
                        continue;
                    try {
                        const models = ((await llm.listModels?.(provider)) ?? []).map((model) => ({
                            id: String(model?.id ?? ''),
                            ...(typeof model?.name === 'string' ? { name: model.name } : {}),
                        })).filter((model) => model.id !== '');
                        groups.push({ id: provider, name: String(info?.name ?? provider), models });
                    }
                    catch { /* 单个 provider 失败不拖垮目录 */ }
                }
            }
            catch (cause) {
                error = '列 provider 失败：' + String(cause.message);
            }
            catalogCache = { groups: groups.filter((group) => group.models.length > 0), ...(error !== undefined ? { error } : {}) };
            catalogAt = Date.now();
            return catalogCache;
        };
        const menu = attachWorkbenchMenu({
            state: sessionState,
            catalog: buildCatalog,
            modelInfo: async (provider, model) => {
                const key = provider + '::' + model;
                const hit = modelInfoCache.get(key);
                if (hit !== undefined && Date.now() - hit.at < MODEL_INFO_TTL_MS)
                    return { efforts: hit.efforts };
                const llm = (() => {
                    try {
                        return ctx.get('llm');
                    }
                    catch {
                        return undefined;
                    }
                })();
                let efforts = null;
                if (llm !== undefined && typeof llm.resolveModelInfo === 'function') {
                    try {
                        const info = await llm.resolveModelInfo(provider, model);
                        const raw = info?.reasoning?.efforts;
                        efforts = Array.isArray(raw)
                            ? raw.map((item) => String(typeof item === 'string' ? item : item?.id ?? '')).filter((id) => id !== '')
                            : null;
                        if (efforts !== null && efforts.length === 0)
                            efforts = null;
                    }
                    catch { /* 元数据拿不到：null，面板只留「模型默认」 */ }
                }
                modelInfoCache.set(key, { at: Date.now(), efforts });
                return { efforts };
            },
            backends: availableBackends,
        });
        const statusPayload = (sessionId) => {
            const settings = sessionState.stateOf(sessionId);
            const running = settings.enabled;
            return {
                running,
                phase: running ? 'running' : 'off',
                note: settings.route !== undefined
                    ? '子代理默认 ' + settings.route.provider + ' / ' + settings.route.model
                    : baseTuning.routing.default !== undefined
                        ? '子代理默认（全局） ' + baseTuning.routing.default.provider + ' / ' + baseTuning.routing.default.model
                        : '子代理沿用插件配置',
                hint: running
                    ? '拨关后本会话记住关闭状态（orch_status / orch_cancel 仍在）'
                    : '新会话默认关闭；拨开即对本会话启用并记住选择',
                nativeGuard: {
                    mode: settings.nativeGuard ?? 'guard',
                    intercepted: nativeGuardCounts.get(sessionId) ?? 0,
                },
                menu: { route: '/dsh-orchestrator/menu', label: '子代理设置' },
                ...(sessionState.error !== undefined ? { storeError: sessionState.error } : {}),
            };
        };
        register('/dsh-orchestrator/status', (req, res, json) => {
            if (req.method !== 'GET' && req.method !== 'HEAD')
                return json(405, { error: 'Method Not Allowed' });
            const sessionId = queryOf(req, 'sessionId');
            if (sessionId === '')
                return json(400, { error: '需要 sessionId 查询参数' });
            return json(200, statusPayload(sessionId));
        });
        register('/dsh-orchestrator/action', async (req, res, json) => {
            if (req.method !== 'POST')
                return json(405, { error: 'Method Not Allowed' });
            if (!sameOrigin(req))
                return json(403, { error: 'cross-origin request rejected' });
            const body = await readBody(req);
            if (!body.ok)
                return json(400, { error: body.error });
            let parsed;
            try {
                parsed = JSON.parse(body.text === '' ? '{}' : body.text);
            }
            catch {
                return json(400, { error: 'body 不是合法 JSON' });
            }
            const sessionId = typeof parsed.sessionId === 'string' ? parsed.sessionId : '';
            if (sessionId === '')
                return json(400, { error: 'sessionId 必填' });
            if (typeof parsed.enabled !== 'boolean')
                return json(400, { error: 'enabled 必须是布尔值' });
            sessionState.setEnabled(sessionId, parsed.enabled);
            return json(200, { ok: true, ...statusPayload(sessionId) });
        });
        register('/dsh-orchestrator/menu', async (req, res, json) => {
            if (req.method === 'GET' || req.method === 'HEAD') {
                const sessionId = queryOf(req, 'sessionId');
                if (sessionId === '')
                    return json(400, { error: '需要 sessionId 查询参数' });
                try {
                    return json(200, await menu.buildSpec(sessionId));
                }
                catch (cause) {
                    return json(500, { error: '菜单生成失败：' + String(cause.message) });
                }
            }
            if (req.method !== 'POST')
                return json(405, { error: 'Method Not Allowed' });
            if (!sameOrigin(req))
                return json(403, { error: 'cross-origin request rejected' });
            const body = await readBody(req);
            if (!body.ok)
                return json(400, { error: body.error });
            let parsed;
            try {
                parsed = JSON.parse(body.text === '' ? '{}' : body.text);
            }
            catch {
                return json(400, { error: 'body 不是合法 JSON' });
            }
            try {
                return json(200, await menu.applyOp(parsed));
            }
            catch (cause) {
                const status = typeof cause.menuStatus === 'number'
                    ? cause.menuStatus
                    : 500;
                return json(status, { error: String(cause.message) });
            }
        });
        // ── 浏览器 Settings 页三条数据路由：全局覆盖（settings）、会话列表（sessions）、运行史（runs）──
        // 与属主契约同款纪律：GET/HEAD 只读；POST 一律 sameOrigin 403 + readBody 400 +
        // JSON.parse 失败 400；输出统一经 clean() 深净化（exactOptionalPropertyTypes 下不落 undefined 键）。
        // settings 视图：effective（当下生效）+ stored（settings.json 显式覆盖）+ bundle（cordis.patch.yml）。
        const settingsPayload = () => clean({
            effective: {
                provider: effectiveProvider,
                maxDepth: effectiveMaxDepth ?? null,
                history: registry.historyLimit,
                dataDir,
                defaults: baseTuning.defaults,
                limits: baseTuning.limits,
                routing: baseTuning.routing,
            },
            stored: settingsStore.snapshot(),
            bundle: {
                provider: config.provider ?? 'spawn',
                maxDepth: config.maxDepth ?? null,
                history: config.history ?? 20,
                defaults: config.defaults ?? {},
                limits: config.limits ?? {},
                routing: config.routing ?? { roles: {}, rules: [] },
            },
            backends: availableBackends(),
            ...(settingsStore.error !== undefined ? { storeError: settingsStore.error } : {}),
        });
        register('/dsh-orchestrator/settings', async (req, res, json) => {
            if (req.method === 'GET' || req.method === 'HEAD') {
                // catalog（60s 缓存，与工作箱菜单同源）：Settings 页「默认子代理路由」下拉的数据源。
                let catalog;
                try {
                    catalog = await buildCatalog();
                }
                catch {
                    catalog = { groups: [], error: 'llm 服务不可用：无法列出模型' };
                }
                return json(200, { ...settingsPayload(), catalog: clean(catalog) });
            }
            if (req.method !== 'POST')
                return json(405, { error: 'Method Not Allowed' });
            if (!sameOrigin(req))
                return json(403, { error: 'cross-origin request rejected' });
            const body = await readBody(req);
            if (!body.ok)
                return json(400, { error: body.error });
            let parsed;
            try {
                parsed = JSON.parse(body.text === '' ? '{}' : body.text);
            }
            catch {
                return json(400, { error: 'body 不是合法 JSON' });
            }
            const op = typeof parsed['op'] === 'string' ? parsed['op'] : '';
            if (op !== 'patch' && op !== 'clear' && op !== 'refresh') {
                return json(400, { error: 'op 必须是 patch / clear / refresh' });
            }
            try {
                if (op === 'patch') {
                    settingsStore.patch(parsed['patch']);
                    resyncFromStore();
                }
                else if (op === 'clear') {
                    settingsStore.clear();
                    resyncFromStore();
                }
                // refresh：只回显当前生效值，不写盘。
                return json(200, { ok: true, ...settingsPayload() });
            }
            catch (cause) {
                if (cause instanceof SettingsError)
                    return json(cause.status, { error: cause.message });
                return json(500, { error: 'settings 路由内部错误：' + String(cause.message) });
            }
        });
        // sessions 视图：全部带显式覆盖的会话（id 排序）+ 各自生效设置；单会话视图给 POST 回显。
        const sessionsView = () => clean({
            sessions: sessionState.list().map((entry) => ({ sessionId: entry.sessionId, ...entry.settings })),
            ...(sessionState.error !== undefined ? { storeError: sessionState.error } : {}),
        });
        const sessionView = (sessionId) => clean({ sessionId, ...sessionState.stateOf(sessionId) });
        register('/dsh-orchestrator/sessions', async (req, res, json) => {
            if (req.method === 'GET' || req.method === 'HEAD')
                return json(200, sessionsView());
            if (req.method !== 'POST')
                return json(405, { error: 'Method Not Allowed' });
            if (!sameOrigin(req))
                return json(403, { error: 'cross-origin request rejected' });
            const body = await readBody(req);
            if (!body.ok)
                return json(400, { error: body.error });
            let parsed;
            try {
                parsed = JSON.parse(body.text === '' ? '{}' : body.text);
            }
            catch {
                return json(400, { error: 'body 不是合法 JSON' });
            }
            const sessionId = typeof parsed['sessionId'] === 'string' ? parsed['sessionId'] : '';
            if (sessionId === '')
                return json(400, { error: 'sessionId 必填' });
            if (sessionId === '__proto__' || sessionId === 'constructor' || sessionId === 'prototype') {
                return json(400, { error: 'sessionId 不能是保留名：' + sessionId });
            }
            const op = typeof parsed['op'] === 'string' ? parsed['op'] : '';
            if (op !== 'set' && op !== 'clear')
                return json(400, { error: 'op 必须是 set / clear' });
            try {
                if (op === 'clear') {
                    sessionState.clear(sessionId);
                    return json(200, { ok: true, session: sessionView(sessionId), ...sessionsView() });
                }
                // op=set：可选字段，缺省=不动、null/空串=清除、非法=400（带字段名）。
                // 未知字段名先整体拒绝，避免把拼写错误静默吞掉。
                const KNOWN_FIELDS = new Set([
                    'enabled', 'backend', 'route', 'effort', 'maxParallel', 'waitMode', 'nativeGuard', 'fallbacks',
                ]);
                for (const key of Object.keys(parsed)) {
                    if (key !== 'sessionId' && key !== 'op' && !KNOWN_FIELDS.has(key)) {
                        throw new SettingsError('不认识的字段：' + key);
                    }
                }
                // ---- 校验阶段：全部通过才落盘（非法值 400，存储不动）----
                const rawEnabled = parsed['enabled'];
                let nextEnabled;
                if (rawEnabled !== undefined) {
                    if (typeof rawEnabled !== 'boolean')
                        throw new SettingsError('enabled 必须是布尔值');
                    nextEnabled = rawEnabled;
                }
                const rawBackend = parsed['backend'];
                let clearBackend = false;
                let nextBackend;
                if (rawBackend !== undefined) {
                    if (rawBackend === null)
                        clearBackend = true;
                    else if (typeof rawBackend !== 'string')
                        throw new SettingsError('backend 必须是字符串');
                    else {
                        const trimmed = rawBackend.trim();
                        if (trimmed === '')
                            clearBackend = true;
                        else
                            nextBackend = trimmed;
                    }
                }
                const rawRoute = parsed['route'];
                let clearRoute = false;
                let nextRoute;
                if (rawRoute !== undefined) {
                    if (rawRoute === null)
                        clearRoute = true;
                    else {
                        if (typeof rawRoute !== 'object' || rawRoute === null || Array.isArray(rawRoute)) {
                            throw new SettingsError('route 必须是 {provider, model} 对象');
                        }
                        const fields = rawRoute;
                        for (const key of Object.keys(fields)) {
                            if (key !== 'provider' && key !== 'model')
                                throw new SettingsError('route 不认识的键：' + key);
                        }
                        const provider = typeof fields['provider'] === 'string' ? fields['provider'].trim() : '';
                        const model = typeof fields['model'] === 'string' ? fields['model'].trim() : '';
                        if (provider === '' || model === '')
                            throw new SettingsError('route.provider / route.model 必须是非空字符串');
                        nextRoute = { provider, model };
                    }
                }
                const rawEffort = parsed['effort'];
                let clearEffort = false;
                let nextEffort;
                if (rawEffort !== undefined) {
                    if (rawEffort === null)
                        clearEffort = true;
                    else if (typeof rawEffort !== 'string')
                        throw new SettingsError('effort 必须是字符串');
                    else {
                        const trimmed = rawEffort.trim();
                        if (trimmed === '')
                            clearEffort = true;
                        else if (!/^[a-z][a-z0-9-]{0,23}$/.test(trimmed))
                            throw new SettingsError('不认识的思考档位：' + trimmed);
                        else
                            nextEffort = trimmed;
                    }
                }
                const rawMaxParallel = parsed['maxParallel'];
                let clearMaxParallel = false;
                let nextMaxParallel;
                if (rawMaxParallel !== undefined) {
                    if (rawMaxParallel === null)
                        clearMaxParallel = true;
                    else {
                        if (typeof rawMaxParallel !== 'number' || !Number.isInteger(rawMaxParallel) || rawMaxParallel < 1 || rawMaxParallel > 8) {
                            throw new SettingsError('maxParallel 必须是 1..8 的整数');
                        }
                        nextMaxParallel = rawMaxParallel;
                    }
                }
                const rawWaitMode = parsed['waitMode'];
                let clearWaitMode = false;
                let nextWaitMode;
                if (rawWaitMode !== undefined) {
                    if (rawWaitMode === null || rawWaitMode === '')
                        clearWaitMode = true;
                    else if (rawWaitMode !== 'await' && rawWaitMode !== 'background')
                        throw new SettingsError('waitMode 必须是 await 或 background');
                    else
                        nextWaitMode = rawWaitMode;
                }
                const rawNativeGuard = parsed['nativeGuard'];
                let clearNativeGuard = false;
                let nextNativeGuard;
                if (rawNativeGuard !== undefined) {
                    if (rawNativeGuard === null || rawNativeGuard === '')
                        clearNativeGuard = true;
                    else if (rawNativeGuard !== 'guard' && rawNativeGuard !== 'off')
                        throw new SettingsError('nativeGuard 必须是 guard 或 off');
                    else
                        nextNativeGuard = rawNativeGuard;
                }
                const rawFallbacks = parsed['fallbacks'];
                let clearFallbacks = false;
                let nextFallbacks;
                if (rawFallbacks !== undefined) {
                    if (rawFallbacks === null)
                        clearFallbacks = true;
                    else {
                        if (!Array.isArray(rawFallbacks))
                            throw new SettingsError('fallbacks 必须是数组');
                        if (rawFallbacks.length === 0)
                            clearFallbacks = true;
                        else {
                            if (rawFallbacks.length > 6)
                                throw new SettingsError('fallbacks 最多 6 条');
                            const routes = [];
                            rawFallbacks.forEach((entry, index) => {
                                if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
                                    throw new SettingsError('fallbacks[' + String(index) + '] 必须是 {provider, model} 对象');
                                }
                                const fields = entry;
                                const provider = typeof fields['provider'] === 'string' ? fields['provider'].trim() : '';
                                const model = typeof fields['model'] === 'string' ? fields['model'].trim() : '';
                                if (provider === '' || model === '') {
                                    throw new SettingsError('fallbacks[' + String(index) + '].provider / .model 必须是非空字符串');
                                }
                                routes.push({ provider, model });
                            });
                            nextFallbacks = routes;
                        }
                    }
                }
                // ---- 应用阶段（顺序固定；route 变更且本次未带 effort 时联动清档位）----
                const prevRoute = sessionState.stateOf(sessionId).route;
                if (nextEnabled !== undefined)
                    sessionState.setEnabled(sessionId, nextEnabled);
                if (rawBackend !== undefined)
                    sessionState.setBackend(sessionId, clearBackend ? undefined : nextBackend);
                if (rawRoute !== undefined)
                    sessionState.setRoute(sessionId, clearRoute ? undefined : nextRoute);
                if (rawEffort !== undefined) {
                    sessionState.setReasoningEffort(sessionId, clearEffort ? undefined : nextEffort);
                }
                else if (rawRoute !== undefined) {
                    // 镜像 workbench 菜单的 route set：换 route（provider/model 与已存不同）或
                    // 清除 route 后，旧档位多半不再适用，立即清掉防 UNSUPPORTED_REASONING_EFFORT 硬错。
                    const changed = clearRoute ||
                        prevRoute?.provider !== nextRoute?.provider ||
                        prevRoute?.model !== nextRoute?.model;
                    if (changed && sessionState.stateOf(sessionId).reasoningEffort !== undefined) {
                        sessionState.setReasoningEffort(sessionId, undefined);
                    }
                }
                if (rawMaxParallel !== undefined)
                    sessionState.setMaxParallel(sessionId, clearMaxParallel ? undefined : nextMaxParallel);
                if (rawWaitMode !== undefined)
                    sessionState.setWaitMode(sessionId, clearWaitMode ? undefined : nextWaitMode);
                if (rawNativeGuard !== undefined)
                    sessionState.setNativeGuard(sessionId, clearNativeGuard ? undefined : nextNativeGuard);
                if (rawFallbacks !== undefined)
                    sessionState.setFallbacks(sessionId, clearFallbacks ? undefined : nextFallbacks);
                return json(200, { ok: true, session: sessionView(sessionId), ...sessionsView() });
            }
            catch (cause) {
                if (cause instanceof SettingsError)
                    return json(cause.status, { error: cause.message });
                return json(500, { error: 'sessions 路由内部错误：' + String(cause.message) });
            }
        });
        // runs 视图：live 与内存 finished 的紧凑行 + 期刊目录原样条目（供 Settings 页列表）。
        const runSummary = (record, live) => {
            const tasks = Object.values(record.tasks ?? {});
            const startedAt = record.startedAt ?? record.createdAt;
            const endedAt = record.endedAt;
            return {
                id: record.id,
                goal: record.goal,
                status: live ? 'running' : record.status,
                startedAt,
                ageMs: (endedAt ?? Date.now()) - startedAt,
                tasksDone: tasks.filter((task) => task.status === 'succeeded').length,
                tasksTotal: tasks.length,
                trigger: record.trigger?.name ?? null,
                ...(live ? { endedAt: null } : endedAt !== undefined ? { endedAt } : {}),
            };
        };
        register('/dsh-orchestrator/runs', async (req, res, json) => {
            if (req.method === 'GET' || req.method === 'HEAD') {
                const runId = queryOf(req, 'runId');
                if (runId !== '') {
                    const described = registry.describe(runId);
                    if (described !== undefined) {
                        return json(200, clean({
                            runId,
                            live: described.live,
                            record: described.record,
                            plan: described.plan ?? null,
                            report: described.report,
                        }));
                    }
                    const persisted = journal.read(runId);
                    if (persisted !== undefined) {
                        return json(200, clean({
                            runId,
                            live: false,
                            record: persisted,
                            plan: persisted.plan ?? null,
                            report: persisted.report ?? '',
                        }));
                    }
                    return json(404, { error: 'runId 不存在：' + runId });
                }
                const rawLimit = queryOf(req, 'limit');
                const parsedLimit = Number(rawLimit);
                const limit = rawLimit !== '' && Number.isInteger(parsedLimit) && parsedLimit >= 1 && parsedLimit <= 100 ? parsedLimit : 20;
                return json(200, clean({
                    live: registry.running().map((run) => runSummary(run.record, true)),
                    finished: registry.history(limit).map((record) => runSummary(record, false)),
                    journal: journal.list(limit),
                    dataDir,
                    historyLimit: registry.historyLimit,
                }));
            }
            if (req.method !== 'POST')
                return json(405, { error: 'Method Not Allowed' });
            if (!sameOrigin(req))
                return json(403, { error: 'cross-origin request rejected' });
            const body = await readBody(req);
            if (!body.ok)
                return json(400, { error: body.error });
            let parsed;
            try {
                parsed = JSON.parse(body.text === '' ? '{}' : body.text);
            }
            catch {
                return json(400, { error: 'body 不是合法 JSON' });
            }
            const runId = typeof parsed['runId'] === 'string' ? parsed['runId'] : '';
            if (runId === '')
                return json(400, { error: 'runId 必填（具体 run id 或 all）' });
            if (runId === 'all') {
                const running = registry.running();
                const cancelled = running.map((run) => run.record.id);
                for (const run of running)
                    run.cancel('web settings');
                // 刚 cancel 的 run 要等引擎 settle 才离开注册表；“剩余 live 数”按 id 剔除它们。
                return json(200, {
                    ok: true,
                    cancelled,
                    running: registry.running().filter((run) => !cancelled.includes(run.record.id)).length,
                });
            }
            const run = registry.get(runId);
            if (run === undefined)
                return json(404, { error: 'run ' + runId + ' 不在运行中（只能取消 live run）' });
            run.cancel('web settings');
            return json(200, {
                ok: true,
                cancelled: [runId],
                running: registry.running().filter((entry) => entry.record.id !== runId).length,
            });
        });
        log('工作箱路由就绪：/dsh-orchestrator/{status,action,menu,settings,sessions,runs}');
    }
    // ---- opt-in session-event triggers ----
    const firedTriggers = new Map();
    const triggerRules = Array.isArray(config.triggers) ? config.triggers : [];
    if (triggerRules.length > 0) {
        ctx.on('session/event', (session, event) => {
            const record = event;
            if (record?.type !== 'user/message')
                return;
            const sourceKind = record.data?.source?.kind;
            const text = (record.data?.content ?? [])
                .filter((block) => block?.type === 'text')
                .map((block) => block.text ?? '')
                .join(' ');
            for (const trigger of triggerRules) {
                const allowed = trigger.source ?? ['user'];
                if (!allowed.includes(sourceKind))
                    continue;
                if (!text.toLowerCase().includes(trigger.textIncludes.toLowerCase()))
                    continue;
                const triggerName = trigger.name ?? trigger.textIncludes;
                if (sessionState.stateOf(session.id).enabled !== true)
                    continue;
                const agent = ctx.agents?.get(session.id);
                if (agent === undefined) {
                    log('trigger ' + triggerName + ' matched session ' + session.id + ' but no live agent owns it');
                    continue;
                }
                const started = startRun({
                    goal: trigger.goal,
                    ...(trigger.context !== undefined ? { context: trigger.context } : {}),
                    tuning: baseTuning,
                    parent: agent,
                    triggerName,
                });
                // The once-quota is only consumed after a run actually started.
                if (trigger.once !== false) {
                    const sessions = firedTriggers.get(triggerName) ?? new Set();
                    sessions.add(session.id);
                    firedTriggers.set(triggerName, sessions);
                }
                log('trigger ' + triggerName + ' started run ' + started.runId + ' from session ' + session.id);
            }
        });
    }
    return () => {
        for (const run of registry.running())
            run.cancel('plugin unloaded');
    };
}
// 注意：**不要**加 `export default apply`。cordis loader 的 unwrapExports 是
// `exports.default ?? exports`——只要模块带 default 导出，具名的 name/inject/Config/apply
// 就会被整个丢弃，插件退化成裸函数立即应用：inject 失传 → apply 抢跑 webServer 启动 →
// 工作箱路由永不挂载（2026-11-21 灰行事故根因；对照 admin-channel / inject-switch / workbench
// 全部无 default 导出）。host-selftest 有对应断言防回归。
