export type WikiPageStatus = 'current' | 'stale';
export type WikiActorKind = 'agent' | 'web';
export type WikiPageKind = 'knowledge' | 'conventions';
export interface WikiActor {
    readonly kind: WikiActorKind;
    readonly sessionId: string;
}
export interface WikiSource {
    readonly path: string;
    readonly sha256: string;
}
export interface WikiPage {
    readonly id: string;
    readonly revision: number;
    readonly slug: string;
    readonly title: string;
    readonly summary: string;
    readonly tags: readonly string[];
    readonly kind: WikiPageKind;
    readonly body: string;
    readonly links: readonly string[];
    readonly sources: readonly WikiSource[];
    readonly staleSources: readonly string[];
    readonly status: WikiPageStatus;
    readonly createdAt: string;
    readonly updatedAt: string;
    readonly createdBy: WikiActor;
    readonly updatedBy: WikiActor;
}
export interface WikiPageInput {
    readonly id?: string;
    readonly title: string;
    readonly summary?: string;
    readonly tags?: readonly string[];
    readonly kind?: WikiPageKind;
    readonly body: string;
    readonly sourcePaths?: readonly string[];
}
/** Proposal input: like a new page, but may target an existing page for an update. */
export interface WikiProposalInput extends Omit<WikiPageInput, 'id'> {
    readonly pageId?: string;
}
export interface WikiProposal {
    readonly id: string;
    readonly title: string;
    readonly summary: string;
    readonly tags: readonly string[];
    readonly kind: WikiPageKind;
    /** When set, applying the proposal updates the referenced accepted page instead of creating one. */
    readonly pageId?: string;
    readonly body: string;
    readonly sourcePaths: readonly string[];
    readonly createdAt: string;
    readonly createdBy: WikiActor;
}
/** One archived revision of a page, kept for auditability when a page is overwritten. */
export interface WikiHistoryEntry {
    readonly id: string;
    readonly revision: number;
    readonly slug: string;
    readonly title: string;
    readonly kind: WikiPageKind;
    readonly body: string;
    readonly sources: readonly WikiSource[];
    readonly updatedAt: string;
    readonly updatedBy: WikiActor;
}
export interface WikiOrphanPage {
    readonly id: string;
    readonly slug: string;
    readonly title: string;
    readonly status: WikiPageStatus;
    readonly updatedAt: string;
}
export interface WikiAgingProposal {
    readonly id: string;
    readonly title: string;
    readonly createdAt: string;
    readonly ageDays: number;
}
export interface WikiHealthReport {
    readonly pageCount: number;
    readonly proposalCount: number;
    readonly staleCount: number;
    readonly unresolvedLinkCount: number;
    readonly orphanPages: readonly WikiOrphanPage[];
    readonly agingProposals: readonly WikiAgingProposal[];
}
export interface WikiSearchHit {
    readonly id: string;
    readonly slug: string;
    readonly title: string;
    readonly summary: string;
    readonly tags: readonly string[];
    readonly status: WikiPageStatus;
    readonly updatedAt: string;
    readonly snippet: string;
}
export interface WikiStaleResult {
    readonly pageId: string;
    readonly title: string;
    readonly status: WikiPageStatus;
    readonly staleSources: readonly string[];
}
export interface WikiWorkspaceScope {
    readonly sessionId: string;
    readonly workspaceId: string;
    readonly workspaceName: string;
    readonly workspacePath: string;
    readonly actorKind: WikiActorKind;
}
/** One appended block of raw session memory (Codex `rollout_summaries/` equivalent). */
export interface WikiNoteEntry {
    readonly sessionId: string;
    /** Source session event seq, used as the durable consumption cursor. */
    readonly seq: number;
    readonly time: string;
    readonly text: string;
}
