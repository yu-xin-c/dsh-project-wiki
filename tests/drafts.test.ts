import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {
  extractProposalJson,
  extractionSystem,
  frameNotes,
  isBackoffError,
  nextBackoffMs,
  runConsolidation,
  shouldConsolidate,
  type ConsolidationDeps,
} from '../src/auto-draft.ts'
import { collectTurnMessages, messageText } from '../src/drafts.ts'
import type { AssemblerLike } from '../src/llm-assembler.ts'
import { redactSecrets } from '../src/secrets.ts'
import type { TurnContext } from '../src/drafts.ts'
import type { WikiNoteEntry } from '../src/types.ts'
import { WikiStore } from '../src/wiki-store.ts'

const actor = { kind: 'web' as const, sessionId: 'session-test' }

async function fixture(run: (root: string, store: WikiStore) => Promise<void>): Promise<void> {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-project-wiki-drafts-'))
  try {
    await run(root, new WikiStore(root))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

function turn(overrides: Partial<TurnContext> = {}): TurnContext {
  return {
    session: { requestContext: () => ({ provider: 'provider-x', model: 'model-y' }) },
    sessionId: 'session-1',
    cwd: '/workspace',
    seq: 10,
    time: Date.now(),
    sinceSeq: 0,
    markConsumed: () => {},
    ...overrides,
  }
}

function notes(entries: Array<Partial<WikiNoteEntry> & { text: string }>): WikiNoteEntry[] {
  return entries.map((entry, index) => ({
    sessionId: entry.sessionId ?? 'session-1',
    seq: entry.seq ?? index + 1,
    time: entry.time ?? '2025-01-01T00:00:00.000Z',
    text: entry.text,
  }))
}

function fakeLlm(output: string): ConsolidationDeps['llm'] {
  return {
    async *stream() {
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: output }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: output } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  }
}

function fakeAssembler(): AssemblerLike {
  let text = ''
  let finish: AssemblerLike['finish']
  return {
    push(chunk: any) {
      if (chunk?.type === 'text-delta' && typeof chunk.text === 'string') text += chunk.text
      if (chunk?.type === 'finish') finish = chunk.reason
    },
    get finish() { return finish },
    blocks() { return text === '' ? [] : [{ type: 'text', text }] },
  }
}

test('redactSecrets replaces secret shapes and leaves plain prose alone', () => {
  assert.equal(redactSecrets('key sk-abcdefghijklmnopqrstuvwxyz123456 here'), 'key [redacted:api-key] here')
  assert.equal(redactSecrets('aws AKIAIOSFODNN7EXAMPLE token'), 'aws [redacted:aws-access-key] token')
  assert.equal(redactSecrets('-----BEGIN PRIVATE KEY-----'), '[redacted:private-key]')
  assert.equal(redactSecrets('documentation about authentication flows'), 'documentation about authentication flows')
})

test('messageText extracts text blocks and ignores other content', () => {
  assert.equal(messageText({ content: [{ type: 'text', text: 'hello' }, { type: 'image', url: 'x' }] }), 'hello')
  assert.equal(messageText({ content: [] }), '')
  assert.equal(messageText(null), '')
})

test('collectTurnMessages picks user/assistant text after a seq and skips tool events', () => {
  const events = [
    { type: 'user/message', seq: 1, data: { content: [{ type: 'text', text: 'hello' }] } },
    { type: 'tool/call', seq: 2, data: { name: 'bash' } },
    { type: 'tool/result', seq: 3, data: { content: [] } },
    { type: 'assistant/message', seq: 4, data: { content: [{ type: 'text', text: 'done' }] } },
  ]
  assert.deepEqual(collectTurnMessages(events, 0), [
    { role: 'user', text: 'hello' },
    { role: 'assistant', text: 'done' },
  ])
  assert.deepEqual(collectTurnMessages(events, 4), [])
  assert.deepEqual(collectTurnMessages(events, 3), [{ role: 'assistant', text: 'done' }])
})

test('notes file round-trips appended blocks in order', async () => {
  await fixture(async (_root, store) => {
    await store.appendNote({ sessionId: 's1', seq: 5, time: '2025-01-01T00:00:00.000Z', text: 'user: hello\n\nassistant: hi' })
    await store.appendNote({ sessionId: 's2', seq: 7, time: '2025-01-02T00:00:00.000Z', text: 'assistant: ok' })
    const entries = await store.readNotes()
    assert.equal(entries.length, 2)
    assert.equal(entries[0]!.sessionId, 's1')
    assert.equal(entries[0]!.seq, 5)
    assert.match(entries[0]!.text, /user: hello/)
    assert.equal(entries[1]!.sessionId, 's2')
  })
})

test('draft cursor persists per-session consumption across store instances', async () => {
  await fixture(async (root, _store) => {
    const first = new WikiStore(root)
    await first.writeDraftCursor({ 'session-1': 12, 'session-2': 3 })
    const second = new WikiStore(root)
    assert.deepEqual(await second.readDraftCursor(), { 'session-1': 12, 'session-2': 3 })
    // Invalid cursor files fall back to empty.
    await second.writeDraftCursor({})
    assert.deepEqual(await new WikiStore(root).readDraftCursor(), {})
  })
})

test('frameNotes keeps the most recent entries within the byte budget', () => {
  const entries = notes([{ text: 'a'.repeat(500) }, { text: 'b'.repeat(500) }, { text: 'c'.repeat(500) }])
  const framed = frameNotes(entries, 1200)
  assert.ok(framed.includes('c'.repeat(500)))
  assert.ok(framed.includes('b'.repeat(500)))
  assert.ok(!framed.includes('a'.repeat(500)), 'oldest entry is dropped when over budget')
})

test('extractProposalJson parses fenced and bare JSON and validates fields', () => {
  const payload = '{"proposals":[{"title":"Boundary","summary":"S","tags":["a"],"kind":"conventions","body":"The boundary."}]}'
  assert.equal(extractProposalJson(`\`\`\`json\n${payload}\n\`\`\``, 3)![0]!.kind, 'conventions')
  assert.equal(extractProposalJson(payload, 3)![0]!.title, 'Boundary')
  assert.equal(extractProposalJson('not json', 3), undefined)
  assert.equal(extractProposalJson('{"proposals":"nope"}', 3), undefined)
  assert.equal(extractProposalJson('{"proposals":[{"title":"","body":"x"}]}', 3), undefined)
  // Unknown kind falls back to no kind field (treated as knowledge at save time).
  assert.equal('kind' in extractProposalJson('{"proposals":[{"title":"T","body":"B","kind":"bogus"}]}', 3)![0]!, false)
})

test('runConsolidation creates proposals from notes and advances the durable cursor', async () => {
  await fixture(async (_root, store) => {
    const output = JSON.stringify({
      proposals: [
        { title: 'Auth design', summary: 'JWT chosen', tags: ['auth'], body: 'Use JWT with refresh tokens.' },
        { title: 'Commit rules', kind: 'conventions', body: 'Conventional commits only.' },
      ],
    })
    const cursor: Record<string, number> = { 'session-1': 2 }
    const deps: ConsolidationDeps = {
      llm: fakeLlm(output),
      createAssembler: fakeAssembler,
      createProposal: input => store.createProposal(input, actor).then(() => undefined),
      writeCursor: async next => { Object.assign(cursor, next) },
    }
    const result = await runConsolidation(deps, notes([
      { sessionId: 'session-1', seq: 1, text: 'old' },
      { sessionId: 'session-1', seq: 2, text: 'old' },
      { sessionId: 'session-1', seq: 3, text: 'user: pick JWT' },
      { sessionId: 'session-1', seq: 4, text: 'assistant: done' },
    ]), cursor, { enabled: true, idleMs: 0, minIntervalMs: 0, timeoutMs: 1000, maxProposals: 3, maxOutputTokens: 1000, maxInputBytes: 32_000, sessionId: 'session-1' }, turn())

    assert.equal(result.created, 2)
    const proposals = await store.listProposals()
    assert.equal(proposals.length, 2)
    assert.deepEqual(proposals.map(proposal => proposal.kind).sort(), ['conventions', 'knowledge'])
    assert.equal(cursor['session-1'], 4)
  })
})

test('runConsolidation leaves the cursor untouched when the model call fails', async () => {
  await fixture(async (_root, store) => {
    const cursor: Record<string, number> = {}
    const deps: ConsolidationDeps = {
      llm: {
        async *stream() {
          yield { type: 'finish', reason: { kind: 'error', failure: { message: 'quota exceeded' } } }
        },
      },
      createAssembler: fakeAssembler,
      createProposal: input => store.createProposal(input, actor).then(() => undefined),
      writeCursor: async next => { Object.assign(cursor, next) },
    }
    await assert.rejects(
      runConsolidation(deps, notes([{ text: 'unconsumed' }]), cursor, { enabled: true, idleMs: 0, minIntervalMs: 0, timeoutMs: 1000, maxProposals: 3, maxOutputTokens: 1000, maxInputBytes: 32_000, sessionId: 'session-1' }, turn()),
      /quota exceeded/,
    )
    assert.deepEqual(cursor, {}, 'cursor must not advance on failure so notes are retried')
    assert.equal((await store.listProposals()).length, 0)
  })
})

test('shouldConsolidate requires both idle time and cooldown to elapse', () => {
  const base = { now: 1000, lastActivityAt: 0, lastRunAt: 0, idleMs: 300, minIntervalMs: 200 }
  assert.equal(shouldConsolidate({ ...base, lastActivityAt: 800 }), false, 'not idle enough')
  assert.equal(shouldConsolidate({ ...base, lastActivityAt: 500, lastRunAt: 900 }), false, 'cooldown not elapsed')
  assert.equal(shouldConsolidate({ ...base, lastActivityAt: 500, lastRunAt: 700 }), true, 'idle + cooldown both satisfied')
})

test('nextBackoffMs grows exponentially and caps', () => {
  assert.equal(nextBackoffMs(1, 1000, 10_000), 1000)
  assert.equal(nextBackoffMs(2, 1000, 10_000), 2000)
  assert.equal(nextBackoffMs(3, 1000, 10_000), 4000)
  assert.equal(nextBackoffMs(5, 1000, 10_000), 10_000)
  assert.equal(nextBackoffMs(20, 1000, 10_000), 10_000)
})

test('isBackoffError recognizes quota and rate-limit failure classes', () => {
  assert.equal(isBackoffError(Object.assign(new Error('quota'), { code: 'QUOTA' })), true)
  assert.equal(isBackoffError(Object.assign(new Error('rate'), { code: 'RATE_LIMIT' })), true)
  assert.equal(isBackoffError(Object.assign(new Error('auth'), { code: 'AUTH' })), false)
  assert.equal(isBackoffError(new Error('plain')), false)
})

test('extractionSystem lists existing pages and demands merge via page_id', () => {
  const system = extractionSystem([{ id: 'wiki_1', slug: 'auth-design', title: 'Auth design' }])
  assert.match(system, /auth-design — Auth design/)
  assert.match(system, /page_id/)
  assert.match(system, /do not propose duplicates/)
  assert.ok(!extractionSystem([]).includes('Existing accepted pages'))
})

test('extractProposalJson parses page_id and runConsolidation drops unresolvable page_id targets', async () => {
  await fixture(async (_root, store) => {
    const target = await store.savePage({ title: 'Auth design', body: 'JWT' }, actor)
    const parsed = extractProposalJson('{"proposals":[{"title":"Update","body":"B","page_id":"auth-design"}]}', 3)
    assert.equal(parsed![0]!.pageId, 'auth-design')

    // Model outputs: one valid page_id update, one bogus page_id, one new page.
    const output = JSON.stringify({
      proposals: [
        { title: 'Auth update', body: 'Use refresh tokens.', page_id: 'auth-design' },
        { title: 'Ghost update', body: 'Targets nothing.', page_id: 'no-such-page' },
        { title: 'New topic', body: 'Fresh knowledge.' },
      ],
    })
    const cursor: Record<string, number> = {}
    const deps: ConsolidationDeps = {
      llm: fakeLlm(output),
      createAssembler: fakeAssembler,
      createProposal: input => store.createProposal(input, actor).then(() => undefined),
      writeCursor: async next => { Object.assign(cursor, next) },
    }
    const existingRefs = [{ id: target.id, slug: target.slug, title: target.title }]
    const result = await runConsolidation(deps, notes([{ text: 'note' }]), cursor,
      { enabled: true, idleMs: 0, minIntervalMs: 0, timeoutMs: 1000, maxProposals: 3, maxOutputTokens: 1000, maxInputBytes: 32_000, sessionId: 'session-1' },
      turn(), existingRefs)

    assert.equal(result.created, 2, 'bogus page_id proposal must be dropped')
    const proposals = await store.listProposals()
    assert.equal(proposals.length, 2)
    const update = proposals.find(proposal => proposal.pageId === target.id)
    assert.ok(update !== undefined, 'valid page_id proposal kept')
    assert.equal(cursor['session-1'], 1, 'cursor still advances after dropping invalid targets')
  })
})

test('callLlm surfaces the machine-routable failure code for backoff', async () => {
  await fixture(async (_root, store) => {
    const cursor: Record<string, number> = {}
    const deps: ConsolidationDeps = {
      llm: {
        async *stream() {
          yield { type: 'finish', reason: { kind: 'error', failure: { message: 'quota exceeded', code: 'QUOTA' } } }
        },
      },
      createAssembler: fakeAssembler,
      createProposal: input => store.createProposal(input, actor).then(() => undefined),
      writeCursor: async next => { Object.assign(cursor, next) },
    }
    await assert.rejects(
      runConsolidation(deps, notes([{ text: 'x' }]), cursor, { enabled: true, idleMs: 0, minIntervalMs: 0, timeoutMs: 1000, maxProposals: 3, maxOutputTokens: 1000, maxInputBytes: 32_000, sessionId: 'session-1' }, turn()),
      (error: any) => error.code === 'QUOTA',
    )
  })
})
