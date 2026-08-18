import { randomUUID } from 'node:crypto'
import type { WikiService, WikiSnapshot } from './service.ts'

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

export const WIKI_MEMORY_PLUGIN = 'dsh-project-wiki'

export const SUMMARY_BUDGET_BYTES = 2000
export const TOP_PAGES = 12

/** The source marker used on injected summary messages, for dedupe and recovery. */
export const WIKI_SUMMARY_SOURCE = { kind: 'plugin', plugin: WIKI_MEMORY_PLUGIN } as const

interface PreStepPayload {
  readonly agent: { readonly id: string }
  readonly messages: readonly unknown[]
  readonly step: number
  readonly signal: AbortSignal
}

interface StepDecision {
  readonly kind: string
  readonly messages: readonly unknown[]
}

interface WikiMemoryHost {
  readonly agents: { roots(): readonly unknown[] }
  on(name: string, listener: (...args: any[]) => any): () => void
  readonly logger: { warn(message: string): void }
}

function norm(value: string): string {
  return value.normalize('NFKC').trim().toLowerCase()
}

function utf8Bytes(text: string): number {
  return new TextEncoder().encode(text).length
}

function truncateUtf8(text: string, maxBytes: number): string {
  if (utf8Bytes(text) <= maxBytes) return text
  let bytes = 0
  let result = ''
  for (const character of text) {
    const next = utf8Bytes(character)
    if (bytes + next > maxBytes) break
    bytes += next
    result += character
  }
  return result
}

function enforceReminderBudget(text: string, budget: number): string {
  if (utf8Bytes(text) <= budget) return text
  const opening = '<system-reminder>\n'
  const closing = '\n</system-reminder>'
  const marker = '\n…'
  const available = budget - utf8Bytes(opening) - utf8Bytes(marker) - utf8Bytes(closing)
  if (available <= 0) return truncateUtf8(text, budget)
  const body = text.startsWith(opening) && text.endsWith(closing)
    ? text.slice(opening.length, -closing.length)
    : text
  return `${opening}${truncateUtf8(body, available).trimEnd()}${marker}${closing}`
}

function titleList(titles: readonly string[], limit = 5): string {
  const visible = titles.slice(0, limit).join(', ')
  const remaining = titles.length - Math.min(titles.length, limit)
  return remaining === 0 ? visible : `${visible} (+${remaining} more)`
}

function isWikiSummarySource(source: unknown): boolean {
  if (typeof source !== 'object' || source === null) return false
  const record = source as { readonly kind?: unknown; readonly plugin?: unknown }
  return record.kind === WIKI_SUMMARY_SOURCE.kind && record.plugin === WIKI_SUMMARY_SOURCE.plugin
}

function hasWikiSummary(messages: readonly unknown[]): boolean {
  return messages.some((message) => {
    if (typeof message !== 'object' || message === null) return false
    return isWikiSummarySource((message as { readonly source?: unknown }).source)
  })
}

/**
 * Build the compact session-start digest from a Wiki snapshot.
 *
 * Returns undefined when the Wiki has no accepted pages, so nothing is
 * injected. The body is bounded to `budget` UTF-8 bytes by shrinking the
 * ranked page list and, when necessary, truncating the final reminder.
 */
export function composeWikiSummary(snapshot: WikiSnapshot, budget = SUMMARY_BUDGET_BYTES): string | undefined {
  const pages = snapshot.pages
  if (pages.length === 0) return undefined
  const proposals = snapshot.proposals
  const stale = pages.filter(page => page.status === 'stale')

  const aliases = new Map<string, string>()
  for (const page of pages) {
    aliases.set(norm(page.slug), page.id)
    aliases.set(norm(page.title), page.id)
  }
  const inDegree = new Map<string, number>()
  const unresolved = new Set<string>()
  for (const page of pages) {
    const seen = new Set<string>()
    for (const link of page.links ?? []) {
      const target = aliases.get(norm(link))
      if (target === undefined) {
        unresolved.add(link)
        continue
      }
      if (seen.has(target)) continue
      seen.add(target)
      inDegree.set(target, (inDegree.get(target) ?? 0) + 1)
    }
  }

  const ranked = [...pages].sort((left, right) =>
    (right.kind === 'conventions' ? 1 : 0) - (left.kind === 'conventions' ? 1 : 0)
    || (inDegree.get(right.id) ?? 0) - (inDegree.get(left.id) ?? 0)
    || right.updatedAt.localeCompare(left.updatedAt))

  const build = (topCount: number): string => {
    const parts: string[] = [
      `Project Wiki memory for "${snapshot.scope.workspaceName}": ${pages.length} page${pages.length === 1 ? '' : 's'} · ${proposals.length} proposal${proposals.length === 1 ? '' : 's'} awaiting approval · ${stale.length} stale · ${unresolved.size} unresolved [[link]]${unresolved.size === 1 ? '' : 's'}.`,
      '',
      'Top knowledge (most linked, then recent; conventions first):',
      ...ranked.slice(0, topCount).map(page =>
        `• ${page.slug} — ${page.title} · ${page.status === 'stale' ? 'STALE' : 'current'}${page.kind === 'conventions' ? ' · conventions' : ''}`),
    ]
    if (stale.length > 0) {
      parts.push('', `Stale pages (source files changed, re-check before trusting): ${titleList(stale.map(page => page.title))}`)
    }
    if (proposals.length > 0) {
      parts.push('', `Proposals awaiting human approval: ${titleList(proposals.map(proposal => `"${proposal.title}"`))}`)
    }
    parts.push('', 'Read pages with wiki_read <id|slug>; search with wiki_search. Record new knowledge with wiki_propose — it stays a proposal until approved in the Wiki tab.')
    return `<system-reminder>\n${parts.join('\n')}\n</system-reminder>`
  }

  let topCount = TOP_PAGES
  let text = build(topCount)
  while (utf8Bytes(text) > budget && topCount > 0) {
    topCount = Math.floor(topCount / 2)
    text = build(topCount)
  }
  return enforceReminderBudget(text, budget)
}

/**
 * Inject the Wiki memory summary at the first step of root-agent sessions and
 * re-inject it after compaction, following the established `agent/pre-step`
 * decision-modification pattern used by workspace instructions.
 */
export function installWikiMemorySummary(ctx: WikiMemoryHost, service: WikiService): () => void {
  const lastPayload = new WeakMap<object, string | undefined>()
  const lastComposedAt = new WeakMap<object, number>()
  const RECOMPOSE_COOLDOWN_MS = 5000

  return ctx.on('agent/pre-step', async (payload: PreStepPayload, next: () => Promise<StepDecision>) => {
    const decision = await next()
    const agent = payload.agent
    if (!ctx.agents.roots().includes(agent)) return decision
    if (decision.kind !== 'enter' || hasWikiSummary(decision.messages)) return decision
    if (payload.step !== 1) {
      // Compaction recovery: if the summary was injected once and later
      // compacted away, restore it — but never chase an empty Wiki per step.
      if (lastPayload.get(agent) === undefined) return decision
      const last = lastComposedAt.get(agent) ?? 0
      if (Date.now() - last < RECOMPOSE_COOLDOWN_MS) return decision
    }
    let desired: string | undefined
    try {
      const snapshot = await service.snapshot({ sessionId: agent.id, actorKind: 'agent' }, payload.signal)
      desired = composeWikiSummary(snapshot)
    } catch (error) {
      if (!payload.signal.aborted) ctx.logger.warn(`dsh-project-wiki: memory summary skipped: ${String(error)}`)
      desired = undefined
    }
    lastPayload.set(agent, desired)
    lastComposedAt.set(agent, Date.now())
    if (payload.signal.aborted || desired === undefined) return decision

    const message = {
      id: randomUUID(),
      role: 'user' as const,
      content: [{ type: 'text' as const, text: desired }],
      source: WIKI_SUMMARY_SOURCE,
    }
    const lastClaimedIndex = decision.messages.findLastIndex(candidate => payload.messages.includes(candidate))
    return {
      ...decision,
      messages: decision.messages.toSpliced(lastClaimedIndex + 1, 0, message),
    }
  })
}
