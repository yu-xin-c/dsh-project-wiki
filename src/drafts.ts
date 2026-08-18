import { redactSecrets } from './secrets.ts'
import type { WikiService } from './service.ts'
import type { WikiNoteEntry } from './types.ts'

/**
 * Raw session-memory capture (Codex `rollout_summaries/` layer).
 *
 * Every root-agent turn is appended to the workspace `notes.md` file as a
 * redacted block. Nothing is judged or summarized here — the auto-draft
 * consolidation pass later turns accumulated notes into review proposals.
 */

export interface TurnContext {
  readonly session: object
  readonly sessionId: string
  readonly cwd: string
  readonly seq: number
  readonly time: number
  /** Highest session event seq already processed; call `markConsumed` after handling the turn. */
  readonly sinceSeq: number
  markConsumed(): void
}

interface TurnWatcherHost {
  readonly agents: { roots(): readonly unknown[] }
  on(name: string, listener: (...args: any[]) => any): () => void
  readonly logger: { warn(message: string): void }
}

interface SessionLike {
  readonly header?: { readonly cwd?: string }
  readonly events?: readonly unknown[]
}

interface TurnEndEvent {
  readonly type?: string
  readonly seq?: number
  readonly time?: number
}

const MAX_MESSAGE_CHARS = 4000
const MAX_TURN_CHARS = 12_000

/** Extract the text of a user/assistant message event payload. */
export function messageText(data: unknown): string {
  if (typeof data !== 'object' || data === null) return ''
  const content = (data as { readonly content?: unknown }).content
  if (!Array.isArray(content)) return ''
  return content
    .map((block) => {
      if (typeof block !== 'object' || block === null) return ''
      const record = block as { readonly type?: unknown; readonly text?: unknown }
      return record.type === 'text' && typeof record.text === 'string' ? record.text : ''
    })
    .join('')
}

/** Collect user/assistant message text from session events after `sinceSeq`. */
export function collectTurnMessages(events: readonly unknown[], sinceSeq: number): Array<{ role: 'user' | 'assistant'; text: string }> {
  const out: Array<{ role: 'user' | 'assistant'; text: string }> = []
  for (const raw of events) {
    if (typeof raw !== 'object' || raw === null) continue
    const event = raw as { readonly type?: unknown; readonly seq?: unknown; readonly data?: unknown }
    if (typeof event.seq !== 'number' || event.seq <= sinceSeq) continue
    if (event.type !== 'user/message' && event.type !== 'assistant/message') continue
    if (typeof event.data !== 'object' || event.data === null) continue
    const message = event.type === 'assistant/message'
      ? (event.data as { readonly message?: unknown }).message
      : event.data
    if (typeof message !== 'object' || message === null) continue
    const source = (message as { readonly source?: unknown }).source
    const sourceKind = typeof source === 'object' && source !== null
      ? (source as { readonly kind?: unknown }).kind
      : undefined
    if (event.type === 'user/message' && sourceKind !== 'user') continue
    if (event.type === 'assistant/message' && sourceKind !== 'model') continue
    const text = messageText(message).trim()
    if (text === '') continue
    out.push({ role: event.type === 'user/message' ? 'user' : 'assistant', text })
  }
  return out
}

/**
 * Wire a per-root-session turn watcher. Both the note collector and the
 * auto-draft consolidator consume `turn/end` events through this helper.
 */
export function installTurnWatcher(ctx: TurnWatcherHost, onTurn: (turn: TurnContext) => void | Promise<void>): () => void {
  const rootSessions = new WeakSet<object>()
  const sessionIds = new WeakMap<object, string>()
  const consumed = new WeakMap<object, number>()

  const stopMapping = ctx.on('agent/pre-step', async (payload: any, next: () => unknown) => {
    // agent/pre-step is a waterfall: always continue the chain with next().
    const agent = payload?.agent
    if (agent !== undefined && ctx.agents.roots().includes(agent)) {
      const session = agent.session
      if (session !== undefined) {
        rootSessions.add(session)
        sessionIds.set(session, agent.id)
      }
    }
    return next()
  })

  const stopEvents = ctx.on('session/event', (session: object, event: TurnEndEvent) => {
    if (event?.type !== 'turn/end' || !rootSessions.has(session)) return
    void (async () => {
      const sessionLike = session as SessionLike
      const sessionId = sessionIds.get(session)
      const cwd = sessionLike.header?.cwd
      if (sessionId === undefined || typeof cwd !== 'string' || cwd === '') return
      const seq = event.seq ?? 0
      const sinceSeq = consumed.get(session) ?? 0
      try {
        await onTurn({
          session,
          sessionId,
          cwd,
          seq,
          time: event.time ?? Date.now(),
          sinceSeq,
          markConsumed: () => consumed.set(session, seq),
        })
      } catch (error) {
        ctx.logger.warn(`dsh-project-wiki: turn handler failed: ${String(error)}`)
      }
    })()
  })

  return () => { stopMapping(); stopEvents() }
}

/** Append one redacted, bounded turn transcript block to the workspace notes file. */
export function installDraftCollector(ctx: TurnWatcherHost, service: WikiService): () => void {
  return installTurnWatcher(ctx, async (turn) => {
    const session = turn.session as SessionLike
    const messages = collectTurnMessages(session.events ?? [], turn.sinceSeq)
    if (messages.length === 0) {
      turn.markConsumed()
      return
    }

    const blocks: string[] = []
    let total = 0
    for (const message of messages) {
      const text = redactSecrets(message.text.slice(0, MAX_MESSAGE_CHARS))
      if (text === '') continue
      total += text.length + 8
      if (total > MAX_TURN_CHARS) break
      blocks.push(`${message.role}: ${text}`)
    }
    if (blocks.length === 0) {
      turn.markConsumed()
      return
    }

    const entry: WikiNoteEntry = {
      sessionId: turn.sessionId,
      seq: turn.seq,
      time: new Date(turn.time).toISOString(),
      text: blocks.join('\n\n'),
    }
    await service.appendNote(turn.cwd, entry)
    turn.markConsumed()
  })
}
