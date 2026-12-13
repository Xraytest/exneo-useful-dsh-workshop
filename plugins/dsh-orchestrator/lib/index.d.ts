import z from '@deepseek-ai/schemastery';
import type { Context } from '@deepseek-ai/cordis';
import { type OrchestratorEvent } from './core/types.js';
export declare const name = "dsh-orchestrator";
export declare const inject: string[];
declare module '@deepseek-ai/cordis' {
    interface Events {
        /** One orchestration started. @mode emit */
        'orchestrator/run-start'(payload: {
            runId: string;
            goal: string;
        }): void;
        /** One orchestration settled. @mode emit */
        'orchestrator/run-end'(payload: {
            runId: string;
            status: string;
        }): void;
        /** Raw engine event stream for observers and UI tails. @mode emit */
        'orchestrator/event'(event: OrchestratorEvent): void;
        /** dsh-system-prompt waterfall: rewrite the fully assembled prompt. @mode waterfall */
        'system-prompt/assemble'(assembly: AssembledPromptLike, context: AssembleContextLike, next: () => Promise<AssembledPromptLike>): Promise<AssembledPromptLike>;
    }
}
/**
 * 逐字节注入文本：仅当会话级 Orchestrator mode 开关开启时，追加到 system-prompt
 * waterfall 最终结果的 sections 尾部（section 名见 ORCHESTRATOR_MODE_SECTION）。
 */
export declare const ORCHESTRATOR_MODE_PROMPT = "Orchestrator mode \u5DF2\u5F00\u542F\uFF1A\u5B9E\u8D28\u6027\u591A\u6B65\u5DE5\u4F5C\u5FC5\u987B\u7ECF orch_run \u59D4\u6D3E\uFF08\u89C4\u5212\u2192\u5E76\u884C\u5B50\u4EE3\u7406\u2192\u7EFC\u5408\uFF09\uFF1B\u4E3B\u6A21\u578B\u53EA\u8D1F\u8D23\u62C6\u89E3\u3001\u59D4\u6D3E\u3001\u9A8C\u6536\u4E0E\u6574\u5408\uFF0C\u4E0D\u505A\u6587\u4EF6\u7EA7\u626B\u63CF/\u957F\u94FE\u8DEF\u8C03\u67E5/\u591A\u6B65\u6784\u5EFA\u7684\u4EB2\u81EA\u52A8\u624B\uFF1B\u7410\u788E\u95EE\u7B54\u4E0E\u5355\u5DE5\u5177\u67E5\u8BE2\u53EF\u76F4\u63A5\u56DE\u7B54\uFF1B\u957F\u4EFB\u52A1\u4F18\u5148 wait=background \u540E\u7528 orch_status \u8F6E\u8BE2\u3002";
export declare const ORCHESTRATOR_MODE_SECTION = "dsh-orchestrator:orchestrator-mode";
/** 结构化最小视图：dsh-system-prompt 的 assemble 上下文（agent 可缺省）。 */
interface AssembleContextLike {
    agent?: {
        id?: string;
        session?: {
            id?: string;
            header?: {
                cwd?: string;
            };
        };
    };
}
/** 结构化最小视图：waterfall 传递的已拼装 prompt（sections 可缺省）。 */
interface AssembledPromptLike {
    sections: {
        name: string;
        text: string;
        interpolate?: boolean;
    }[];
    contexts: {
        name: string;
        text: string;
        interpolate?: boolean;
    }[];
    variables: Record<string, string | undefined>;
}
/** One route override: provider, model, reasoning effort, and/or output tokens. */
export interface RouteOptions {
    provider?: string;
    model?: string;
    reasoningEffort?: string;
    maxTokens?: number;
}
/** One opt-in session-event trigger: matching user text starts a background run. */
export interface TriggerRule {
    name?: string;
    textIncludes: string;
    source?: Array<'user' | 'schedule'>;
    goal: string;
    context?: string;
    once?: boolean;
}
/** Plugin configuration; every field except the provider is optional. */
export interface Config {
    provider: string;
    maxDepth?: number | 'provider-managed';
    dataDir?: string;
    history: number;
    defaults: {
        timeoutMs?: number;
        maxAttempts?: number;
        verify?: boolean;
        maxParallel?: number;
        maxReplans?: number;
        maxPlanRepairs?: number;
        synthesize?: boolean;
        dependencyContextChars?: number;
    };
    limits: {
        maxWallMs?: number;
        maxActivations?: number;
        maxTasks?: number;
        maxOutputChars?: number;
        maxTokens?: number;
    };
    routing: {
        roles?: Record<string, RouteOptions>;
        rules?: Array<{
            name?: string;
            match: {
                role?: string;
                taskId?: string;
                titleIncludes?: string;
            };
            route: RouteOptions;
        }>;
        default?: RouteOptions;
        fallbacks?: RouteOptions[];
    };
    triggers?: TriggerRule[];
}
export declare const Config: z<Config>;
export declare function apply(ctx: Context, config: Config): () => void;
export {};
