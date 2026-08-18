import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-connection'
import z from '@deepseek-ai/schemastery'
import { installAutoDraft, type AutoDraftOptions } from './auto-draft.ts'
import { installDraftCollector } from './drafts.ts'
import { createBlockAssembler } from './llm-assembler.ts'
import { installWikiMemorySummary } from './memory-summary.ts'
import { registerWikiRpc } from './rpc.ts'
import { WikiService } from './service.ts'
import { registerWikiTools } from './tools.ts'

export const name = 'dsh-project-wiki'
export const inject = ['agents', 'workspaceRegistry', 'tools', 'connection', 'llm']

export interface Config {
  readonly directory?: string
  readonly maxPages?: number
  /** When true, agents can only read the Wiki; propose/import/apply tools are not installed. */
  readonly readonly?: boolean
  /** Persist redacted user/model turn notes for later review or consolidation. */
  readonly captureDrafts?: boolean
  /** When true, session notes are consolidated into review proposals by the agent's own model. */
  readonly autoDraft?: boolean
  /** Min idle time after the last turn before auto-draft consolidation may run. */
  readonly draftIdleMs?: number
  readonly draftIntervalMs?: number
  readonly draftTimeoutMs?: number
  readonly draftMaxProposals?: number
  /** Provider/model override for auto-draft; both must be set together, otherwise the session route is used. */
  readonly draftProvider?: string
  readonly draftModel?: string
}

export const Config = z.object({
  directory: z.string().default('.dsh/wiki'),
  maxPages: z.number().step(1).min(1).max(10_000).default(1000),
  readonly: z.boolean().default(false),
  captureDrafts: z.boolean().default(false),
  autoDraft: z.boolean().default(false),
  draftIdleMs: z.number().step(1).min(60_000).max(24 * 60 * 60 * 1000).default(15 * 60 * 1000),
  draftIntervalMs: z.number().step(1).min(60_000).max(24 * 60 * 60 * 1000).default(10 * 60 * 1000),
  draftTimeoutMs: z.number().step(1).min(5_000).max(10 * 60 * 1000).default(60_000),
  draftMaxProposals: z.number().step(1).min(1).max(10).default(3),
  draftProvider: z.string(),
  draftModel: z.string(),
})

const MUTATING_TOOLS = new Set(['wiki_propose', 'wiki_import', 'wiki_apply_proposal'])

export function needsHumanApproval(exec: { readonly name: string; readonly signal: AbortSignal }, mounted: boolean): boolean {
  return mounted && !exec.signal.aborted && MUTATING_TOOLS.has(exec.name)
}

export function humanApprovalReason(toolName: string): string {
  return toolName === 'wiki_apply_proposal'
    ? 'This accepts a proposal into the durable project Wiki. Review its claims and cited source files first.'
    : 'This writes a durable Wiki proposal into the project workspace. Review the proposed claim and source files.'
}

/** Mount the workspace Wiki authority, root-Agent tools, and Web RPC. */
export function apply(ctx: Context, rawConfig: Config): void {
  const config = rawConfig as Required<Config>
  if ((config.draftProvider === undefined) !== (config.draftModel === undefined)) {
    throw new Error('dsh-project-wiki: draftProvider and draftModel must be configured together')
  }
  ctx.effect(() => {
    const service = new WikiService(ctx, config)
    const mounted = new Map<object, () => void | Promise<void>>()
    let alive = true

    const mount = (agent: any): void => {
      if (!alive || mounted.has(agent) || !ctx.agents.roots().includes(agent)) return
      const dispose = agent.ctx.effect(
        () => registerWikiTools(service, agent, { readonly: config.readonly }),
        'dsh-project-wiki: agent tools',
      )
      mounted.set(agent, dispose)
    }
    for (const agent of ctx.agents.roots()) mount(agent)
    const stopCreated = ctx.on('agent/created', ({ agent }: any) => { mount(agent) })
    const stopDisposed = ctx.on('agent/disposed', ({ agent }: any) => { mounted.delete(agent) })
    const stopApproval = ctx.on('tools/pre-execute', async (exec: any, next: () => Promise<any>) => {
      const downstream = await next()
      if (downstream.kind !== 'allow' || !needsHumanApproval(exec, mounted.has(exec.agent))) return downstream
      return { kind: 'ask' as const, reason: humanApprovalReason(exec.name) }
    })
    const removeRpc = registerWikiRpc(ctx, service)
    const stopMemorySummary = installWikiMemorySummary(ctx, service)
    const stopDraftCollector = config.captureDrafts || config.autoDraft
      ? installDraftCollector(ctx, service)
      : () => {}
    const autoDraftOptions: AutoDraftOptions = {
      enabled: config.autoDraft,
      idleMs: config.draftIdleMs,
      minIntervalMs: config.draftIntervalMs,
      timeoutMs: config.draftTimeoutMs,
      maxProposals: config.draftMaxProposals,
      maxOutputTokens: 1200,
      maxInputBytes: 32_000,
      ...(config.draftProvider === undefined ? {} : { provider: config.draftProvider }),
      ...(config.draftModel === undefined ? {} : { model: config.draftModel }),
    }
    const stopAutoDraft = installAutoDraft(ctx, service, autoDraftOptions, createBlockAssembler)

    return async () => {
      alive = false
      for (const stop of [stopCreated, stopDisposed, stopApproval, stopMemorySummary, stopDraftCollector, stopAutoDraft]) {
        try { stop() } catch (error) {
          ctx.logger.warn(`dsh-project-wiki: lifecycle cleanup failed: ${String(error)}`)
        }
      }
      const results = await Promise.allSettled([
        removeRpc(),
        ...[...mounted.values()].reverse().map(dispose => Promise.resolve().then(dispose)),
      ])
      for (const result of results) {
        if (result.status === 'rejected') {
          ctx.logger.warn(`dsh-project-wiki: contribution cleanup failed: ${String(result.reason)}`)
        }
      }
      mounted.clear()
    }
  }, 'dsh-project-wiki: host service')
}
