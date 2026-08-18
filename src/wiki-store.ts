import { createHash, randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { mkdir, readFile, readdir, realpath, rename, rm, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { parse, stringify } from 'yaml'
import { assertNoSecrets } from './secrets.ts'
import type {
  WikiActor,
  WikiAgingProposal,
  WikiHealthReport,
  WikiHistoryEntry,
  WikiOrphanPage,
  WikiPage,
  WikiPageInput,
  WikiPageKind,
  WikiPageStatus,
  WikiProposal,
  WikiProposalInput,
  WikiSearchHit,
  WikiSource,
  WikiStaleResult,
  WikiNoteEntry,
} from './types.ts'

interface WikiStoreOptions {
  readonly directory?: string
  readonly maxPages?: number
}

interface PageFrontmatter {
  readonly id: string
  readonly revision: number
  readonly slug: string
  readonly title: string
  readonly summary: string
  readonly tags: readonly string[]
  readonly kind: WikiPageKind
  readonly sources: readonly WikiSource[]
  readonly staleSources: readonly string[]
  readonly status: 'current' | 'stale'
  readonly createdAt: string
  readonly updatedAt: string
  readonly createdBy: WikiActor
  readonly updatedBy: WikiActor
}

interface HashCacheEntry {
  readonly size: bigint
  readonly mtimeNs: bigint
  readonly sha256: string
}

/** Parsed pages plus a fingerprint that changes whenever any page file changes. */
interface LoadedPages {
  readonly fingerprint: string
  readonly pages: WikiPage[]
}

const FRONTMATTER = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n)?([\s\S]*)$/
const MAX_SOURCE_BYTES = 20 * 1024 * 1024

function asRecord(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error(`${label} must be an object`)
  }
  return value as Record<string, unknown>
}

function requiredString(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.trim() === '') throw new Error(`${label} must be a non-empty string`)
  return value
}

function stringArray(value: unknown, label: string): string[] {
  if (!Array.isArray(value) || value.some(item => typeof item !== 'string')) {
    throw new Error(`${label} must be a string array`)
  }
  return value.map(String)
}

function actor(value: unknown, label: string): WikiActor {
  const record = asRecord(value, label)
  const kind = requiredString(record.kind, `${label}.kind`)
  if (kind !== 'agent' && kind !== 'web') throw new Error(`${label}.kind must be agent or web`)
  return { kind, sessionId: requiredString(record.sessionId, `${label}.sessionId`) }
}

function sources(value: unknown): WikiSource[] {
  if (!Array.isArray(value)) throw new Error('sources must be an array')
  return value.map((item, index) => {
    const record = asRecord(item, `sources[${index}]`)
    return {
      path: requiredString(record.path, `sources[${index}].path`),
      sha256: requiredString(record.sha256, `sources[${index}].sha256`),
    }
  })
}

function normalizeTags(tags: readonly string[] | undefined): string[] {
  const values = (tags ?? [])
    .map(tag => tag.trim().toLowerCase())
    .filter(Boolean)
    .map(tag => tag.slice(0, 40))
  return [...new Set(values)].slice(0, 12)
}

function slugify(title: string): string {
  const slug = title
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{Letter}\p{Number}]+/gu, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80)
  return slug || `page-${randomUUID().slice(0, 8)}`
}

function extractLinks(body: string): string[] {
  const links = [...body.matchAll(/\[\[([^\]]+)\]\]/g)]
    .map(match => match[1]?.trim().toLowerCase() ?? '')
    .filter(Boolean)
  return [...new Set(links)]
}

function deriveSummary(body: string): string {
  return body
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/[#>*_`\[\]()!-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 220)
}

function isInside(parent: string, child: string): boolean {
  const relative = path.relative(parent, child)
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative))
}

async function nearestExistingRealPath(candidate: string): Promise<string> {
  let current = candidate
  for (;;) {
    try {
      return await realpath(current)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      const parent = path.dirname(current)
      if (parent === current) throw error
      current = parent
    }
  }
}

function serializePage(page: WikiPage): string {
  const metadata: PageFrontmatter = {
    id: page.id,
    revision: page.revision,
    slug: page.slug,
    title: page.title,
    summary: page.summary,
    tags: page.tags,
    kind: page.kind,
    sources: page.sources,
    staleSources: page.staleSources,
    status: page.status,
    createdAt: page.createdAt,
    updatedAt: page.updatedAt,
    createdBy: page.createdBy,
    updatedBy: page.updatedBy,
  }
  return `---\n${stringify(metadata, { lineWidth: 0, aliasDuplicateObjects: false }).trimEnd()}\n---\n\n${page.body.trim()}\n`
}

function pageKind(value: unknown): WikiPageKind {
  return value === 'conventions' ? 'conventions' : 'knowledge'
}

function parsePage(source: string, filename: string): WikiPage {
  const match = FRONTMATTER.exec(source)
  if (match === null) throw new Error(`Wiki page ${filename} has invalid frontmatter`)
  const raw = asRecord(parse(match[1] ?? ''), `${filename} frontmatter`)
  const status = requiredString(raw.status, `${filename}.status`)
  if (status !== 'current' && status !== 'stale') throw new Error(`${filename}.status must be current or stale`)
  const revision = Number(raw.revision)
  if (!Number.isSafeInteger(revision) || revision < 1) throw new Error(`${filename}.revision must be a positive integer`)
  const body = (match[2] ?? '').trim()
  return {
    id: requiredString(raw.id, `${filename}.id`),
    revision,
    slug: requiredString(raw.slug, `${filename}.slug`),
    title: requiredString(raw.title, `${filename}.title`),
    summary: typeof raw.summary === 'string' ? raw.summary : '',
    tags: stringArray(raw.tags ?? [], `${filename}.tags`),
    kind: pageKind(raw.kind),
    body,
    links: extractLinks(body),
    sources: sources(raw.sources ?? []),
    staleSources: stringArray(raw.staleSources ?? [], `${filename}.staleSources`),
    status,
    createdAt: requiredString(raw.createdAt, `${filename}.createdAt`),
    updatedAt: requiredString(raw.updatedAt, `${filename}.updatedAt`),
    createdBy: actor(raw.createdBy, `${filename}.createdBy`),
    updatedBy: actor(raw.updatedBy, `${filename}.updatedBy`),
  }
}

function proposalFromJson(value: unknown, filename: string): WikiProposal {
  const raw = asRecord(value, filename)
  return {
    id: requiredString(raw.id, `${filename}.id`),
    title: requiredString(raw.title, `${filename}.title`),
    summary: typeof raw.summary === 'string' ? raw.summary : '',
    tags: stringArray(raw.tags ?? [], `${filename}.tags`),
    kind: pageKind(raw.kind),
    ...(raw.pageId === undefined ? {} : { pageId: requiredString(raw.pageId, `${filename}.pageId`) }),
    body: requiredString(raw.body, `${filename}.body`),
    sourcePaths: stringArray(raw.sourcePaths ?? [], `${filename}.sourcePaths`),
    createdAt: requiredString(raw.createdAt, `${filename}.createdAt`),
    createdBy: actor(raw.createdBy, `${filename}.createdBy`),
  }
}

function historyEntryOf(page: WikiPage): WikiHistoryEntry {
  return {
    id: page.id,
    revision: page.revision,
    slug: page.slug,
    title: page.title,
    kind: page.kind,
    body: page.body,
    sources: page.sources,
    updatedAt: page.updatedAt,
    updatedBy: page.updatedBy,
  }
}

/** Portable snapshot of the Wiki for sharing; imports only consume `pages`. */
export interface WikiExportBundle {
  readonly format: 'dsh-project-wiki-export'
  readonly version: 1
  readonly exportedAt: string
  readonly pages: readonly WikiPage[]
  readonly proposals: readonly WikiProposal[]
}

export interface WikiImportInput {
  readonly pages?: readonly unknown[]
}

/** Stable sort that sinks stale pages below fresh ones while keeping relative order. */
function demoteStale<T extends { readonly status: WikiPageStatus }>(hits: readonly T[]): T[] {
  const fresh: T[] = []
  const stale: T[] = []
  for (const hit of hits) (hit.status === 'stale' ? stale : fresh).push(hit)
  return [...fresh, ...stale]
}

function staleRank(status: WikiPageStatus): number {
  return status === 'stale' ? 1 : 0
}

function ftsQuery(query: string): string {
  return query
    .normalize('NFKC')
    .match(/[\p{Letter}\p{Number}_-]+/gu)
    ?.map(token => `"${token.replaceAll('"', '""')}"`)
    .join(' AND ') ?? ''
}

function lexicalHits(pages: readonly WikiPage[], query: string, limit: number): WikiSearchHit[] {
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean)
  return pages
    .map((page) => {
      const haystack = `${page.title} ${page.summary} ${page.tags.join(' ')} ${page.body}`.toLowerCase()
      const score = terms.reduce((total, term) => total + (haystack.includes(term) ? 1 : 0), 0)
      return { page, score }
    })
    .filter(item => terms.length === 0 || item.score > 0)
    .sort((left, right) =>
      staleRank(left.page.status) - staleRank(right.page.status)
      || right.score - left.score
      || right.page.updatedAt.localeCompare(left.page.updatedAt))
    .slice(0, limit)
    .map(({ page }) => ({
      id: page.id,
      slug: page.slug,
      title: page.title,
      summary: page.summary,
      tags: page.tags,
      status: page.status,
      updatedAt: page.updatedAt,
      snippet: page.summary || deriveSummary(page.body),
    }))
}

export class WikiStore {
  readonly workspacePath: string
  readonly root: string
  readonly pagesDirectory: string
  readonly proposalsDirectory: string
  readonly historyDirectory: string
  readonly indexPath: string
  readonly notesPath: string
  readonly draftCursorPath: string
  readonly maxPages: number

  private static readonly HASH_CACHE_LIMIT = 8192
  private static readonly ORPHAN_AGE_MS = 30 * 24 * 60 * 60 * 1000
  private static readonly PROPOSAL_AGE_MS = 14 * 24 * 60 * 60 * 1000
  private pagesCache: LoadedPages | undefined
  private readonly hashCache = new Map<string, HashCacheEntry>()
  private indexFingerprint: string | undefined
  private writeChain: Promise<unknown> = Promise.resolve()

  constructor(workspacePath: string, options: WikiStoreOptions = {}) {
    this.workspacePath = path.resolve(workspacePath)
    const directory = options.directory ?? '.dsh/wiki'
    if (path.isAbsolute(directory)) throw new Error('Wiki directory must be relative to the workspace')
    this.root = path.resolve(this.workspacePath, directory)
    if (!isInside(this.workspacePath, this.root)) throw new Error('Wiki directory must stay inside the workspace')
    this.pagesDirectory = path.join(this.root, 'pages')
    this.proposalsDirectory = path.join(this.root, 'proposals')
    this.historyDirectory = path.join(this.root, 'history')
    this.indexPath = path.join(this.root, '.index.sqlite')
    this.notesPath = path.join(this.root, 'notes.md')
    this.draftCursorPath = path.join(this.root, '.auto-draft.json')
    this.maxPages = Math.max(1, Math.min(options.maxPages ?? 1000, 10_000))
  }

  async ensureLayout(): Promise<void> {
    const workspaceRealPath = await realpath(this.workspacePath)
    const ancestorRealPath = await nearestExistingRealPath(this.root)
    if (!isInside(workspaceRealPath, ancestorRealPath)) {
      throw new Error('Wiki directory leaves the workspace through a symbolic link')
    }
    await mkdir(this.root, { recursive: true })
    const wikiRealPath = await realpath(this.root)
    if (!isInside(workspaceRealPath, wikiRealPath)) {
      throw new Error('Wiki directory leaves the workspace through a symbolic link')
    }
    await Promise.all([
      mkdir(this.pagesDirectory, { recursive: true }),
      mkdir(this.proposalsDirectory, { recursive: true }),
      mkdir(this.historyDirectory, { recursive: true }),
    ])
  }

  /** Read and parse every page file, cached until a page file's size or nanosecond mtime changes. */
  private async loadPages(): Promise<LoadedPages> {
    await this.ensureLayout()
    const names = (await readdir(this.pagesDirectory)).filter(name => name.endsWith('.md')).sort()
    const entries = await Promise.all(names.map(async (name) => {
      const full = path.join(this.pagesDirectory, name)
      const meta = await stat(full, { bigint: true })
      return { name, full, statKey: `${name}:${meta.size}:${meta.mtimeNs}` }
    }))
    const fingerprint = entries.map(entry => entry.statKey).join('|')
    if (this.pagesCache !== undefined && this.pagesCache.fingerprint === fingerprint) {
      return this.pagesCache
    }
    const pages = await Promise.all(entries.map(async ({ name, full }) => parsePage(
      await readFile(full, 'utf8'),
      name,
    )))
    pages.sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))
    this.pagesCache = { fingerprint, pages }
    return this.pagesCache
  }

  async listPages(): Promise<WikiPage[]> {
    return [...(await this.loadPages()).pages]
  }

  async readPage(idOrSlug: string): Promise<WikiPage> {
    const page = (await this.listPages()).find(item => item.id === idOrSlug || item.slug === idOrSlug)
    if (page === undefined) throw new Error(`Unknown wiki page '${idOrSlug}'`)
    return page
  }

  async savePage(input: WikiPageInput, actorValue: WikiActor): Promise<WikiPage> {
    return this.withWriteLock(async () => {
      const title = input.title.trim().slice(0, 160)
      const body = input.body.trim()
      if (title === '') throw new Error('title must be a non-empty string')
      if (body === '') throw new Error('body must be a non-empty string')
      const kind = input.kind === 'conventions' ? 'conventions' : 'knowledge'
      const summary = (input.summary?.trim() || deriveSummary(body)).slice(0, 300)
      const tags = normalizeTags(input.tags)
      assertNoSecrets(title, 'title')
      assertNoSecrets(summary, 'summary')
      assertNoSecrets(body, 'body')
      assertNoSecrets(tags.join(' '), 'tags')
      const pages = await this.listPages()
      const existing = input.id === undefined ? undefined : pages.find(page => page.id === input.id)
      if (input.id !== undefined && existing === undefined) throw new Error(`Unknown wiki page '${input.id}'`)
      if (existing === undefined && pages.length >= this.maxPages) throw new Error(`Wiki page limit (${this.maxPages}) reached`)

      const requestedSlug = existing?.slug ?? slugify(title)
      let slug = requestedSlug
      for (let suffix = 2; pages.some(page => page.slug === slug && page.id !== existing?.id); suffix += 1) {
        slug = `${requestedSlug.slice(0, 72)}-${suffix}`
      }
      const sourcePaths = input.sourcePaths === undefined
        ? existing?.sources.map(source => source.path) ?? []
        : input.sourcePaths
      const pageSources = await this.fingerprintSources(sourcePaths)
      const now = new Date().toISOString()
      const page: WikiPage = {
        id: existing?.id ?? `wiki_${randomUUID()}`,
        revision: (existing?.revision ?? 0) + 1,
        slug,
        title,
        summary,
        tags,
        kind,
        body,
        links: extractLinks(body),
        sources: pageSources,
        staleSources: [],
        status: 'current',
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
        createdBy: existing?.createdBy ?? actorValue,
        updatedBy: actorValue,
      }
      if (existing !== undefined) {
        // Archive the version being replaced before overwriting, for auditability.
        await this.archiveVersion(existing)
      }
      const nextPath = path.join(this.pagesDirectory, `${page.slug}.md`)
      await this.atomicWrite(nextPath, serializePage(page))
      if (existing !== undefined && existing.slug !== page.slug) {
        await rm(path.join(this.pagesDirectory, `${existing.slug}.md`), { force: true })
      }
      await this.rebuildIndex(await this.loadPages(), true)
      return page
    })
  }

  async deletePage(id: string): Promise<void> {
    await this.withWriteLock(async () => {
      const page = await this.readPage(id)
      await this.archiveVersion(page)
      await rm(path.join(this.pagesDirectory, `${page.slug}.md`))
      await this.rebuildIndex(await this.loadPages(), true)
    })
  }

  async search(query: string, limit = 20): Promise<WikiSearchHit[]> {
    const loaded = await this.loadPages()
    const pages = loaded.pages
    const boundedLimit = Math.max(1, Math.min(limit, 100))
    if (query.trim() === '') return lexicalHits(pages, '', boundedLimit)
    const match = ftsQuery(query)
    if (match === '') return []
    try {
      await this.ensureIndexFresh(loaded)
      const db = new DatabaseSync(this.indexPath)
      try {
        const rows = db.prepare(`
          SELECT id, snippet(wiki_fts, 5, '', '', ' ... ', 22) AS snippet
          FROM wiki_fts
          WHERE wiki_fts MATCH ?
          ORDER BY bm25(wiki_fts, 0, 0, 10, 6, 3, 1)
        `).all(match) as Array<{ id: string; snippet: string }>
        const byId = new Map(pages.map(page => [page.id, page]))
        const hits = rows.flatMap((row) => {
          const page = byId.get(row.id)
          return page === undefined ? [] : [{
            id: page.id,
            slug: page.slug,
            title: page.title,
            summary: page.summary,
            tags: page.tags,
            status: page.status,
            updatedAt: page.updatedAt,
            snippet: row.snippet || page.summary,
          }]
        })
        return demoteStale(hits).slice(0, boundedLimit)
      } finally {
        db.close()
      }
    } catch {
      return lexicalHits(pages, query, boundedLimit)
    }
  }

  async listProposals(): Promise<WikiProposal[]> {
    await this.ensureLayout()
    const names = (await readdir(this.proposalsDirectory)).filter(name => name.endsWith('.json')).sort()
    const proposals = await Promise.all(names.map(async name => proposalFromJson(
      JSON.parse(await readFile(path.join(this.proposalsDirectory, name), 'utf8')) as unknown,
      name,
    )))
    return proposals.sort((left, right) => right.createdAt.localeCompare(left.createdAt))
  }

  async createProposal(input: WikiProposalInput, actorValue: WikiActor): Promise<WikiProposal> {
    return this.withWriteLock(async () => {
      const title = input.title.trim().slice(0, 160)
      const body = input.body.trim()
      if (title === '') throw new Error('title must be a non-empty string')
      if (body === '') throw new Error('body must be a non-empty string')
      const kind = input.kind === 'conventions' ? 'conventions' : 'knowledge'
      const summary = (input.summary?.trim() || deriveSummary(body)).slice(0, 300)
      const tags = normalizeTags(input.tags)
      assertNoSecrets(title, 'title')
      assertNoSecrets(summary, 'summary')
      assertNoSecrets(body, 'body')
      assertNoSecrets(tags.join(' '), 'tags')
      const sourcePaths = await this.validateSourcePaths(input.sourcePaths ?? [])
      let pageId: string | undefined
      if (input.pageId !== undefined) {
        const target = (await this.listPages()).find(page => page.id === input.pageId || page.slug === input.pageId)
        if (target === undefined) throw new Error(`Unknown wiki page '${input.pageId}'`)
        pageId = target.id
      }
      const proposal: WikiProposal = {
        id: `proposal_${randomUUID()}`,
        title,
        summary,
        tags,
        kind,
        ...(pageId === undefined ? {} : { pageId }),
        body,
        sourcePaths,
        createdAt: new Date().toISOString(),
        createdBy: actorValue,
      }
      await this.ensureLayout()
      await this.atomicWrite(
        path.join(this.proposalsDirectory, `${proposal.id}.json`),
        `${JSON.stringify(proposal, null, 2)}\n`,
      )
      return proposal
    })
  }

  /**
   * Apply then reject the proposal. This deliberately does not take the write
   * lock itself: savePage and rejectProposal already serialize individually,
   * and nesting the lock here would deadlock against the inner acquisitions.
   */
  async applyProposal(id: string, actorValue: WikiActor): Promise<WikiPage> {
    const proposal = (await this.listProposals()).find(item => item.id === id)
    if (proposal === undefined) throw new Error(`Unknown wiki proposal '${id}'`)
    const page = await this.savePage({
      ...(proposal.pageId === undefined ? {} : { id: proposal.pageId }),
      title: proposal.title,
      summary: proposal.summary,
      tags: proposal.tags,
      kind: proposal.kind,
      body: proposal.body,
      sourcePaths: proposal.sourcePaths,
    }, actorValue)
    await this.rejectProposal(id)
    return page
  }

  async rejectProposal(id: string): Promise<void> {
    await this.withWriteLock(async () => {
      const proposal = (await this.listProposals()).find(item => item.id === id)
      if (proposal === undefined) throw new Error(`Unknown wiki proposal '${id}'`)
      await rm(path.join(this.proposalsDirectory, `${proposal.id}.json`))
    })
  }

  async backlinks(idOrSlug: string): Promise<WikiPage[]> {
    const target = await this.readPage(idOrSlug)
    const aliases = new Set([target.slug.toLowerCase(), target.title.toLowerCase()])
    return (await this.listPages()).filter(page => page.id !== target.id && page.links.some(link => aliases.has(link)))
  }

  /** Persist one page version into the archive before it is overwritten or deleted. */
  private async archiveVersion(page: WikiPage): Promise<void> {
    await this.ensureLayout()
    await this.atomicWrite(
      path.join(this.historyDirectory, `${page.id}-r${page.revision}.md`),
      serializePage(page),
    )
  }

  /** List archived revisions for a page, newest first. Works for deleted pages via slug. */
  async listHistory(idOrSlug: string): Promise<WikiHistoryEntry[]> {
    await this.ensureLayout()
    const key = idOrSlug.trim()
    const current = (await this.listPages()).find(page => page.id === key || page.slug === key.toLowerCase())
    const targetId = current?.id ?? (key.startsWith('wiki_') ? key : undefined)
    const targetSlug = current === undefined && targetId === undefined ? key.toLowerCase() : undefined
    const names = (await readdir(this.historyDirectory))
      .filter(name => name.endsWith('.md'))
    const archived = await Promise.all(names.map(async name => parsePage(
      await readFile(path.join(this.historyDirectory, name), 'utf8'),
      name,
    )))
    return archived
      .filter(page => targetId === undefined ? page.slug === targetSlug : page.id === targetId)
      .map(historyEntryOf)
      .sort((left, right) => right.revision - left.revision || right.updatedAt.localeCompare(left.updatedAt))
  }

  /** Read one archived revision of a page. */
  async readHistory(idOrSlug: string, revision: number): Promise<WikiHistoryEntry> {
    const entry = (await this.listHistory(idOrSlug)).find(item => item.revision === revision)
    if (entry === undefined) throw new Error(`Wiki page '${idOrSlug}' has no revision ${revision}`)
    return entry
  }

  /** Memory-hygiene overview: orphans, aging proposals, unresolved links, staleness. */
  async health(): Promise<WikiHealthReport> {
    await this.ensureLayout()
    const pages = await this.listPages()
    const proposals = await this.listProposals()
    const stale = await this.scanStale(false)
    const staleCount = stale.filter(item => item.status === 'stale').length

    const aliasToId = new Map<string, string>()
    for (const page of pages) {
      aliasToId.set(page.slug, page.id)
      aliasToId.set(page.title.toLowerCase(), page.id)
    }
    const inDegree = new Map<string, number>()
    const unresolved = new Set<string>()
    for (const page of pages) {
      const seen = new Set<string>()
      for (const link of page.links) {
        const target = aliasToId.get(link)
        if (target === undefined) {
          unresolved.add(link)
          continue
        }
        if (seen.has(target)) continue
        seen.add(target)
        inDegree.set(target, (inDegree.get(target) ?? 0) + 1)
      }
    }

    const now = Date.now()
    const orphanPages: WikiOrphanPage[] = pages
      .filter(page => (inDegree.get(page.id) ?? 0) === 0 && now - Date.parse(page.updatedAt) > WikiStore.ORPHAN_AGE_MS)
      .map(page => ({ id: page.id, slug: page.slug, title: page.title, status: page.status, updatedAt: page.updatedAt }))
      .sort((left, right) => left.updatedAt.localeCompare(right.updatedAt))

    const agingProposals: WikiAgingProposal[] = proposals
      .filter(proposal => now - Date.parse(proposal.createdAt) > WikiStore.PROPOSAL_AGE_MS)
      .map(proposal => ({
        id: proposal.id,
        title: proposal.title,
        createdAt: proposal.createdAt,
        ageDays: Math.floor((now - Date.parse(proposal.createdAt)) / (24 * 60 * 60 * 1000)),
      }))
      .sort((left, right) => right.ageDays - left.ageDays)

    return {
      pageCount: pages.length,
      proposalCount: proposals.length,
      staleCount,
      unresolvedLinkCount: unresolved.size,
      orphanPages,
      agingProposals,
    }
  }

  /** Bundle every accepted page and pending proposal for sharing across machines or teammates. */
  async exportWiki(): Promise<WikiExportBundle> {
    await this.ensureLayout()
    const [pages, proposals] = await Promise.all([this.listPages(), this.listProposals()])
    return {
      format: 'dsh-project-wiki-export',
      version: 1,
      exportedAt: new Date().toISOString(),
      pages,
      proposals,
    }
  }

  /** Import accepted pages from an export bundle as review proposals (never as accepted pages). */
  async importWiki(input: WikiImportInput, actorValue: WikiActor): Promise<{ created: number }> {
    if (!Array.isArray(input.pages)) throw new Error('import.pages must be an array')
    let created = 0
    for (const record of input.pages) {
      const raw = asRecord(record, 'import page')
      const title = typeof raw.title === 'string' ? raw.title.trim().slice(0, 160) : ''
      const body = typeof raw.body === 'string' ? raw.body.trim() : ''
      if (title === '' || body === '') continue
      const kind = raw.kind === 'conventions' ? 'conventions' : 'knowledge'
      const summary = typeof raw.summary === 'string' ? raw.summary.slice(0, 300) : undefined
      const tags = Array.isArray(raw.tags) && raw.tags.every(tag => typeof tag === 'string')
        ? raw.tags as string[]
        : undefined
      const directSourcePaths = raw.sourcePaths ?? raw.source_paths
      let sourcePaths: string[] | undefined
      if (Array.isArray(directSourcePaths) && directSourcePaths.every(item => typeof item === 'string')) {
        sourcePaths = directSourcePaths as string[]
      } else if (Array.isArray(raw.sources)) {
        const exportedPaths = raw.sources.map((source) => {
          if (typeof source !== 'object' || source === null || Array.isArray(source)) return undefined
          const sourcePath = (source as Record<string, unknown>).path
          return typeof sourcePath === 'string' ? sourcePath : undefined
        })
        if (exportedPaths.every((sourcePath): sourcePath is string => sourcePath !== undefined)) {
          sourcePaths = exportedPaths
        }
      }
      await this.createProposal({
        title,
        ...(summary === undefined ? {} : { summary }),
        ...(tags === undefined ? {} : { tags }),
        ...(kind === 'knowledge' ? {} : { kind }),
        body,
        ...(sourcePaths === undefined ? {} : { sourcePaths }),
      }, actorValue)
      created += 1
    }
    return { created }
  }

  /** Append one raw session-memory block to the workspace notes file. */
  async appendNote(entry: WikiNoteEntry): Promise<void> {
    await this.withWriteLock(async () => {
      await this.ensureLayout()
      let existing = ''
      try {
        existing = await readFile(this.notesPath, 'utf8')
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      }
      const block = `<!-- wiki-note: ${entry.sessionId} ${entry.seq} ${entry.time} -->\n${entry.text.trim()}\n`
      await this.atomicWrite(this.notesPath, `${existing.trimEnd()}${existing === '' ? '' : '\n\n'}${block}`)
    })
  }

  /** Parse the workspace notes file into its ordered blocks. */
  async readNotes(): Promise<WikiNoteEntry[]> {
    await this.ensureLayout()
    let content = ''
    try {
      content = await readFile(this.notesPath, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      return []
    }
    const entries: WikiNoteEntry[] = []
    for (const chunk of content.split(/(?=<!-- wiki-note: )/)) {
      const header = /^<!-- wiki-note: ([^\s]+) (\d+) ([^\s]+) -->\r?\n([\s\S]*)$/.exec(chunk)
      if (header === null) continue
      const sessionId = header[1]!
      const seq = Number(header[2])
      if (!Number.isSafeInteger(seq)) continue
      entries.push({ sessionId, seq, time: header[3]!, text: header[4]!.trim() })
    }
    return entries
  }

  /** Durable per-session consumption cursor for auto-draft consolidation. */
  async readDraftCursor(): Promise<Record<string, number>> {
    try {
      const raw = JSON.parse(await readFile(this.draftCursorPath, 'utf8')) as unknown
      if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return {}
      const cursor: Record<string, number> = {}
      for (const [sessionId, value] of Object.entries(raw as Record<string, unknown>)) {
        if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) cursor[sessionId] = value
      }
      return cursor
    } catch {
      return {}
    }
  }

  async writeDraftCursor(cursor: Record<string, number>): Promise<void> {
    await this.withWriteLock(async () => {
      await this.ensureLayout()
      await this.atomicWrite(this.draftCursorPath, `${JSON.stringify(cursor, null, 2)}\n`)
    })
  }

  async scanStale(persist = false): Promise<WikiStaleResult[]> {
    const run = async (): Promise<WikiStaleResult[]> => {
      await this.ensureLayout()
      const [workspaceRealPath, wikiRealPath] = await Promise.all([
        realpath(this.workspacePath),
        realpath(this.root),
      ])
      const pages = await this.listPages()
      const results = await Promise.all(pages.map(async (page): Promise<WikiStaleResult> => {
        const outcomes = await Promise.all(page.sources.map(async (source) => {
          try {
            const validated = await this.validateSourcePath(source.path, workspaceRealPath, wikiRealPath)
            if (validated === null) throw new Error('Source path is empty')
            const current = await this.hashFile(path.join(this.workspacePath, validated))
            return { stale: current !== source.sha256, path: source.path }
          } catch {
            return { stale: true, path: source.path }
          }
        }))
        const staleSources: string[] = []
        for (const outcome of outcomes) {
          if (outcome.stale) staleSources.push(outcome.path)
        }
        const status = staleSources.length === 0 ? 'current' : 'stale'
        if (persist && (status !== page.status || staleSources.join('\0') !== page.staleSources.join('\0'))) {
          const updated: WikiPage = { ...page, status, staleSources }
          await this.atomicWrite(path.join(this.pagesDirectory, `${page.slug}.md`), serializePage(updated))
        }
        return { pageId: page.id, title: page.title, status, staleSources }
      }))
      if (persist) await this.rebuildIndex(await this.loadPages(), true)
      return results
    }
    return persist ? this.withWriteLock(run) : run()
  }

  private async validateSourcePaths(paths: readonly string[]): Promise<string[]> {
    await this.ensureLayout()
    const [workspaceRealPath, wikiRealPath] = await Promise.all([
      realpath(this.workspacePath),
      realpath(this.root),
    ])
    const normalized: string[] = []
    for (const sourcePath of paths) {
      const validated = await this.validateSourcePath(sourcePath, workspaceRealPath, wikiRealPath)
      if (validated !== null) normalized.push(validated)
    }
    return [...new Set(normalized)].slice(0, 40)
  }

  /** Validate one workspace-relative source path against pre-resolved layout realpaths. */
  private async validateSourcePath(value: string, workspaceRealPath: string, wikiRealPath: string): Promise<string | null> {
    const trimmed = value.trim()
    if (trimmed === '') return null
    if (path.isAbsolute(trimmed)) throw new Error(`Source path '${trimmed}' must be workspace-relative`)
    const absolute = path.resolve(this.workspacePath, trimmed)
    if (!isInside(this.workspacePath, absolute)) throw new Error(`Source path '${trimmed}' leaves the workspace`)
    if (isInside(this.root, absolute)) throw new Error(`Source path '${trimmed}' cannot point into the wiki directory`)
    const targetRealPath = await realpath(absolute)
    if (!isInside(workspaceRealPath, targetRealPath)) {
      throw new Error(`Source path '${trimmed}' leaves the workspace through a symbolic link`)
    }
    if (isInside(wikiRealPath, targetRealPath)) {
      throw new Error(`Source path '${trimmed}' cannot point into the wiki directory`)
    }
    const metadata = await stat(absolute)
    if (!metadata.isFile()) throw new Error(`Source path '${trimmed}' must point to a file`)
    if (metadata.size > MAX_SOURCE_BYTES) throw new Error(`Source path '${trimmed}' exceeds 20 MiB`)
    return path.relative(this.workspacePath, absolute).split(path.sep).join('/')
  }

  private async fingerprintSources(paths: readonly string[]): Promise<WikiSource[]> {
    const normalized = await this.validateSourcePaths(paths)
    return Promise.all(normalized.map(async sourcePath => ({
      path: sourcePath,
      sha256: await this.hashFile(path.join(this.workspacePath, sourcePath)),
    })))
  }

  /** SHA-256 of a workspace source file, cached by size + nanosecond mtime. */
  private async hashFile(filename: string): Promise<string> {
    const meta = await stat(filename, { bigint: true })
    const cached = this.hashCache.get(filename)
    if (cached !== undefined && cached.size === meta.size && cached.mtimeNs === meta.mtimeNs) {
      return cached.sha256
    }
    const sha256 = createHash('sha256').update(await readFile(filename)).digest('hex')
    this.hashCache.set(filename, { size: meta.size, mtimeNs: meta.mtimeNs, sha256 })
    this.trimHashCache()
    return sha256
  }

  /** Bound the source hash cache; evict the oldest entries first when it overflows. */
  private trimHashCache(): void {
    if (this.hashCache.size <= WikiStore.HASH_CACHE_LIMIT) return
    const excess = this.hashCache.size - WikiStore.HASH_CACHE_LIMIT
    let removed = 0
    for (const key of this.hashCache.keys()) {
      if (removed >= excess) break
      this.hashCache.delete(key)
      removed += 1
    }
  }

  /** Serialize all write operations for this store so no read-modify-write races. */
  private async withWriteLock<T>(fn: () => Promise<T>): Promise<T> {
    const previous = this.writeChain
    let release!: () => void
    this.writeChain = new Promise<void>((resolve) => { release = resolve })
    await previous
    try {
      return await fn()
    } finally {
      release()
    }
  }

  private async atomicWrite(filename: string, contents: string): Promise<void> {
    await mkdir(path.dirname(filename), { recursive: true })
    const temporary = `${filename}.${process.pid}.${randomUUID()}.tmp`
    await writeFile(temporary, contents, { encoding: 'utf8', mode: 0o600 })
    await rename(temporary, filename)
  }

  /**
   * Rebuild the FTS index unless it already matches the given pages. Write
   * paths pass force=true because their pages just changed; read paths rely on
   * the fingerprint check plus an existence probe so a deleted index file is
   * recreated without re-reading the pages.
   */
  private async rebuildIndex(loaded: LoadedPages, force = false): Promise<void> {
    if (!force && this.indexFingerprint === loaded.fingerprint) {
      try {
        await stat(this.indexPath)
        return
      } catch {
        // Index file missing; fall through and rebuild it.
      }
    }
    await this.ensureLayout()
    const db = new DatabaseSync(this.indexPath)
    try {
      db.exec(`
        CREATE VIRTUAL TABLE IF NOT EXISTS wiki_fts USING fts5(
          id UNINDEXED,
          slug UNINDEXED,
          title,
          summary,
          tags,
          body,
          tokenize = 'unicode61'
        );
        DELETE FROM wiki_fts;
      `)
      const insert = db.prepare('INSERT INTO wiki_fts (id, slug, title, summary, tags, body) VALUES (?, ?, ?, ?, ?, ?)')
      for (const page of loaded.pages) {
        insert.run(page.id, page.slug, page.title, page.summary, page.tags.join(' '), page.body)
      }
    } finally {
      db.close()
    }
    this.indexFingerprint = loaded.fingerprint
  }

  /**
   * Make sure the FTS index matches the current pages before a read. Re-reads
   * inside the write lock so a concurrent writer's fresher pages win.
   */
  private async ensureIndexFresh(loaded: LoadedPages): Promise<void> {
    if (this.indexFingerprint === loaded.fingerprint) {
      try {
        await stat(this.indexPath)
        return
      } catch {
        // Index file missing; rebuild below.
      }
    }
    await this.withWriteLock(async () => {
      const fresh = await this.loadPages()
      await this.rebuildIndex(fresh)
    })
  }
}

export const wikiInternals = { deriveSummary, extractLinks, parsePage, serializePage, slugify }
