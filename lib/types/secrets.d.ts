/**
 * Conservative secret detection for knowledge that is about to be persisted.
 *
 * The Wiki is auditable and often committed to git, so secrets must never
 * reach a page or proposal. Detection is deliberately conservative: it only
 * matches unmistakable key shapes and never plain prose about keys. Matches
 * reject the write with a named category so the caller can fix the content.
 */
export interface SecretMatch {
    readonly category: string;
    readonly index: number;
}
/** Return every secret-shaped match found in `text`, in occurrence order. */
export declare function scanSecrets(text: string): SecretMatch[];
/** Names of the categories matched in `text`, deduplicated and ordered. */
export declare function secretCategories(text: string): string[];
/** Throw a descriptive error when `text` looks like it embeds a secret. */
export declare function assertNoSecrets(text: string, label: string): void;
/**
 * Replace every secret-shaped span with a redaction marker. Used for raw
 * session notes, which are captured automatically and cannot be rejected.
 */
export declare function redactSecrets(text: string): string;
