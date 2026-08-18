import { installTurnWatcher, type TurnContext } from './drafts.ts'
import type { AssemblerLike } from './llm-assembler.ts'
import type { WikiService } from './service.ts'
import type { WikiNoteEntry, WikiProposalInput } from './types.ts'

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
  readonly enabled: boolean
  /** Min time since the last turn before consolidation may run (Codex waits for idle sessions). */
  readonly idleMs: number
  readonly minIntervalMs: number
  readonly timeoutMs: number
  readonly maxProposals: number
  readonly maxOutputTokens: number
  readonly maxInputBytes: number
  readonly provider?: string
  readonly model?: string
}

/** True when the workspace has been idle long enough and the cooldown elapsed. */
export function shouldConsolidate(params: {
  readonly now: number
  readonly lastActivityAt: number
  readonly lastRunAt: number
  readonly idleMs: number
  readonly minIntervalMs: number
}): boolean {
  if (params.now - params.lastActivityAt < params.idleMs) return false
  if (params.now - params.lastRunAt < params.minIntervalMs) return false
  return true
}

/** Exponential backoff for quota/rate-limit failures, bounded by `capMs`. */
export function nextBackoffMs(attempt: number, baseMs: number, capMs: number): number {
  return Math.min(baseMs * 2 ** Math.max(0, attempt - 1), capMs)
}

/** Machine-routable failure classes that mean "stop hammering the quota". */
export function isBackoffError(error: unknown): boolean {
  const code = (error as { code?: unknown }).code
  return code === 'QUOTA' || code === 'RATE_LIMIT'
}

interface LlmStreamOptions {
  readonly provider?: string
  readonly model?: string
  readonly messages: readonly unknown[]
  readonly system?: string
  readonly maxTokens?: number
  readonly sessionId?: string
  readonly purpose: string
  readonly signal?: AbortSignal
}

interface LlmService {
  stream(options: LlmStreamOptions): AsyncIterable<unknown>
}

interface AutoDraftHost {
  readonly agents: { roots(): readonly unknown[] }
  on(name: string, listener: (...args: any[]) => any): () => void
  readonly logger: { warn(message: string): void }
  readonly llm: LlmService
}

export interface ConsolidationDeps {
  readonly llm: LlmService
  readonly createAssembler: () => AssemblerLike
  readonly createProposal: (input: WikiProposalInput) => Promise<void>
  readonly writeCursor: (cursor: Record<string, number>) => Promise<void>
}

export const AUTO_DRAFT_PURPOSE = 'wiki-auto-draft'

/** Accepted-page reference fed to the model so it merges into existing knowledge instead of duplicating it. */
export interface ExistingPageRef {
  readonly id: string
  readonly slug: string
  readonly title: string
}

const EXTRACTION_RULES = [
  'You consolidate raw coding-session notes into durable project knowledge for a workspace Wiki.',
  'Rules:',
  '- Keep only stable, reusable conclusions: architecture decisions, module boundaries, implicit constraints, failed approaches, and maintenance conventions.',
  '- Ignore noise: greetings, chit-chat, transient debugging without a conclusion, one-off file edits.',
  '- Never invent facts that are not in the notes.',
  '- Output STRICT JSON only, with no markdown fences and no commentary:',
  '  {"proposals":[{"title":"...","summary":"...","tags":["..."],"kind":"knowledge|conventions","page_id":"optional existing page slug","body":"markdown body"}]}',
  '- title is a short noun phrase (<= 80 chars), summary <= 300 chars, tags <= 12 short tags.',
  '- Stable project rules (commit style, test conventions, naming) use kind "conventions"; everything else "knowledge".',
]

/** Build the extraction system prompt, including existing pages for merge/dedupe guidance. */
export function extractionSystem(existingRefs: readonly ExistingPageRef[] = []): string {
  const lines = [...EXTRACTION_RULES]
  if (existingRefs.length > 0) {
    lines.push('', 'Existing accepted pages (do not propose duplicates of these):')
    for (const ref of existingRefs.slice(0, 200)) lines.push(`- ${ref.slug} — ${ref.title}`)
    lines.push('', 'If a conclusion updates one of these pages, set proposals[].page_id to its slug instead of creating a duplicate. If it does not match any existing page, omit page_id.')
  }
  return lines.join('\n')
}

function asRecord(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error(`${label} must be an object`)
  }
  return value as Record<string, unknown>
}

/** Frame notes as bounded JSON-ish text, keeping the most recent entries within budget. */
export function frameNotes(entries: readonly WikiNoteEntry[], maxBytes = 32_000): string {
  const parts = entries.map(entry => `--- ${entry.time} · session ${entry.sessionId} ---\n${entry.text}`)
  let total = 0
  const kept: string[] = []
  for (let index = parts.length - 1; index >= 0; index -= 1) {
    const bytes = Buffer.byteLength(parts[index]!, 'utf8')
    if (total + bytes > maxBytes && kept.length > 0) break
    total += bytes
    kept.unshift(parts[index]!)
  }
  return `Raw session notes:\n${kept.join('\n\n')}`
}

/** Parse and validate the model's strict-JSON extraction output. */
export function extractProposalJson(text: string, maxProposals: number): WikiProposalInput[] | undefined {
  const cleaned = text
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/, '')
  let parsed: unknown
  try {
    parsed = JSON.parse(cleaned)
  } catch {
    return undefined
  }
  const record = asRecord(parsed, 'auto-draft output')
  const proposals = record.proposals
  if (!Array.isArray(proposals)) return undefined
  const out: WikiProposalInput[] = []
  for (const raw of proposals.slice(0, maxProposals)) {
    const item = asRecord(raw, 'auto-draft proposal')
    const title = typeof item.title === 'string' ? item.title.trim() : ''
    const body = typeof item.body === 'string' ? item.body.trim() : ''
    if (title === '' || body === '') continue
    out.push({
      title: title.slice(0, 160),
      ...(typeof item.summary === 'string' && item.summary.trim() !== '' ? { summary: item.summary.trim().slice(0, 300) } : {}),
      ...(Array.isArray(item.tags) && item.tags.every(tag => typeof tag === 'string') ? { tags: item.tags.slice(0, 12) } : {}),
      ...(item.kind === 'conventions' ? { kind: 'conventions' as const } : {}),
      ...(typeof item.page_id === 'string' && item.page_id.trim() !== '' ? { pageId: item.page_id.trim().slice(0, 160) } : {}),
      body: body.slice(0, 4000),
    })
  }
  return out.length === 0 ? undefined : out
}

function routeFor(turn: TurnContext, options: AutoDraftOptions): { provider?: string; model?: string } | undefined {
  if (options.provider !== undefined && options.model !== undefined) {
    return { provider: options.provider, model: options.model }
  }
  const requestContext = (turn.session as { requestContext?: () => unknown }).requestContext?.()
  if (typeof requestContext === 'object' && requestContext !== null) {
    const record = requestContext as { readonly provider?: unknown; readonly model?: unknown }
    if (typeof record.provider === 'string' && typeof record.model === 'string') {
      return { provider: record.provider, model: record.model }
    }
  }
  return undefined
}

async function callLlm(llm: LlmService, createAssembler: () => AssemblerLike, options: {
  readonly provider?: string
  readonly model?: string
  readonly messages: readonly unknown[]
  readonly system?: string
  readonly maxTokens?: number
  readonly sessionId?: string
  readonly purpose: string
  readonly signal?: AbortSignal
}, timeoutMs: number): Promise<string> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  const onExternalAbort = (): void => { controller.abort() }
  options.signal?.addEventListener('abort', onExternalAbort, { once: true })
  try {
    const assembler = createAssembler()
    for await (const chunk of llm.stream({
      ...(options.provider === undefined ? {} : { provider: options.provider }),
      ...(options.model === undefined ? {} : { model: options.model }),
      messages: options.messages,
      ...(options.system === undefined ? {} : { system: options.system }),
      ...(options.maxTokens === undefined ? {} : { maxTokens: options.maxTokens }),
      ...(options.sessionId === undefined ? {} : { sessionId: options.sessionId }),
      purpose: options.purpose,
      signal: controller.signal,
    })) {
      assembler.push(chunk)
    }
    const finish = assembler.finish
    if (finish !== undefined && finish.kind !== 'stop') {
      const failure = (finish as { failure?: { message?: string; code?: string } }).failure
      const error = new Error(`wiki auto-draft llm finish ${finish.kind}${failure?.message ? `: ${failure.message}` : ''}`)
      if (failure?.code !== undefined) (error as { code?: string }).code = failure.code
      throw error
    }
    const text = assembler.blocks()
      .filter(block => block.type === 'text')
      .map(block => (block as { text?: string }).text ?? '')
      .join('')
    if (text.trim() === '') throw new Error('wiki auto-draft llm produced no text')
    return text
  } finally {
    clearTimeout(timer)
    options.signal?.removeEventListener('abort', onExternalAbort)
  }
}

/** Consolidate unconsumed notes into review proposals. Returns created count. */
export async function runConsolidation(
  deps: ConsolidationDeps,
  entries: readonly WikiNoteEntry[],
  cursor: Record<string, number>,
  options: AutoDraftOptions & { readonly sessionId: string; readonly signal?: AbortSignal },
  turn: TurnContext,
  existingRefs: readonly ExistingPageRef[] = [],
): Promise<{ created: number }> {
  const unconsumed = entries.filter(entry => (cursor[entry.sessionId] ?? 0) < entry.seq)
  if (unconsumed.length === 0) return { created: 0 }
  const route = routeFor(turn, options)
  if (route === undefined) return { created: 0 }

  const framed = frameNotes(unconsumed, options.maxInputBytes)
  const output = await callLlm(deps.llm, deps.createAssembler, {
    ...(route.provider === undefined ? {} : { provider: route.provider }),
    ...(route.model === undefined ? {} : { model: route.model }),
    messages: [{ role: 'user' as const, content: [{ type: 'text' as const, text: framed }] }],
    system: extractionSystem(existingRefs),
    maxTokens: options.maxOutputTokens,
    sessionId: options.sessionId,
    purpose: AUTO_DRAFT_PURPOSE,
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  }, options.timeoutMs)

  // Drop proposals whose page_id does not resolve to an existing page; the
  // model may guess slugs, and a bad page_id would fail the whole batch.
  const proposals = (extractProposalJson(output, options.maxProposals) ?? [])
    .filter(proposal => proposal.pageId === undefined
      || existingRefs.some(ref => ref.id === proposal.pageId || ref.slug === proposal.pageId))
  for (const input of proposals) {
    await deps.createProposal(input)
  }
  // The notes were considered; advance the durable cursor past them.
  const next: Record<string, number> = { ...cursor }
  for (const entry of unconsumed) {
    next[entry.sessionId] = Math.max(next[entry.sessionId] ?? 0, entry.seq)
  }
  await deps.writeCursor(next)
  return { created: proposals.length }
}

/** Consolidate on a per-workspace idle + cooldown policy after each root-agent turn. */
export function installAutoDraft(
  ctx: AutoDraftHost,
  service: WikiService,
  options: AutoDraftOptions,
  createAssembler: () => AssemblerLike,
): () => void {
  const BACKOFF_BASE_MS = 5 * 60 * 1000
  const BACKOFF_CAP_MS = 6 * 60 * 60 * 1000
  const lastRunAt = new Map<string, number>()
  const lastActivityAt = new Map<string, number>()
  const backoff = new Map<string, { until: number; attempt: number }>()

  return installTurnWatcher(ctx, async (turn) => {
    const now = Date.now()
    // Every turn refreshes activity, so an actively working session never consolidates.
    lastActivityAt.set(turn.cwd, now)
    if (!options.enabled) return
    if (!shouldConsolidate({
      now,
      lastActivityAt: lastActivityAt.get(turn.cwd) ?? 0,
      lastRunAt: lastRunAt.get(turn.cwd) ?? 0,
      idleMs: options.idleMs,
      minIntervalMs: options.minIntervalMs,
    })) return
    const activeBackoff = backoff.get(turn.cwd)
    if (activeBackoff !== undefined && now < activeBackoff.until) return
    lastRunAt.set(turn.cwd, now)
    const [cursor, entries, pages] = await Promise.all([
      service.readDraftCursor(turn.cwd),
      service.readNotes(turn.cwd),
      service.listPageRefs(turn.cwd),
    ])
    try {
      const result = await runConsolidation({
        llm: ctx.llm,
        createAssembler,
        createProposal: async (input) => { await service.draftProposals(turn.cwd, { kind: 'agent', sessionId: turn.sessionId }, [input]) },
        writeCursor: cursorValue => service.writeDraftCursor(turn.cwd, cursorValue),
      }, entries, cursor, { ...options, sessionId: turn.sessionId }, turn, pages)
      backoff.delete(turn.cwd)
      if (result.created > 0) {
        ctx.logger.warn(`dsh-project-wiki: auto-drafted ${result.created} knowledge proposal(s) for review`)
      }
    } catch (error) {
      // Leave the cursor untouched so the notes are retried on the next interval.
      if (isBackoffError(error)) {
        const current = backoff.get(turn.cwd)
        const attempt = (current?.attempt ?? 0) + 1
        const delay = nextBackoffMs(attempt, BACKOFF_BASE_MS, BACKOFF_CAP_MS)
        backoff.set(turn.cwd, { until: now + delay, attempt })
        ctx.logger.warn(`dsh-project-wiki: auto-draft backed off for ${delay}ms (${String(error)})`)
      } else {
        ctx.logger.warn(`dsh-project-wiki: auto-draft consolidation failed (will retry): ${String(error)}`)
      }
    }
  })
}
