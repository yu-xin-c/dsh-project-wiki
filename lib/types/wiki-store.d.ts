import type { WikiActor, WikiHealthReport, WikiHistoryEntry, WikiPage, WikiPageInput, WikiProposal, WikiProposalInput, WikiSearchHit, WikiStaleResult, WikiNoteEntry } from './types.ts';
interface WikiStoreOptions {
    readonly directory?: string;
    readonly maxPages?: number;
}
declare function slugify(title: string): string;
declare function extractLinks(body: string): string[];
declare function deriveSummary(body: string): string;
declare function serializePage(page: WikiPage): string;
declare function parsePage(source: string, filename: string): WikiPage;
/** Portable snapshot of the Wiki for sharing; imports only consume `pages`. */
export interface WikiExportBundle {
    readonly format: 'dsh-project-wiki-export';
    readonly version: 1;
    readonly exportedAt: string;
    readonly pages: readonly WikiPage[];
    readonly proposals: readonly WikiProposal[];
}
export interface WikiImportInput {
    readonly pages?: readonly unknown[];
}
export declare class WikiStore {
    readonly workspacePath: string;
    readonly root: string;
    readonly pagesDirectory: string;
    readonly proposalsDirectory: string;
    readonly historyDirectory: string;
    readonly indexPath: string;
    readonly notesPath: string;
    readonly draftCursorPath: string;
    readonly maxPages: number;
    private static readonly HASH_CACHE_LIMIT;
    private static readonly ORPHAN_AGE_MS;
    private static readonly PROPOSAL_AGE_MS;
    private pagesCache;
    private readonly hashCache;
    private indexFingerprint;
    private writeChain;
    constructor(workspacePath: string, options?: WikiStoreOptions);
    ensureLayout(): Promise<void>;
    /** Read and parse every page file, cached until a page file's size or nanosecond mtime changes. */
    private loadPages;
    listPages(): Promise<WikiPage[]>;
    readPage(idOrSlug: string): Promise<WikiPage>;
    savePage(input: WikiPageInput, actorValue: WikiActor): Promise<WikiPage>;
    deletePage(id: string): Promise<void>;
    search(query: string, limit?: number): Promise<WikiSearchHit[]>;
    listProposals(): Promise<WikiProposal[]>;
    createProposal(input: WikiProposalInput, actorValue: WikiActor): Promise<WikiProposal>;
    /**
     * Apply then reject the proposal. This deliberately does not take the write
     * lock itself: savePage and rejectProposal already serialize individually,
     * and nesting the lock here would deadlock against the inner acquisitions.
     */
    applyProposal(id: string, actorValue: WikiActor): Promise<WikiPage>;
    rejectProposal(id: string): Promise<void>;
    backlinks(idOrSlug: string): Promise<WikiPage[]>;
    /** Persist one page version into the archive before it is overwritten or deleted. */
    private archiveVersion;
    /** List archived revisions for a page, newest first. Works for deleted pages via slug. */
    listHistory(idOrSlug: string): Promise<WikiHistoryEntry[]>;
    /** Read one archived revision of a page. */
    readHistory(idOrSlug: string, revision: number): Promise<WikiHistoryEntry>;
    /** Memory-hygiene overview: orphans, aging proposals, unresolved links, staleness. */
    health(): Promise<WikiHealthReport>;
    /** Bundle every accepted page and pending proposal for sharing across machines or teammates. */
    exportWiki(): Promise<WikiExportBundle>;
    /** Import accepted pages from an export bundle as review proposals (never as accepted pages). */
    importWiki(input: WikiImportInput, actorValue: WikiActor): Promise<{
        created: number;
    }>;
    /** Append one raw session-memory block to the workspace notes file. */
    appendNote(entry: WikiNoteEntry): Promise<void>;
    /** Parse the workspace notes file into its ordered blocks. */
    readNotes(): Promise<WikiNoteEntry[]>;
    /** Durable per-session consumption cursor for auto-draft consolidation. */
    readDraftCursor(): Promise<Record<string, number>>;
    writeDraftCursor(cursor: Record<string, number>): Promise<void>;
    scanStale(persist?: boolean): Promise<WikiStaleResult[]>;
    private validateSourcePaths;
    /** Validate one workspace-relative source path against pre-resolved layout realpaths. */
    private validateSourcePath;
    private fingerprintSources;
    /** SHA-256 of a workspace source file, cached by size + nanosecond mtime. */
    private hashFile;
    /** Bound the source hash cache; evict the oldest entries first when it overflows. */
    private trimHashCache;
    /** Serialize all write operations for this store so no read-modify-write races. */
    private withWriteLock;
    private atomicWrite;
    /**
     * Rebuild the FTS index unless it already matches the given pages. Write
     * paths pass force=true because their pages just changed; read paths rely on
     * the fingerprint check plus an existence probe so a deleted index file is
     * recreated without re-reading the pages.
     */
    private rebuildIndex;
    /**
     * Make sure the FTS index matches the current pages before a read. Re-reads
     * inside the write lock so a concurrent writer's fresher pages win.
     */
    private ensureIndexFresh;
}
export declare const wikiInternals: {
    deriveSummary: typeof deriveSummary;
    extractLinks: typeof extractLinks;
    parsePage: typeof parsePage;
    serializePage: typeof serializePage;
    slugify: typeof slugify;
};
export {};
