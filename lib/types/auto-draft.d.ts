import { type TurnContext } from './drafts.ts';
import type { AssemblerLike } from './llm-assembler.ts';
import type { WikiService } from './service.ts';
import type { WikiNoteEntry, WikiProposalInput } from './types.ts';
/**
 * Auto-draft consolidation (Codex's "memories" generation layer).
 *
 * On a cooldown, accumulated workspace notes are framed as JSON and sent to
 * the agent's own model, which extracts durable knowledge as strict JSON.
 * Extracted items become review proposals — the human-gated approval chain is
 * untouched. A durable per-session cursor prevents re-consuming notes, and a
 * failed model call leaves the cursor untouched so the notes are retried.
 */
export interface AutoDraftOptions {
    readonly enabled: boolean;
    /** Min time since the last turn before consolidation may run (Codex waits for idle sessions). */
    readonly idleMs: number;
    readonly minIntervalMs: number;
    readonly timeoutMs: number;
    readonly maxProposals: number;
    readonly maxOutputTokens: number;
    readonly maxInputBytes: number;
    readonly provider?: string;
    readonly model?: string;
}
/** True when the workspace has been idle long enough and the cooldown elapsed. */
export declare function shouldConsolidate(params: {
    readonly now: number;
    readonly lastActivityAt: number;
    readonly lastRunAt: number;
    readonly idleMs: number;
    readonly minIntervalMs: number;
}): boolean;
/** Exponential backoff for quota/rate-limit failures, bounded by `capMs`. */
export declare function nextBackoffMs(attempt: number, baseMs: number, capMs: number): number;
/** Machine-routable failure classes that mean "stop hammering the quota". */
export declare function isBackoffError(error: unknown): boolean;
interface LlmStreamOptions {
    readonly provider?: string;
    readonly model?: string;
    readonly messages: readonly unknown[];
    readonly system?: string;
    readonly maxTokens?: number;
    readonly sessionId?: string;
    readonly purpose: string;
    readonly signal?: AbortSignal;
}
interface LlmService {
    stream(options: LlmStreamOptions): AsyncIterable<unknown>;
}
interface AutoDraftHost {
    readonly agents: {
        roots(): readonly unknown[];
    };
    on(name: string, listener: (...args: any[]) => any): () => void;
    readonly logger: {
        warn(message: string): void;
    };
    readonly llm: LlmService;
}
export interface ConsolidationDeps {
    readonly llm: LlmService;
    readonly createAssembler: () => AssemblerLike;
    readonly createProposal: (input: WikiProposalInput) => Promise<void>;
    readonly writeCursor: (cursor: Record<string, number>) => Promise<void>;
}
export declare const AUTO_DRAFT_PURPOSE = "wiki-auto-draft";
/** Accepted-page reference fed to the model so it merges into existing knowledge instead of duplicating it. */
export interface ExistingPageRef {
    readonly id: string;
    readonly slug: string;
    readonly title: string;
}
/** Build the extraction system prompt, including existing pages for merge/dedupe guidance. */
export declare function extractionSystem(existingRefs?: readonly ExistingPageRef[]): string;
/** Frame notes for diagnostics and tests using the same oldest-first batching policy. */
export declare function frameNotes(entries: readonly WikiNoteEntry[], maxBytes?: number): string;
/** Parse and validate the model's strict-JSON extraction output. */
export declare function extractProposalJson(text: string, maxProposals: number): WikiProposalInput[] | undefined;
/** Consolidate unconsumed notes into review proposals. Returns created count. */
export declare function runConsolidation(deps: ConsolidationDeps, entries: readonly WikiNoteEntry[], cursor: Record<string, number>, options: AutoDraftOptions & {
    readonly sessionId: string;
    readonly signal?: AbortSignal;
}, turn: TurnContext, existingRefs?: readonly ExistingPageRef[]): Promise<{
    created: number;
    remaining: number;
}>;
/** Consolidate on a per-workspace idle + cooldown policy after each root-agent turn. */
export declare function installAutoDraft(ctx: AutoDraftHost, service: WikiService, options: AutoDraftOptions, createAssembler: () => AssemblerLike): () => void;
export {};
