// src/index.ts
import z from "@deepseek-ai/schemastery";

// src/rpc.ts
function record(value, label) {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`${label} must be an object`);
  }
  return value;
}
function string(value, label) {
  if (typeof value !== "string" || value.trim() === "") throw new Error(`${label} must be a non-empty string`);
  return value;
}
function optionalString(value, label) {
  if (value === void 0) return void 0;
  if (typeof value !== "string") throw new Error(`${label} must be a string`);
  return value;
}
function strings(value, label) {
  if (value === void 0) return void 0;
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
    throw new Error(`${label} must be a string array`);
  }
  return value.map(String);
}
function number(value, label, fallback) {
  if (value === void 0) return fallback;
  if (typeof value !== "number" || !Number.isSafeInteger(value)) throw new Error(`${label} must be an integer`);
  return value;
}
function scope(payload) {
  return { sessionId: string(payload.sessionId, "sessionId"), actorKind: "web" };
}
function pageInput(value) {
  const raw = record(value, "input");
  return {
    ...raw.id === void 0 ? {} : { id: string(raw.id, "input.id") },
    title: string(raw.title, "input.title"),
    ...raw.summary === void 0 ? {} : { summary: optionalString(raw.summary, "input.summary") ?? "" },
    ...raw.tags === void 0 ? {} : { tags: strings(raw.tags, "input.tags") ?? [] },
    body: string(raw.body, "input.body"),
    ...raw.sourcePaths === void 0 ? {} : { sourcePaths: strings(raw.sourcePaths, "input.sourcePaths") ?? [] }
  };
}
function errorResult(error, aborted) {
  const message = aborted ? "The wiki request was cancelled." : error instanceof Error ? error.message : String(error);
  const badRequest = /must|required|Unknown wiki|workspace|source|page limit|cancelled/.test(message);
  return {
    ok: false,
    error: {
      code: badRequest ? "bad-request" : "internal",
      message,
      details: badRequest ? { issues: [] } : {}
    }
  };
}
function registerWikiRpc(ctx, service) {
  return ctx.connection.rpc.handle("/dsh-project-wiki", async (endpoint, rawPayload, signal) => {
    try {
      if (signal.aborted) throw new Error("The wiki request was cancelled.");
      const payload = record(rawPayload, "payload");
      switch (endpoint) {
        case "snapshot":
          return { ok: true, value: await service.snapshot(scope(payload), signal) };
        case "read":
          return { ok: true, value: await service.read(scope(payload), string(payload.pageId, "pageId"), signal) };
        case "search":
          return {
            ok: true,
            value: await service.search(
              scope(payload),
              typeof payload.query === "string" ? payload.query : "",
              number(payload.limit, "limit", 30),
              signal
            )
          };
        case "save":
          return { ok: true, value: await service.save(scope(payload), pageInput(payload.input), signal) };
        case "delete":
          await service.delete(scope(payload), string(payload.pageId, "pageId"), signal);
          return { ok: true, value: { deleted: true } };
        case "propose": {
          const input = pageInput(payload.input);
          const { id: _ignoredId, ...proposalInput } = input;
          return { ok: true, value: await service.propose(scope(payload), proposalInput, signal) };
        }
        case "apply-proposal":
          return { ok: true, value: await service.applyProposal(scope(payload), string(payload.proposalId, "proposalId"), signal) };
        case "reject-proposal":
          await service.rejectProposal(scope(payload), string(payload.proposalId, "proposalId"), signal);
          return { ok: true, value: { rejected: true } };
        case "backlinks":
          return { ok: true, value: await service.backlinks(scope(payload), string(payload.pageId, "pageId"), signal) };
        case "scan-stale":
          return { ok: true, value: await service.scanStale(scope(payload), true, signal) };
        default:
          throw new Error(`Unknown wiki endpoint '${endpoint}'`);
      }
    } catch (error) {
      return errorResult(error, signal.aborted);
    }
  }, { authority: "loopback" });
}

// src/service.ts
import { SessionId } from "@deepseek-ai/dsh-session";

// src/wiki-store.ts
import { createHash, randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { mkdir, readFile, readdir, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { parse, stringify } from "yaml";
var FRONTMATTER = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n)?([\s\S]*)$/;
var MAX_SOURCE_BYTES = 20 * 1024 * 1024;
function asRecord(value, label) {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`${label} must be an object`);
  }
  return value;
}
function requiredString(value, label) {
  if (typeof value !== "string" || value.trim() === "") throw new Error(`${label} must be a non-empty string`);
  return value;
}
function stringArray(value, label) {
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
    throw new Error(`${label} must be a string array`);
  }
  return value.map(String);
}
function actor(value, label) {
  const record2 = asRecord(value, label);
  const kind = requiredString(record2.kind, `${label}.kind`);
  if (kind !== "agent" && kind !== "web") throw new Error(`${label}.kind must be agent or web`);
  return { kind, sessionId: requiredString(record2.sessionId, `${label}.sessionId`) };
}
function sources(value) {
  if (!Array.isArray(value)) throw new Error("sources must be an array");
  return value.map((item, index) => {
    const record2 = asRecord(item, `sources[${index}]`);
    return {
      path: requiredString(record2.path, `sources[${index}].path`),
      sha256: requiredString(record2.sha256, `sources[${index}].sha256`)
    };
  });
}
function normalizeTags(tags) {
  const values = (tags ?? []).map((tag) => tag.trim().toLowerCase()).filter(Boolean).map((tag) => tag.slice(0, 40));
  return [...new Set(values)].slice(0, 12);
}
function slugify(title) {
  const slug = title.normalize("NFKC").toLowerCase().replace(/[^\p{Letter}\p{Number}]+/gu, "-").replace(/^-+|-+$/g, "").slice(0, 80);
  return slug || `page-${randomUUID().slice(0, 8)}`;
}
function extractLinks(body) {
  const links = [...body.matchAll(/\[\[([^\]]+)\]\]/g)].map((match) => match[1]?.trim().toLowerCase() ?? "").filter(Boolean);
  return [...new Set(links)];
}
function deriveSummary(body) {
  return body.replace(/```[\s\S]*?```/g, " ").replace(/[#>*_`\[\]()!-]/g, " ").replace(/\s+/g, " ").trim().slice(0, 220);
}
function isInside(parent, child) {
  const relative = path.relative(parent, child);
  return relative === "" || !relative.startsWith("..") && !path.isAbsolute(relative);
}
async function nearestExistingRealPath(candidate) {
  let current = candidate;
  for (; ; ) {
    try {
      return await realpath(current);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      const parent = path.dirname(current);
      if (parent === current) throw error;
      current = parent;
    }
  }
}
function serializePage(page) {
  const metadata = {
    id: page.id,
    revision: page.revision,
    slug: page.slug,
    title: page.title,
    summary: page.summary,
    tags: page.tags,
    sources: page.sources,
    staleSources: page.staleSources,
    status: page.status,
    createdAt: page.createdAt,
    updatedAt: page.updatedAt,
    createdBy: page.createdBy,
    updatedBy: page.updatedBy
  };
  return `---
${stringify(metadata, { lineWidth: 0, aliasDuplicateObjects: false }).trimEnd()}
---

${page.body.trim()}
`;
}
function parsePage(source, filename) {
  const match = FRONTMATTER.exec(source);
  if (match === null) throw new Error(`Wiki page ${filename} has invalid frontmatter`);
  const raw = asRecord(parse(match[1] ?? ""), `${filename} frontmatter`);
  const status = requiredString(raw.status, `${filename}.status`);
  if (status !== "current" && status !== "stale") throw new Error(`${filename}.status must be current or stale`);
  const revision = Number(raw.revision);
  if (!Number.isSafeInteger(revision) || revision < 1) throw new Error(`${filename}.revision must be a positive integer`);
  const body = (match[2] ?? "").trim();
  return {
    id: requiredString(raw.id, `${filename}.id`),
    revision,
    slug: requiredString(raw.slug, `${filename}.slug`),
    title: requiredString(raw.title, `${filename}.title`),
    summary: typeof raw.summary === "string" ? raw.summary : "",
    tags: stringArray(raw.tags ?? [], `${filename}.tags`),
    body,
    links: extractLinks(body),
    sources: sources(raw.sources ?? []),
    staleSources: stringArray(raw.staleSources ?? [], `${filename}.staleSources`),
    status,
    createdAt: requiredString(raw.createdAt, `${filename}.createdAt`),
    updatedAt: requiredString(raw.updatedAt, `${filename}.updatedAt`),
    createdBy: actor(raw.createdBy, `${filename}.createdBy`),
    updatedBy: actor(raw.updatedBy, `${filename}.updatedBy`)
  };
}
function proposalFromJson(value, filename) {
  const raw = asRecord(value, filename);
  return {
    id: requiredString(raw.id, `${filename}.id`),
    title: requiredString(raw.title, `${filename}.title`),
    summary: typeof raw.summary === "string" ? raw.summary : "",
    tags: stringArray(raw.tags ?? [], `${filename}.tags`),
    body: requiredString(raw.body, `${filename}.body`),
    sourcePaths: stringArray(raw.sourcePaths ?? [], `${filename}.sourcePaths`),
    createdAt: requiredString(raw.createdAt, `${filename}.createdAt`),
    createdBy: actor(raw.createdBy, `${filename}.createdBy`)
  };
}
function ftsQuery(query) {
  return query.normalize("NFKC").match(/[\p{Letter}\p{Number}_-]+/gu)?.map((token) => `"${token.replaceAll('"', '""')}"`).join(" AND ") ?? "";
}
function lexicalHits(pages, query, limit) {
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
  return pages.map((page) => {
    const haystack = `${page.title} ${page.summary} ${page.tags.join(" ")} ${page.body}`.toLowerCase();
    const score = terms.reduce((total, term) => total + (haystack.includes(term) ? 1 : 0), 0);
    return { page, score };
  }).filter((item) => terms.length === 0 || item.score > 0).sort((left, right) => right.score - left.score || right.page.updatedAt.localeCompare(left.page.updatedAt)).slice(0, limit).map(({ page }) => ({
    id: page.id,
    slug: page.slug,
    title: page.title,
    summary: page.summary,
    tags: page.tags,
    status: page.status,
    updatedAt: page.updatedAt,
    snippet: page.summary || deriveSummary(page.body)
  }));
}
var WikiStore = class {
  workspacePath;
  root;
  pagesDirectory;
  proposalsDirectory;
  indexPath;
  maxPages;
  constructor(workspacePath, options = {}) {
    this.workspacePath = path.resolve(workspacePath);
    const directory = options.directory ?? ".dsh/wiki";
    if (path.isAbsolute(directory)) throw new Error("Wiki directory must be relative to the workspace");
    this.root = path.resolve(this.workspacePath, directory);
    if (!isInside(this.workspacePath, this.root)) throw new Error("Wiki directory must stay inside the workspace");
    this.pagesDirectory = path.join(this.root, "pages");
    this.proposalsDirectory = path.join(this.root, "proposals");
    this.indexPath = path.join(this.root, ".index.sqlite");
    this.maxPages = Math.max(1, Math.min(options.maxPages ?? 1e3, 1e4));
  }
  async ensureLayout() {
    const workspaceRealPath = await realpath(this.workspacePath);
    const ancestorRealPath = await nearestExistingRealPath(this.root);
    if (!isInside(workspaceRealPath, ancestorRealPath)) {
      throw new Error("Wiki directory leaves the workspace through a symbolic link");
    }
    await mkdir(this.root, { recursive: true });
    const wikiRealPath = await realpath(this.root);
    if (!isInside(workspaceRealPath, wikiRealPath)) {
      throw new Error("Wiki directory leaves the workspace through a symbolic link");
    }
    await Promise.all([
      mkdir(this.pagesDirectory, { recursive: true }),
      mkdir(this.proposalsDirectory, { recursive: true })
    ]);
  }
  async listPages() {
    await this.ensureLayout();
    const names = (await readdir(this.pagesDirectory)).filter((name2) => name2.endsWith(".md")).sort();
    const pages = await Promise.all(names.map(async (name2) => parsePage(
      await readFile(path.join(this.pagesDirectory, name2), "utf8"),
      name2
    )));
    return pages.sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
  }
  async readPage(idOrSlug) {
    const page = (await this.listPages()).find((item) => item.id === idOrSlug || item.slug === idOrSlug);
    if (page === void 0) throw new Error(`Unknown wiki page '${idOrSlug}'`);
    return page;
  }
  async savePage(input, actorValue) {
    const title = input.title.trim().slice(0, 160);
    const body = input.body.trim();
    if (title === "") throw new Error("title must be a non-empty string");
    if (body === "") throw new Error("body must be a non-empty string");
    const pages = await this.listPages();
    const existing = input.id === void 0 ? void 0 : pages.find((page2) => page2.id === input.id);
    if (input.id !== void 0 && existing === void 0) throw new Error(`Unknown wiki page '${input.id}'`);
    if (existing === void 0 && pages.length >= this.maxPages) throw new Error(`Wiki page limit (${this.maxPages}) reached`);
    const requestedSlug = existing?.slug ?? slugify(title);
    let slug = requestedSlug;
    for (let suffix = 2; pages.some((page2) => page2.slug === slug && page2.id !== existing?.id); suffix += 1) {
      slug = `${requestedSlug.slice(0, 72)}-${suffix}`;
    }
    const sourcePaths = input.sourcePaths === void 0 ? existing?.sources.map((source) => source.path) ?? [] : input.sourcePaths;
    const pageSources = await this.fingerprintSources(sourcePaths);
    const now = (/* @__PURE__ */ new Date()).toISOString();
    const page = {
      id: existing?.id ?? `wiki_${randomUUID()}`,
      revision: (existing?.revision ?? 0) + 1,
      slug,
      title,
      summary: (input.summary?.trim() || deriveSummary(body)).slice(0, 300),
      tags: normalizeTags(input.tags),
      body,
      links: extractLinks(body),
      sources: pageSources,
      staleSources: [],
      status: "current",
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
      createdBy: existing?.createdBy ?? actorValue,
      updatedBy: actorValue
    };
    const nextPath = path.join(this.pagesDirectory, `${page.slug}.md`);
    await this.atomicWrite(nextPath, serializePage(page));
    if (existing !== void 0 && existing.slug !== page.slug) {
      await rm(path.join(this.pagesDirectory, `${existing.slug}.md`), { force: true });
    }
    await this.rebuildIndex(await this.listPages());
    return page;
  }
  async deletePage(id) {
    const page = await this.readPage(id);
    await rm(path.join(this.pagesDirectory, `${page.slug}.md`));
    await this.rebuildIndex(await this.listPages());
  }
  async search(query, limit = 20) {
    const pages = await this.listPages();
    const boundedLimit = Math.max(1, Math.min(limit, 100));
    if (query.trim() === "") return lexicalHits(pages, "", boundedLimit);
    const match = ftsQuery(query);
    if (match === "") return [];
    try {
      await this.rebuildIndex(pages);
      const db = new DatabaseSync(this.indexPath);
      try {
        const rows = db.prepare(`
          SELECT id, snippet(wiki_fts, 5, '', '', ' ... ', 22) AS snippet
          FROM wiki_fts
          WHERE wiki_fts MATCH ?
          ORDER BY bm25(wiki_fts, 0, 0, 10, 6, 3, 1)
          LIMIT ?
        `).all(match, boundedLimit);
        const byId = new Map(pages.map((page) => [page.id, page]));
        return rows.flatMap((row) => {
          const page = byId.get(row.id);
          return page === void 0 ? [] : [{
            id: page.id,
            slug: page.slug,
            title: page.title,
            summary: page.summary,
            tags: page.tags,
            status: page.status,
            updatedAt: page.updatedAt,
            snippet: row.snippet || page.summary
          }];
        });
      } finally {
        db.close();
      }
    } catch {
      return lexicalHits(pages, query, boundedLimit);
    }
  }
  async listProposals() {
    await this.ensureLayout();
    const names = (await readdir(this.proposalsDirectory)).filter((name2) => name2.endsWith(".json")).sort();
    const proposals = await Promise.all(names.map(async (name2) => proposalFromJson(
      JSON.parse(await readFile(path.join(this.proposalsDirectory, name2), "utf8")),
      name2
    )));
    return proposals.sort((left, right) => right.createdAt.localeCompare(left.createdAt));
  }
  async createProposal(input, actorValue) {
    const title = input.title.trim().slice(0, 160);
    const body = input.body.trim();
    if (title === "") throw new Error("title must be a non-empty string");
    if (body === "") throw new Error("body must be a non-empty string");
    const sourcePaths = await this.validateSourcePaths(input.sourcePaths ?? []);
    const proposal = {
      id: `proposal_${randomUUID()}`,
      title,
      summary: (input.summary?.trim() || deriveSummary(body)).slice(0, 300),
      tags: normalizeTags(input.tags),
      body,
      sourcePaths,
      createdAt: (/* @__PURE__ */ new Date()).toISOString(),
      createdBy: actorValue
    };
    await this.ensureLayout();
    await this.atomicWrite(
      path.join(this.proposalsDirectory, `${proposal.id}.json`),
      `${JSON.stringify(proposal, null, 2)}
`
    );
    return proposal;
  }
  async applyProposal(id, actorValue) {
    const proposal = (await this.listProposals()).find((item) => item.id === id);
    if (proposal === void 0) throw new Error(`Unknown wiki proposal '${id}'`);
    const page = await this.savePage({
      title: proposal.title,
      summary: proposal.summary,
      tags: proposal.tags,
      body: proposal.body,
      sourcePaths: proposal.sourcePaths
    }, actorValue);
    await this.rejectProposal(id);
    return page;
  }
  async rejectProposal(id) {
    const proposal = (await this.listProposals()).find((item) => item.id === id);
    if (proposal === void 0) throw new Error(`Unknown wiki proposal '${id}'`);
    await rm(path.join(this.proposalsDirectory, `${proposal.id}.json`));
  }
  async backlinks(idOrSlug) {
    const target = await this.readPage(idOrSlug);
    const aliases = /* @__PURE__ */ new Set([target.slug.toLowerCase(), target.title.toLowerCase()]);
    return (await this.listPages()).filter((page) => page.id !== target.id && page.links.some((link) => aliases.has(link)));
  }
  async scanStale(persist = false) {
    const pages = await this.listPages();
    const results = [];
    for (const page of pages) {
      const staleSources = [];
      for (const source of page.sources) {
        try {
          const [validated] = await this.validateSourcePaths([source.path]);
          if (validated === void 0) throw new Error("Source path is empty");
          const current = await this.hashFile(path.join(this.workspacePath, validated));
          if (current !== source.sha256) staleSources.push(source.path);
        } catch {
          staleSources.push(source.path);
        }
      }
      const status = staleSources.length === 0 ? "current" : "stale";
      results.push({ pageId: page.id, title: page.title, status, staleSources });
      if (persist && (status !== page.status || staleSources.join("\0") !== page.staleSources.join("\0"))) {
        const updated = { ...page, status, staleSources };
        await this.atomicWrite(path.join(this.pagesDirectory, `${page.slug}.md`), serializePage(updated));
      }
    }
    if (persist) await this.rebuildIndex(await this.listPages());
    return results;
  }
  async validateSourcePaths(paths) {
    await this.ensureLayout();
    const [workspaceRealPath, wikiRealPath] = await Promise.all([
      realpath(this.workspacePath),
      realpath(this.root)
    ]);
    const normalized = [];
    for (const sourcePath of paths) {
      const value = sourcePath.trim();
      if (value === "") continue;
      if (path.isAbsolute(value)) throw new Error(`Source path '${value}' must be workspace-relative`);
      const absolute = path.resolve(this.workspacePath, value);
      if (!isInside(this.workspacePath, absolute)) throw new Error(`Source path '${value}' leaves the workspace`);
      if (isInside(this.root, absolute)) throw new Error(`Source path '${value}' cannot point into the wiki directory`);
      const targetRealPath = await realpath(absolute);
      if (!isInside(workspaceRealPath, targetRealPath)) {
        throw new Error(`Source path '${value}' leaves the workspace through a symbolic link`);
      }
      if (isInside(wikiRealPath, targetRealPath)) {
        throw new Error(`Source path '${value}' cannot point into the wiki directory`);
      }
      const metadata = await stat(absolute);
      if (!metadata.isFile()) throw new Error(`Source path '${value}' must point to a file`);
      if (metadata.size > MAX_SOURCE_BYTES) throw new Error(`Source path '${value}' exceeds 20 MiB`);
      normalized.push(path.relative(this.workspacePath, absolute).split(path.sep).join("/"));
    }
    return [...new Set(normalized)].slice(0, 40);
  }
  async fingerprintSources(paths) {
    const normalized = await this.validateSourcePaths(paths);
    return Promise.all(normalized.map(async (sourcePath) => ({
      path: sourcePath,
      sha256: await this.hashFile(path.join(this.workspacePath, sourcePath))
    })));
  }
  async hashFile(filename) {
    return createHash("sha256").update(await readFile(filename)).digest("hex");
  }
  async atomicWrite(filename, contents) {
    await mkdir(path.dirname(filename), { recursive: true });
    const temporary = `${filename}.${process.pid}.${randomUUID()}.tmp`;
    await writeFile(temporary, contents, { encoding: "utf8", mode: 384 });
    await rename(temporary, filename);
  }
  async rebuildIndex(pages) {
    await this.ensureLayout();
    const db = new DatabaseSync(this.indexPath);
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
      `);
      const insert = db.prepare("INSERT INTO wiki_fts (id, slug, title, summary, tags, body) VALUES (?, ?, ?, ?, ?, ?)");
      for (const page of pages) {
        insert.run(page.id, page.slug, page.title, page.summary, page.tags.join(" "), page.body);
      }
    } finally {
      db.close();
    }
  }
};

// src/service.ts
function throwIfCancelled(signal) {
  if (signal?.aborted === true) throw new Error("The wiki request was cancelled.");
}
function actorOf(scope2) {
  return { kind: scope2.actorKind, sessionId: scope2.sessionId };
}
function summaryOf(page) {
  return {
    id: page.id,
    revision: page.revision,
    slug: page.slug,
    title: page.title,
    summary: page.summary,
    tags: page.tags,
    links: page.links,
    sourceCount: page.sources.length,
    staleSources: page.staleSources,
    status: page.status,
    updatedAt: page.updatedAt,
    updatedBy: page.updatedBy
  };
}
var WikiService = class {
  constructor(ctx, options) {
    this.ctx = ctx;
    this.options = options;
  }
  stores = /* @__PURE__ */ new Map();
  async snapshot(scope2, signal) {
    const resolved = await this.resolve(scope2, signal);
    const [pages, proposals, stale] = await Promise.all([
      resolved.store.listPages(),
      resolved.store.listProposals(),
      resolved.store.scanStale(false)
    ]);
    throwIfCancelled(signal);
    const staleById = new Map(stale.map((item) => [item.pageId, item]));
    return {
      scope: {
        workspaceId: resolved.scope.workspaceId,
        workspaceName: resolved.scope.workspaceName,
        cwd: resolved.scope.workspacePath,
        wikiDirectory: resolved.store.root
      },
      pages: pages.map((page) => {
        const state = staleById.get(page.id);
        return summaryOf(state === void 0 ? page : {
          ...page,
          status: state.status,
          staleSources: state.staleSources
        });
      }),
      proposals,
      generatedAt: (/* @__PURE__ */ new Date()).toISOString()
    };
  }
  async read(scope2, id, signal) {
    const resolved = await this.resolve(scope2, signal);
    const [page, stale] = await Promise.all([
      resolved.store.readPage(id),
      resolved.store.scanStale(false)
    ]);
    throwIfCancelled(signal);
    const state = stale.find((item) => item.pageId === page.id);
    return state === void 0 ? page : { ...page, status: state.status, staleSources: state.staleSources };
  }
  async search(scope2, query, limit, signal) {
    const resolved = await this.resolve(scope2, signal);
    const hits = await resolved.store.search(query, limit);
    throwIfCancelled(signal);
    return hits;
  }
  async save(scope2, input, signal) {
    const resolved = await this.resolve(scope2, signal);
    const page = await resolved.store.savePage(input, actorOf(scope2));
    throwIfCancelled(signal);
    return page;
  }
  async delete(scope2, id, signal) {
    const resolved = await this.resolve(scope2, signal);
    await resolved.store.deletePage(id);
    throwIfCancelled(signal);
  }
  async propose(scope2, input, signal) {
    const resolved = await this.resolve(scope2, signal);
    const proposal = await resolved.store.createProposal(input, actorOf(scope2));
    throwIfCancelled(signal);
    return proposal;
  }
  async applyProposal(scope2, id, signal) {
    const resolved = await this.resolve(scope2, signal);
    const page = await resolved.store.applyProposal(id, actorOf(scope2));
    throwIfCancelled(signal);
    return page;
  }
  async rejectProposal(scope2, id, signal) {
    const resolved = await this.resolve(scope2, signal);
    await resolved.store.rejectProposal(id);
    throwIfCancelled(signal);
  }
  async backlinks(scope2, id, signal) {
    const resolved = await this.resolve(scope2, signal);
    const pages = await resolved.store.backlinks(id);
    throwIfCancelled(signal);
    return pages.map(summaryOf);
  }
  async scanStale(scope2, persist, signal) {
    const resolved = await this.resolve(scope2, signal);
    const result = await resolved.store.scanStale(persist);
    throwIfCancelled(signal);
    return result;
  }
  async resolve(scope2, signal) {
    throwIfCancelled(signal);
    const agent = this.ctx.agents.get(SessionId(scope2.sessionId));
    if (agent === void 0) throw new Error("The wiki UI/tool requires a live source session.");
    const cwd = agent.session.header.cwd;
    if (cwd === void 0) throw new Error("The source session has no workspace directory.");
    const workspace = await this.ctx.workspaceRegistry.resolveByPath(cwd);
    if (workspace === void 0) throw new Error("The source session directory is not registered as a DSH workspace.");
    if (this.ctx.agents.get(SessionId(scope2.sessionId)) !== agent) {
      throw new Error("The wiki UI/tool requires a live source session.");
    }
    const workspacePath = workspace.path;
    let store = this.stores.get(workspacePath);
    if (store === void 0) {
      store = new WikiStore(workspacePath, this.options);
      this.stores.set(workspacePath, store);
    }
    return {
      scope: {
        sessionId: scope2.sessionId,
        workspaceId: String(workspace.id),
        workspaceName: workspace.title,
        workspacePath,
        actorKind: scope2.actorKind
      },
      store
    };
  }
};

// src/tools.ts
import { defineTool } from "@deepseek-ai/dsh-tools";
function json(value) {
  return JSON.parse(JSON.stringify(value));
}
function render(_args, value) {
  return [{ type: "text", text: JSON.stringify(value) }];
}
var JSON_OUTPUT = { schema: { type: "json" }, render };
function present(title, kind, rawInput) {
  return { card: "generic", title, kind, ...rawInput === void 0 ? {} : { rawInput } };
}
function failure(error, signal) {
  return json({
    ok: false,
    code: signal.aborted ? "cancelled" : "wiki_error",
    message: error instanceof Error ? error.message : String(error)
  });
}
function registerWikiTools(service, agent) {
  const scope2 = { sessionId: agent.id, actorKind: "agent" };
  const disposers = [];
  const register = (definition) => {
    disposers.push(agent.ctx.tools.register(definition));
  };
  try {
    register(defineTool({
      name: "wiki_search",
      description: "Search the auditable project Wiki for this exact workspace. Results are backed by Markdown pages and a rebuildable local FTS index.",
      parameters: {
        query: { type: "string", required: true },
        limit: { type: "integer", description: "Maximum results, clamped to 1-50." }
      },
      output: JSON_OUTPUT,
      async execute(args, exec) {
        if (exec.agent !== agent || exec.signal.aborted) return json({ ok: false, code: "cancelled" });
        try {
          const limit = Math.max(1, Math.min(args.limit ?? 12, 50));
          return json({ ok: true, hits: await service.search(scope2, args.query, limit, exec.signal) });
        } catch (error) {
          return failure(error, exec.signal);
        }
      },
      presentCall: (args) => present("Search project Wiki", "read", args.query)
    }));
    register(defineTool({
      name: "wiki_read",
      description: "Read one project Wiki page by id or slug, including source fingerprints, links, revision, and staleness.",
      parameters: { id: { type: "string", required: true } },
      output: JSON_OUTPUT,
      async execute(args, exec) {
        if (exec.agent !== agent || exec.signal.aborted) return json({ ok: false, code: "cancelled" });
        try {
          return json({ ok: true, page: await service.read(scope2, args.id, exec.signal) });
        } catch (error) {
          return failure(error, exec.signal);
        }
      },
      presentCall: (args) => present("Read Wiki page", "read", args.id)
    }));
    register(defineTool({
      name: "wiki_backlinks",
      description: "List Wiki pages that link to the selected page with [[page-slug]] or [[Page title]].",
      parameters: { id: { type: "string", required: true } },
      output: JSON_OUTPUT,
      async execute(args, exec) {
        if (exec.agent !== agent || exec.signal.aborted) return json({ ok: false, code: "cancelled" });
        try {
          return json({ ok: true, pages: await service.backlinks(scope2, args.id, exec.signal) });
        } catch (error) {
          return failure(error, exec.signal);
        }
      },
      presentCall: (args) => present("Read Wiki backlinks", "read", args.id)
    }));
    register(defineTool({
      name: "wiki_check_stale",
      description: "Compare Wiki source fingerprints with current workspace files without modifying the Wiki.",
      parameters: {},
      output: JSON_OUTPUT,
      async execute(_args, exec) {
        if (exec.agent !== agent || exec.signal.aborted) return json({ ok: false, code: "cancelled" });
        try {
          return json({ ok: true, pages: await service.scanStale(scope2, false, exec.signal) });
        } catch (error) {
          return failure(error, exec.signal);
        }
      },
      presentCall: () => present("Check Wiki sources", "read")
    }));
    register(defineTool({
      name: "wiki_propose",
      description: "Create a reviewable project Wiki proposal. This does not change an accepted page; a human can approve it in the Wiki tab or with wiki_apply_proposal.",
      parameters: {
        title: { type: "string", required: true },
        summary: { type: "string" },
        tags: { type: "array", items: { type: "string" } },
        body: { type: "string", required: true, description: "Markdown body. Link accepted pages as [[page-slug]]." },
        source_paths: { type: "array", items: { type: "string" }, description: "Workspace-relative files supporting the claim." }
      },
      output: JSON_OUTPUT,
      async execute(args, exec) {
        if (exec.agent !== agent || exec.signal.aborted) return json({ ok: false, code: "cancelled" });
        try {
          const proposal = await service.propose(scope2, {
            title: args.title,
            ...args.summary === void 0 ? {} : { summary: args.summary },
            ...args.tags === void 0 ? {} : { tags: args.tags },
            body: args.body,
            ...args.source_paths === void 0 ? {} : { sourcePaths: args.source_paths }
          }, exec.signal);
          return json({ ok: true, proposal });
        } catch (error) {
          return failure(error, exec.signal);
        }
      },
      presentCall: (args) => present("Propose Wiki memory", "other", args.title)
    }));
    register(defineTool({
      name: "wiki_apply_proposal",
      description: "Approve one existing Wiki proposal and persist it as an auditable Markdown page with fresh source fingerprints.",
      parameters: { id: { type: "string", required: true } },
      output: JSON_OUTPUT,
      async execute(args, exec) {
        if (exec.agent !== agent || exec.signal.aborted) return json({ ok: false, code: "cancelled" });
        try {
          return json({ ok: true, page: await service.applyProposal(scope2, args.id, exec.signal) });
        } catch (error) {
          return failure(error, exec.signal);
        }
      },
      presentCall: (args) => present("Approve Wiki proposal", "other", args.id)
    }));
  } catch (error) {
    for (const dispose of disposers.reverse()) dispose();
    throw error;
  }
  return () => {
    for (const dispose of disposers.reverse()) dispose();
  };
}

// src/index.ts
var name = "dsh-project-wiki";
var inject = ["agents", "workspaceRegistry", "tools", "connection"];
var Config = z.object({
  directory: z.string().default(".dsh/wiki"),
  maxPages: z.number().step(1).min(1).max(1e4).default(1e3)
});
var MUTATING_TOOLS = /* @__PURE__ */ new Set(["wiki_propose", "wiki_apply_proposal"]);
function needsHumanApproval(exec, mounted) {
  return mounted && !exec.signal.aborted && MUTATING_TOOLS.has(exec.name);
}
function humanApprovalReason(toolName) {
  return toolName === "wiki_apply_proposal" ? "This accepts a proposal into the durable project Wiki. Review its claims and cited source files first." : "This writes a durable Wiki proposal into the project workspace. Review the proposed claim and source files.";
}
function apply(ctx, rawConfig) {
  const config = rawConfig;
  ctx.effect(() => {
    const service = new WikiService(ctx, config);
    const mounted = /* @__PURE__ */ new Map();
    let alive = true;
    const mount = (agent) => {
      if (!alive || mounted.has(agent) || !ctx.agents.roots().includes(agent)) return;
      const dispose = agent.ctx.effect(
        () => registerWikiTools(service, agent),
        "dsh-project-wiki: agent tools"
      );
      mounted.set(agent, dispose);
    };
    for (const agent of ctx.agents.roots()) mount(agent);
    const stopCreated = ctx.on("agent/created", ({ agent }) => {
      mount(agent);
    });
    const stopDisposed = ctx.on("agent/disposed", ({ agent }) => {
      mounted.delete(agent);
    });
    const stopApproval = ctx.on("tools/pre-execute", async (exec, next) => {
      const downstream = await next();
      if (downstream.kind !== "allow" || !needsHumanApproval(exec, mounted.has(exec.agent))) return downstream;
      return { kind: "ask", reason: humanApprovalReason(exec.name) };
    });
    const removeRpc = registerWikiRpc(ctx, service);
    return async () => {
      alive = false;
      for (const stop of [stopCreated, stopDisposed, stopApproval]) {
        try {
          stop();
        } catch (error) {
          ctx.logger.warn(`dsh-project-wiki: lifecycle cleanup failed: ${String(error)}`);
        }
      }
      const results = await Promise.allSettled([
        removeRpc(),
        ...[...mounted.values()].reverse().map((dispose) => Promise.resolve().then(dispose))
      ]);
      for (const result of results) {
        if (result.status === "rejected") {
          ctx.logger.warn(`dsh-project-wiki: contribution cleanup failed: ${String(result.reason)}`);
        }
      }
      mounted.clear();
    };
  }, "dsh-project-wiki: host service");
}
export {
  Config,
  apply,
  humanApprovalReason,
  inject,
  name,
  needsHumanApproval
};
