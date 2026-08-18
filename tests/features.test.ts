import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { WikiStore } from '../src/wiki-store.ts'
import { secretCategories } from '../src/secrets.ts'

const actor = { kind: 'web' as const, sessionId: 'session-test' }

async function fixture(run: (root: string, store: WikiStore) => Promise<void>): Promise<void> {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-project-wiki-features-'))
  try {
    await run(root, new WikiStore(root))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

test('rejects content that embeds secrets before it reaches pages or proposals', async () => {
  await fixture(async (root, store) => {
    await assert.rejects(
      store.savePage({ title: 'Credentials', body: 'The key is sk-abcdefghijklmnopqrstuvwxyz123456.' }, actor),
      /contains what looks like a secret \(api-key\)/,
    )
    await assert.rejects(
      store.createProposal({ title: 'AWS setup', body: 'AKIAIOSFODNN7EXAMPLE is the access key.' }, actor),
      /contains what looks like a secret \(aws-access-key\)/,
    )
    assert.deepEqual(secretCategories('plain documentation about tokens'), [])
    const saved = await store.savePage({ title: 'Fine', body: 'Nothing sensitive here.' }, actor)
    assert.equal(saved.title, 'Fine')
  })
})

test('persists and reloads the conventions page kind, and reads legacy pages as knowledge', async () => {
  await fixture(async (root, store) => {
    const conventions = await store.savePage({
      title: 'Commit rules',
      kind: 'conventions',
      body: 'Always use conventional commits.',
    }, actor)
    assert.equal(conventions.kind, 'conventions')
    const markdown = await readFile(path.join(root, '.dsh/wiki/pages/commit-rules.md'), 'utf8')
    assert.match(markdown, /kind: conventions/)

    const knowledge = await store.savePage({ title: 'General notes', body: 'Whatever.' }, actor)
    assert.equal(knowledge.kind, 'knowledge')

    // Legacy page without a kind field must still load (backward compatibility).
    const legacy = path.join(root, '.dsh/wiki/pages', 'legacy.md')
    await writeFile(legacy, '---\nid: wiki_legacy\nrevision: 1\nslug: legacy\ntitle: Legacy\ntags: []\nstatus: current\ncreatedAt: 2025-01-01T00:00:00.000Z\nupdatedAt: 2025-01-01T00:00:00.000Z\ncreatedBy: { kind: web, sessionId: s }\nupdatedBy: { kind: web, sessionId: s }\n---\n\nOld page without kind.\n')
    const legacyPage = await store.readPage('wiki_legacy')
    assert.equal(legacyPage.kind, 'knowledge')
  })
})

test('supports update proposals: propose with page_id then apply updates the accepted page in place', async () => {
  await fixture(async (_root, store) => {
    const original = await store.savePage({ title: 'Deploy commands', body: 'Old deploy flow.' }, actor)
    const update = await store.createProposal({
      title: 'Deploy commands (updated)',
      body: 'New deploy flow uses pnpm build.',
      pageId: original.id,
    }, { kind: 'agent', sessionId: 'agent-session' })
    assert.equal(update.pageId, original.id)

    const applied = await store.applyProposal(update.id, actor)
    assert.equal(applied.id, original.id)
    assert.equal(applied.revision, original.revision + 1)
    assert.match(applied.body, /pnpm build/)
    assert.equal((await store.listPages()).length, 1)

    await assert.rejects(
      store.createProposal({ title: 'Missing target', body: 'x', pageId: 'wiki_nope' }, actor),
      /Unknown wiki page/,
    )
  })
})

test('archives overwritten and deleted versions into history, readable via slug', async () => {
  await fixture(async (root, store) => {
    const first = await store.savePage({ title: 'Boundary', body: 'v1' }, actor)
    const second = await store.savePage({ id: first.id, title: 'Boundary', body: 'v2' }, actor)
    assert.equal(second.revision, 2)

    const history = await store.listHistory(first.id)
    assert.deepEqual(history.map(entry => entry.revision), [1])
    assert.equal(history[0]?.body, 'v1')
    assert.equal((await store.readHistory(first.id, 1)).title, 'Boundary')

    await store.deletePage(first.id)
    // History of a deleted page remains readable through its slug.
    const afterDelete = await store.listHistory('boundary')
    assert.deepEqual(afterDelete.map(entry => entry.revision), [2, 1])
    assert.equal((await readFile(path.join(root, `.dsh/wiki/history/${first.id}-r1.md`), 'utf8')).includes('v1'), true)

    const replacement = await store.savePage({ title: 'Boundary', body: 'replacement-v1' }, actor)
    await store.savePage({ id: replacement.id, title: 'Boundary', body: 'replacement-v2' }, actor)
    const replacementHistory = await store.listHistory('boundary')
    assert.deepEqual(replacementHistory.map(entry => [entry.id, entry.body]), [[replacement.id, 'replacement-v1']])
    assert.deepEqual((await store.listHistory(first.id)).map(entry => entry.body), ['v2', 'v1'])
  })
})

test('health report surfaces orphans, aging proposals, staleness, and unresolved links', async () => {
  await fixture(async (root, store) => {
    const old = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000).toISOString()
    const stale = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000).toISOString()
    await writeFile(path.join(root, 'source.ts'), 'v1\n')
    await store.savePage({
      title: 'Old orphan',
      body: 'Nobody links to me. [[missing-target]]',
      sourcePaths: ['source.ts'],
    }, actor)
    // Rewrite the stored timestamps to simulate an old page.
    const pagePath = path.join(root, '.dsh/wiki/pages/old-orphan.md')
    const pageText = await readFile(pagePath, 'utf8')
    await writeFile(pagePath, pageText.replace(/updatedAt: .*/, `updatedAt: ${old}`).replace(/createdAt: .*/, `createdAt: ${old}`))

    await store.savePage({ title: 'Fresh page', body: 'Recently written, no links.' }, actor)
    // Aging proposal.
    const proposal = await store.createProposal({ title: 'Aging review', body: 'Pending forever.' }, { kind: 'agent', sessionId: 'a' })
    const proposalPath = path.join(root, '.dsh/wiki/proposals', `${proposal.id}.json`)
    const proposalText = await readFile(proposalPath, 'utf8')
    await writeFile(proposalPath, proposalText.replace(/"createdAt": "[^"]*"/, `"createdAt": "${stale}"`))

    const health = await store.health()
    assert.equal(health.pageCount, 2)
    assert.equal(health.proposalCount, 1)
    assert.equal(health.staleCount, 0)
    assert.equal(health.unresolvedLinkCount, 1)
    assert.deepEqual(health.orphanPages.map(entry => entry.title), ['Old orphan'])
    assert.equal(health.agingProposals[0]?.title, 'Aging review')
    assert.ok(health.agingProposals[0]!.ageDays >= 30)
  })
})

test('export bundles the wiki and import recreates pages as review proposals', async () => {
  await fixture(async (root, store) => {
    await writeFile(path.join(root, 'source.ts'), 'exported source\n')
    await store.savePage({ title: 'Shared knowledge', body: '[[related]]', sourcePaths: ['source.ts'] }, actor)
    await store.savePage({ title: 'Shared convention', kind: 'conventions', body: 'Always test.' }, actor)

    const bundle = await store.exportWiki()
    assert.equal(bundle.format, 'dsh-project-wiki-export')
    assert.equal(bundle.pages.length, 2)
    assert.equal(bundle.proposals.length, 0)

    const result = await store.importWiki({ pages: bundle.pages }, { kind: 'agent', sessionId: 'importer' })
    assert.equal(result.created, 2)
    const proposals = await store.listProposals()
    assert.equal(proposals.length, 2)
    assert.deepEqual(proposals.map(proposal => proposal.kind).sort(), ['conventions', 'knowledge'])
    assert.deepEqual(proposals.find(proposal => proposal.title === 'Shared knowledge')?.sourcePaths, ['source.ts'])

    // Importing invalid records is skipped, and secrets are still rejected.
    const skipped = await store.importWiki({ pages: [{ title: '', body: 'no title' }] }, actor)
    assert.equal(skipped.created, 0)
    await assert.rejects(
      store.importWiki({ pages: [{ title: 'Leak', body: 'token=sk-abcdefghijklmnopqrstuvwxyz123456' }] }, actor),
      /contains what looks like a secret/,
    )
  })
})

test('search sinks stale pages below fresh ones while keeping relevance order', async () => {
  await fixture(async (root, store) => {
    await writeFile(path.join(root, 'a.ts'), 'v1\n')
    const stalePage = await store.savePage({ title: 'Stale boundary', body: 'The stale boundary rule.', sourcePaths: ['a.ts'] }, actor)
    await writeFile(path.join(root, 'a.ts'), 'v2\n')
    await store.scanStale(true)
    assert.equal((await store.readPage(stalePage.id)).status, 'stale')

    await store.savePage({ title: 'Fresh note', body: 'boundary' }, actor)
    const firstHit = await store.search('boundary', 1)
    assert.equal(firstHit[0]?.title, 'Fresh note', 'fresh results must win before the SQL limit is applied')
    const hits = await store.search('boundary', 10)
    assert.ok(hits.length >= 2)
    const staleIndex = hits.findIndex(hit => hit.id === stalePage.id)
    assert.ok(staleIndex > 0, 'stale page must not be the top hit when a fresh page matches')
  })
})
