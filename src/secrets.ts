/**
 * Conservative secret detection for knowledge that is about to be persisted.
 *
 * The Wiki is auditable and often committed to git, so secrets must never
 * reach a page or proposal. Detection is deliberately conservative: it only
 * matches unmistakable key shapes and never plain prose about keys. Matches
 * reject the write with a named category so the caller can fix the content.
 */

export interface SecretMatch {
  readonly category: string
  readonly index: number
}

const PATTERNS: readonly { readonly category: string; readonly regex: RegExp }[] = [
  // sk-/pk-/rk-/ak- prefixed API keys (OpenAI, Anthropic, Stripe, Mistral, ...)
  { category: 'api-key', regex: /\b(?:sk|pk|rk|ak)-[A-Za-z0-9_-]{16,}\b/g },
  // AWS access key id
  { category: 'aws-access-key', regex: /\bAKIA[0-9A-Z]{16}\b/g },
  // GitHub personal / fine-grained / app tokens
  { category: 'github-token', regex: /\b(?:ghp|gho|ghu|ghs|ghr|github_pat)_[A-Za-z0-9_]{20,}\b/g },
  // Private keys, any PEM flavor
  { category: 'private-key', regex: /-----BEGIN (?:RSA |EC |OPENSSH |DSA |PGP )?PRIVATE KEY(?: BLOCK)?-----/g },
  // Explicit key=value assignments with a long opaque value
  { category: 'key-assignment', regex: /\b(?:api[_-]?key|secret|passwd|password)\s*=\s*["']?[A-Za-z0-9+/_\-]{16,}/gi },
]

/** Return every secret-shaped match found in `text`, in occurrence order. */
export function scanSecrets(text: string): SecretMatch[] {
  const matches: SecretMatch[] = []
  for (const { category, regex } of PATTERNS) {
    regex.lastIndex = 0
    for (const match of text.matchAll(regex)) {
      matches.push({ category, index: match.index ?? 0 })
    }
  }
  return matches.sort((left, right) => left.index - right.index)
}

/** Names of the categories matched in `text`, deduplicated and ordered. */
export function secretCategories(text: string): string[] {
  const seen = new Set<string>()
  for (const match of scanSecrets(text)) seen.add(match.category)
  return [...seen]
}

/** Throw a descriptive error when `text` looks like it embeds a secret. */
export function assertNoSecrets(text: string, label: string): void {
  const categories = secretCategories(text)
  if (categories.length > 0) {
    throw new Error(
      `${label} contains what looks like a secret (${categories.join(', ')}); remove it before persisting knowledge to the Wiki`,
    )
  }
}

/**
 * Replace every secret-shaped span with a redaction marker. Used for raw
 * session notes, which are captured automatically and cannot be rejected.
 */
export function redactSecrets(text: string): string {
  let result = text
  for (const { category, regex } of PATTERNS) {
    regex.lastIndex = 0
    result = result.replace(regex, `[redacted:${category}]`)
  }
  return result
}
