import assert from 'node:assert/strict'
import test from 'node:test'
import { composeWikiSummary, SUMMARY_BUDGET_BYTES } from '../src/memory-summary.ts'
import type { WikiPageSummary, WikiSnapshot } from '../src/service.ts'
import type { WikiProposal } from '../src/types.ts'

const actor = { kind: 'web' as const, sessionId: 'session-test' }

function page(input: {
  id: string
  title: string
  slug?: string
  summary?: string
  tags?: string[]
  kind?: 'knowledge' | 'conventions'
  links?: string[]
  status?: 'current' | 'stale'
  staleSources?: string[]
  updatedAt?: string
}): WikiPageSummary {
  return {
    id: input.id,
    revision: 1,
    slug: input.slug ?? input.title.toLowerCase().replace(/\s+/g, '-'),
    title: input.title,
    summary: input.summary ?? '',
    tags: input.tags ?? [],
    kind: input.kind ?? 'knowledge',
    links: input.links ?? [],
    sourceCount: input.links?.length ?? 0,
    staleSources: input.staleSources ?? [],
    status: input.status ?? 'current',
    updatedAt: input.updatedAt ?? '2025-01-01T00:00:00.000Z',
    updatedBy: actor,
  }
}

function proposal(title: string): WikiProposal {
  return { id: `proposal_${title}`, title, summary: '', tags: [], kind: 'knowledge', body: '', sourcePaths: [], createdAt: '2025-01-01T00:00:00.000Z', createdBy: actor }
}

function snapshot(pages: WikiPageSummary[], proposals: WikiProposal[] = []): WikiSnapshot {
  return {
    scope: { workspaceId: 'ws-1', workspaceName: 'Demo Project', cwd: '/workspace', wikiDirectory: '/workspace/.dsh/wiki' },
    pages,
    proposals,
    generatedAt: '2025-01-01T00:00:00.000Z',
  }
}

test('returns undefined for an empty wiki so nothing is injected', () => {
  assert.equal(composeWikiSummary(snapshot([])), undefined)
})

test('renders overview counts, stale flags, and proposal titles', () => {
  const pages = [
    page({ id: 'p1', title: 'Module boundaries', status: 'stale', staleSources: ['src/mod.ts'] }),
    page({ id: 'p2', title: 'Deploy commands' }),
  ]
  const text = composeWikiSummary(snapshot(pages, [proposal('New auth design')]))!
  assert.match(text, /Demo Project/)
  assert.match(text, /2 pages · 1 proposal awaiting approval · 1 stale/)
  assert.match(text, /module-boundaries — Module boundaries · STALE/)
  assert.match(text, /Stale pages \(source files changed/)
  assert.match(text, /New auth design/)
  assert.match(text, /<system-reminder>[\s\S]*<\/system-reminder>/)
})

test('ranks pages by incoming links, then recency', () => {
  const pages = [
    page({ id: 'hub', title: 'Hub page', updatedAt: '2025-01-01T00:00:00.000Z' }),
    page({ id: 'leaf', title: 'Leaf page', links: ['hub-page'], updatedAt: '2025-01-03T00:00:00.000Z' }),
  ]
  const text = composeWikiSummary(snapshot(pages))!
  const hubIndex = text.indexOf('hub-page — Hub page')
  const leafIndex = text.indexOf('leaf-page — Leaf page')
  assert.ok(hubIndex >= 0 && leafIndex >= 0)
  assert.ok(hubIndex < leafIndex, 'most-linked page must come first')
})

test('lists conventions pages before knowledge pages and marks them', () => {
  const pages = [
    page({ id: 'k1', title: 'Heavily linked knowledge', links: ['k1', 'conv-page'], updatedAt: '2025-01-01T00:00:00.000Z' }),
    page({ id: 'c1', title: 'Commit style rules', kind: 'conventions', updatedAt: '2024-01-01T00:00:00.000Z' }),
  ]
  const text = composeWikiSummary(snapshot(pages))!
  const convIndex = text.indexOf('commit-style-rules — Commit style rules · current · conventions')
  const knowledgeIndex = text.indexOf('heavily-linked-knowledge — Heavily linked knowledge')
  assert.ok(convIndex >= 0 && knowledgeIndex >= 0)
  assert.ok(convIndex < knowledgeIndex, 'conventions page must come first despite lower link count')
})

test('counts unresolved [[links]] in the overview line', () => {
  const pages = [
    page({ id: 'p1', title: 'Known page' }),
    page({ id: 'p2', title: 'Writer page', links: ['known-page', 'not-created-yet'] }),
  ]
  const text = composeWikiSummary(snapshot(pages))!
  assert.match(text, /1 unresolved \[\[link\]\]/)
})

test('stays within the UTF-8 byte budget even with many pages', () => {
  const pages = Array.from({ length: 200 }, (_, index) =>
    page({
      id: `p${index}`,
      title: `Module ${index} design`,
      slug: `module-${index}-design`,
      links: index > 0 ? [`module-${index - 1}-design`] : [],
      status: index % 10 === 0 ? 'stale' : 'current',
      staleSources: index % 10 === 0 ? ['src/mod.ts'] : [],
    }))
  const text = composeWikiSummary(snapshot(pages), SUMMARY_BUDGET_BYTES)!
  assert.ok(new TextEncoder().encode(text).length <= SUMMARY_BUDGET_BYTES, 'summary must respect the byte budget')
  assert.match(text, /200 pages/)
})

test('bounds large stale and proposal title sections, not only the top-page list', () => {
  const pages = Array.from({ length: 100 }, (_, index) => page({
    id: `stale-${index}`,
    title: `Very long stale page ${index} ${'x'.repeat(80)}`,
    status: 'stale',
    staleSources: ['src/changed.ts'],
  }))
  const proposals = Array.from({ length: 100 }, (_, index) => proposal(
    `Very long proposal ${index} ${'y'.repeat(80)}`,
  ))
  const text = composeWikiSummary(snapshot(pages, proposals), SUMMARY_BUDGET_BYTES)!
  assert.ok(new TextEncoder().encode(text).length <= SUMMARY_BUDGET_BYTES)
  assert.match(text, /<\/system-reminder>$/)
  assert.match(text, /\(\+95 more\)/)
})
