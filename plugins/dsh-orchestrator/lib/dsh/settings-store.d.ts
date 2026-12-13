import type { RoutingConfig } from '../core/types.js';
/**
 * The explicit overrides kept in settings.json. Mirrors the plugin Config
 * minus dataDir/triggers (those stay bundle-only); every field is optional
 * and omitted means "inherit the bundle value".
 */
export interface StoredSettings {
    readonly provider?: string;
    readonly maxDepth?: number | 'provider-managed';
    readonly history?: number;
    readonly defaults?: {
        readonly timeoutMs?: number;
        readonly maxAttempts?: number;
        readonly verify?: boolean;
        readonly maxParallel?: number;
        readonly maxReplans?: number;
        readonly maxPlanRepairs?: number;
        readonly synthesize?: boolean;
        readonly dependencyContextChars?: number;
    };
    readonly limits?: {
        readonly maxWallMs?: number;
        readonly maxActivations?: number;
        readonly maxTasks?: number;
        readonly maxOutputChars?: number;
        readonly maxTokens?: number;
    };
    readonly routing?: RoutingConfig;
}
/** A validation failure the HTTP route maps onto its status code. */
export declare class SettingsError extends Error {
    readonly status: number;
    constructor(message: string, status?: number);
}
export declare class SettingsStore {
    private readonly file;
    private readonly log?;
    private doc;
    private loadError;
    constructor(file: string, log?: ((message: string, error?: unknown) => void) | undefined);
    private reload;
    private persist;
    /** A validated deep copy of the explicit overrides (in-memory view). */
    snapshot(): StoredSettings;
    get error(): string | undefined;
    /**
     * Merge one patch over the stored overrides. `null` deletes a key; invalid
     * values throw SettingsError without touching state. Reloads the file
     * first so sibling processes keep their edits (read-before-write merge).
     */
    patch(raw: unknown): StoredSettings;
    /** Drop every override; the bundle config takes over again. */
    clear(): StoredSettings;
}
