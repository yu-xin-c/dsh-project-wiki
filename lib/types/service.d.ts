import type { WikiActor, WikiHealthReport, WikiHistoryEntry, WikiNoteEntry, WikiPage, WikiPageInput, WikiPageKind, WikiProposal, WikiProposalInput, WikiSearchHit, WikiStaleResult } from './types.ts';
import { type WikiExportBundle, type WikiImportInput } from './wiki-store.ts';
interface ServiceContext {
    readonly agents: {
        get(id: string): {
            readonly session: {
                readonly header: {
                    readonly cwd?: string;
                };
            };
        } | undefined;
    };
    readonly workspaceRegistry: {
        resolveByPath(cwd: string): Promise<{
            readonly id: unknown;
            readonly title: string;
            readonly path: string;
        } | undefined>;
    };
}
export interface WikiScope {
    readonly sessionId: string;
    readonly actorKind: 'agent' | 'web';
}
export interface WikiServiceOptions {
    readonly directory: string;
    readonly maxPages: number;
}
export interface WikiPageSummary {
    readonly id: string;
    readonly revision: number;
    readonly slug: string;
    readonly title: string;
    readonly summary: string;
    readonly tags: readonly string[];
    readonly kind: WikiPageKind;
    readonly links: readonly string[];
    readonly sourceCount: number;
    readonly staleSources: readonly string[];
    readonly status: 'current' | 'stale';
    readonly updatedAt: string;
    readonly updatedBy: WikiActor;
}
export interface WikiSnapshot {
    readonly scope: {
        readonly workspaceId: string;
        readonly workspaceName: string;
        readonly cwd: string;
        readonly wikiDirectory: string;
    };
    readonly pages: readonly WikiPageSummary[];
    readonly proposals: readonly WikiProposal[];
    readonly generatedAt: string;
}
/** Workspace authority shared by the Web RPC and root-Agent tools. */
export declare class WikiService {
    private readonly ctx;
    private readonly options;
    private readonly stores;
    constructor(ctx: ServiceContext, options: WikiServiceOptions);
    snapshot(scope: WikiScope, signal?: AbortSignal): Promise<WikiSnapshot>;
    read(scope: WikiScope, id: string, signal?: AbortSignal): Promise<WikiPage>;
    search(scope: WikiScope, query: string, limit: number, signal?: AbortSignal): Promise<WikiSearchHit[]>;
    save(scope: WikiScope, input: WikiPageInput, signal?: AbortSignal): Promise<WikiPage>;
    delete(scope: WikiScope, id: string, signal?: AbortSignal): Promise<void>;
    propose(scope: WikiScope, input: WikiProposalInput, signal?: AbortSignal): Promise<WikiProposal>;
    applyProposal(scope: WikiScope, id: string, signal?: AbortSignal): Promise<WikiPage>;
    rejectProposal(scope: WikiScope, id: string, signal?: AbortSignal): Promise<void>;
    backlinks(scope: WikiScope, id: string, signal?: AbortSignal): Promise<WikiPageSummary[]>;
    scanStale(scope: WikiScope, persist: boolean, signal?: AbortSignal): Promise<WikiStaleResult[]>;
    history(scope: WikiScope, idOrSlug: string, signal?: AbortSignal): Promise<WikiHistoryEntry[]>;
    health(scope: WikiScope, signal?: AbortSignal): Promise<WikiHealthReport>;
    exportWiki(scope: WikiScope, signal?: AbortSignal): Promise<WikiExportBundle>;
    importWiki(scope: WikiScope, input: WikiImportInput, signal?: AbortSignal): Promise<{
        created: number;
    }>;
    /** Host-internal: append a raw session-memory block to the workspace notes file. */
    appendNote(cwd: string, entry: WikiNoteEntry): Promise<void>;
    readNotes(cwd: string): Promise<WikiNoteEntry[]>;
    /** Accepted-page id/slug/title refs, for auto-draft merge/dedupe guidance. */
    listPageRefs(cwd: string): Promise<Array<{
        id: string;
        slug: string;
        title: string;
    }>>;
    readDraftCursor(cwd: string): Promise<Record<string, number>>;
    writeDraftCursor(cwd: string, cursor: Record<string, number>): Promise<void>;
    /** Host-internal: persist extracted knowledge as review proposals (human approval still applies). */
    draftProposals(cwd: string, actor: WikiActor, inputs: readonly WikiProposalInput[]): Promise<number>;
    private resolve;
    /** Resolve a registered workspace and its store directly from a working directory. */
    private resolveByCwd;
}
export {};
