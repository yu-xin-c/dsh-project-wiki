import type { Context } from '@deepseek-ai/cordis';
export declare const name = "dsh-project-wiki";
export declare const inject: string[];
export interface Config {
    readonly directory?: string;
    readonly maxPages?: number;
    /** When true, agents can only read the Wiki; propose/import/apply tools are not installed. */
    readonly readonly?: boolean;
    /** Persist redacted user/model turn notes for later review or consolidation. */
    readonly captureDrafts?: boolean;
    /** When true, session notes are consolidated into review proposals by the agent's own model. */
    readonly autoDraft?: boolean;
    /** Min idle time after the last turn before auto-draft consolidation may run. */
    readonly draftIdleMs?: number;
    readonly draftIntervalMs?: number;
    readonly draftTimeoutMs?: number;
    readonly draftMaxProposals?: number;
    /** Provider/model override for auto-draft; both must be set together, otherwise the session route is used. */
    readonly draftProvider?: string;
    readonly draftModel?: string;
}
export declare const Config: any;
export declare function needsHumanApproval(exec: {
    readonly name: string;
    readonly signal: AbortSignal;
}, mounted: boolean): boolean;
export declare function humanApprovalReason(toolName: string): string;
/** Mount the workspace Wiki authority, root-Agent tools, and Web RPC. */
export declare function apply(ctx: Context, rawConfig: Config): void;
