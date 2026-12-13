/**
 * 原生 subagent 通道防护（Orchestrator mode 打开的会话）：
 * 不带显式 provider/model 的原生 `subagent` / `subagent_fork` 调用会继承主模型、
 * 绕过本会话或全局的子代理路由，因此在预执行层拒绝，并给出可操作的改用指引
 * （单发快活：按回显路由显式 provider/model 重调；实质性多步任务：orch_run）。
 * 路由回显优先会话级选择，其次全局 routing.default（routeSource 标注来源）。
 *
 * 纯判定逻辑、无 IO：视图由调用方（src/index.ts 的预执行监听）从 SessionState
 * 组装，决定结果为 allow（带 why）或 deny（带面向模型的 reason）。
 * @module dsh-orchestrator/dsh/native-guard
 */
export declare const NATIVE_SUBAGENT_TOOLS: ReadonlySet<string>;
/** 防护判定所需的会话视图（由 SessionState.stateOf 折叠而来，route 为空时调用方可叠加全局默认）。 */
export interface NativeGuardView {
    enabled: boolean;
    nativeGuard?: 'guard' | 'off';
    route?: {
        provider: string;
        model: string;
    };
    /** route 的来源：会话级选择，还是全局 routing.default 的投影。仅影响提示文案。 */
    routeSource?: 'session' | 'global';
}
export type GuardDecision = {
    kind: 'allow';
    why: 'off' | 'disabled' | 'explicit' | 'foreign' | 'no-agent';
} | {
    kind: 'deny';
    reason: string;
};
/**
 * 判定一次原生 subagent 调用是放行还是拒绝。分支顺序即优先级：
 * 非原生工具 → 无会话 → 未启用 Orchestrator → 会话选择不干预 → 显式 provider/model → 拒绝。
 */
export declare const decideGuard: (view: NativeGuardView, toolName: string, args: Record<string, unknown> | undefined, hasAgent: boolean) => GuardDecision;
