import type { WikiService, WikiSnapshot } from './service.ts';
/**
 * Session-start memory summary for the project Wiki.
 *
 * Mirrors the recall half of Codex's memory model: a small `<system-reminder>`
 * digest (equivalent of `memory_summary.md`) is injected at the first step of a
 * session so the agent knows the Wiki exists and what it contains; details are
 * still fetched on demand with `wiki_read` / `wiki_search` (the `MEMORY.md`
 * half). The summary is a hint layer only — accepted pages stay the auditable
 * source of truth and the agent must still call the read tools for content.
 */
export declare const WIKI_MEMORY_PLUGIN = "dsh-project-wiki";
export declare const SUMMARY_BUDGET_BYTES = 2000;
export declare const TOP_PAGES = 12;
/** The source marker used on injected summary messages, for dedupe and recovery. */
export declare const WIKI_SUMMARY_SOURCE: {
    readonly kind: "plugin";
    readonly plugin: "dsh-project-wiki";
};
interface WikiMemoryHost {
    readonly agents: {
        roots(): readonly unknown[];
    };
    on(name: string, listener: (...args: any[]) => any): () => void;
    readonly logger: {
        warn(message: string): void;
    };
}
/**
 * Build the compact session-start digest from a Wiki snapshot.
 *
 * Returns undefined when the Wiki has no accepted pages, so nothing is
 * injected. The body is bounded to `budget` UTF-8 bytes by shrinking the
 * ranked page list; overview, stale, and proposal sections always survive.
 */
export declare function composeWikiSummary(snapshot: WikiSnapshot, budget?: number): string | undefined;
/**
 * Inject the Wiki memory summary at the first step of root-agent sessions and
 * re-inject it after compaction, following the established `agent/pre-step`
 * decision-modification pattern used by workspace instructions.
 */
export declare function installWikiMemorySummary(ctx: WikiMemoryHost, service: WikiService): () => void;
export {};
