import type { WikiService } from './service.ts';
/**
 * Raw session-memory capture (Codex `rollout_summaries/` layer).
 *
 * Every root-agent turn is appended to the workspace `notes.md` file as a
 * redacted block. Nothing is judged or summarized here — the auto-draft
 * consolidation pass later turns accumulated notes into review proposals.
 */
export interface TurnContext {
    readonly session: object;
    readonly sessionId: string;
    readonly cwd: string;
    readonly seq: number;
    readonly time: number;
    /** Highest session event seq already processed; call `markConsumed` after handling the turn. */
    readonly sinceSeq: number;
    markConsumed(): void;
}
interface TurnWatcherHost {
    readonly agents: {
        roots(): readonly unknown[];
    };
    on(name: string, listener: (...args: any[]) => any): () => void;
    readonly logger: {
        warn(message: string): void;
    };
}
/** Extract the text of a user/assistant message event payload. */
export declare function messageText(data: unknown): string;
/** Collect user/assistant message text from session events after `sinceSeq`. */
export declare function collectTurnMessages(events: readonly unknown[], sinceSeq: number): Array<{
    role: 'user' | 'assistant';
    text: string;
}>;
/**
 * Wire a per-root-session turn watcher. Both the note collector and the
 * auto-draft consolidator consume `turn/end` events through this helper.
 */
export declare function installTurnWatcher(ctx: TurnWatcherHost, onTurn: (turn: TurnContext) => void | Promise<void>): () => void;
/** Append one redacted, bounded turn transcript block to the workspace notes file. */
export declare function installDraftCollector(ctx: TurnWatcherHost, service: WikiService): () => void;
export {};
