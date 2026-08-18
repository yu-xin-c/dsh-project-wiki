// src/index.ts
import z from "@deepseek-ai/schemastery";

// src/secrets.ts
var PATTERNS = [
  // sk-/pk-/rk-/ak- prefixed API keys (OpenAI, Anthropic, Stripe, Mistral, ...)
  { category: "api-key", regex: /\b(?:sk|pk|rk|ak)-[A-Za-z0-9_-]{16,}\b/g },
  // AWS access key id
  { category: "aws-access-key", regex: /\bAKIA[0-9A-Z]{16}\b/g },
  // GitHub personal / fine-grained / app tokens
  { category: "github-token", regex: /\b(?:ghp|gho|ghu|ghs|ghr|github_pat)_[A-Za-z0-9_]{20,}\b/g },
  // Private keys, any PEM flavor
  { category: "private-key", regex: /-----BEGIN (?:RSA |EC |OPENSSH |DSA |PGP )?PRIVATE KEY(?: BLOCK)?-----/g },
  // Explicit key=value assignments with a long opaque value
  { category: "key-assignment", regex: /\b(?:api[_-]?key|secret|passwd|password)\s*=\s*["']?[A-Za-z0-9+/_\-]{16,}/gi }
];
function scanSecrets(text) {
  const matches = [];
  for (const { category, regex } of PATTERNS) {
    regex.lastIndex = 0;
    for (const match of text.matchAll(regex)) {
      matches.push({ category, index: match.index ?? 0 });
    }
  }
  return matches.sort((left, right) => left.index - right.index);
}
function secretCategories(text) {
  const seen = /* @__PURE__ */ new Set();
  for (const match of scanSecrets(text)) seen.add(match.category);
  return [...seen];
}
function assertNoSecrets(text, label) {
  const categories = secretCategories(text);
  if (categories.length > 0) {
    throw new Error(
      `${label} contains what looks like a secret (${categories.join(", ")}); remove it before persisting knowledge to the Wiki`
    );
  }
}
function redactSecrets(text) {
  let result = text;
  for (const { category, regex } of PATTERNS) {
    regex.lastIndex = 0;
    result = result.replace(regex, `[redacted:${category}]`);
  }
  return result;
}

// src/drafts.ts
var MAX_MESSAGE_CHARS = 4e3;
var MAX_TURN_CHARS = 12e3;
function messageText(data) {
  if (typeof data !== "object" || data === null) return "";
  const content = data.content;
  if (!Array.isArray(content)) return "";
  return content.map((block) => {
    if (typeof block !== "object" || block === null) return "";
    const record2 = block;
    return record2.type === "text" && typeof record2.text === "string" ? record2.text : "";
  }).join("");
}
function collectTurnMessages(events, sinceSeq) {
  const out = [];
  for (const raw of events) {
    if (typeof raw !== "object" || raw === null) continue;
    const event = raw;
    if (typeof event.seq !== "number" || event.seq <= sinceSeq) continue;
    if (event.type !== "user/message" && event.type !== "assistant/message") continue;
    if (typeof event.data !== "object" || event.data === null) continue;
    const message = event.type === "assistant/message" ? event.data.message : event.data;
    if (typeof message !== "object" || message === null) continue;
    const source = message.source;
    const sourceKind = typeof source === "object" && source !== null ? source.kind : void 0;
    if (event.type === "user/message" && sourceKind !== "user") continue;
    if (event.type === "assistant/message" && sourceKind !== "model") continue;
    const text = messageText(message).trim();
    if (text === "") continue;
    out.push({ role: event.type === "user/message" ? "user" : "assistant", text });
  }
  return out;
}
function installTurnWatcher(ctx, onTurn) {
  const rootSessions = /* @__PURE__ */ new WeakSet();
  const sessionIds = /* @__PURE__ */ new WeakMap();
  const consumed = /* @__PURE__ */ new WeakMap();
  const stopMapping = ctx.on("agent/pre-step", async (payload, next) => {
    const agent = payload?.agent;
    if (agent !== void 0 && ctx.agents.roots().includes(agent)) {
      const session = agent.session;
      if (session !== void 0) {
        rootSessions.add(session);
        sessionIds.set(session, agent.id);
      }
    }
    return next();
  });
  const stopEvents = ctx.on("session/event", (session, event) => {
    if (event?.type !== "turn/end" || !rootSessions.has(session)) return;
    void (async () => {
      const sessionLike = session;
      const sessionId = sessionIds.get(session);
      const cwd = sessionLike.header?.cwd;
      if (sessionId === void 0 || typeof cwd !== "string" || cwd === "") return;
      const seq = event.seq ?? 0;
      const sinceSeq = consumed.get(session) ?? 0;
      try {
        await onTurn({
          session,
          sessionId,
          cwd,
          seq,
          time: event.time ?? Date.now(),
          sinceSeq,
          markConsumed: () => consumed.set(session, seq)
        });
      } catch (error) {
        ctx.logger.warn(`dsh-project-wiki: turn handler failed: ${String(error)}`);
      }
    })();
  });
  return () => {
    stopMapping();
    stopEvents();
  };
}
function installDraftCollector(ctx, service) {
  return installTurnWatcher(ctx, async (turn) => {
    const session = turn.session;
    const messages = collectTurnMessages(session.events ?? [], turn.sinceSeq);
    if (messages.length === 0) {
      turn.markConsumed();
      return;
    }
    const blocks = [];
    let total = 0;
    for (const message of messages) {
      const text = redactSecrets(message.text.slice(0, MAX_MESSAGE_CHARS));
      if (text === "") continue;
      total += text.length + 8;
      if (total > MAX_TURN_CHARS) break;
      blocks.push(`${message.role}: ${text}`);
    }
    if (blocks.length === 0) {
      turn.markConsumed();
      return;
    }
    const entry = {
      sessionId: turn.sessionId,
      seq: turn.seq,
      time: new Date(turn.time).toISOString(),
      text: blocks.join("\n\n")
    };
    await service.appendNote(turn.cwd, entry);
    turn.markConsumed();
  });
}

// src/auto-draft.ts
function shouldConsolidate(params) {
  if (params.now - params.lastActivityAt < params.idleMs) return false;
  if (params.now - params.lastRunAt < params.minIntervalMs) return false;
  return true;
}
function nextBackoffMs(attempt, baseMs, capMs) {
  return Math.min(baseMs * 2 ** Math.max(0, attempt - 1), capMs);
}
function isBackoffError(error) {
  const code = error.code;
  return code === "QUOTA" || code === "RATE_LIMIT";
}
var AUTO_DRAFT_PURPOSE = "wiki-auto-draft";
var EXTRACTION_RULES = [
  "You consolidate raw coding-session notes into durable project knowledge for a workspace Wiki.",
  "Rules:",
  "- Keep only stable, reusable conclusions: architecture decisions, module boundaries, implicit constraints, failed approaches, and maintenance conventions.",
  "- Ignore noise: greetings, chit-chat, transient debugging without a conclusion, one-off file edits.",
  "- Never invent facts that are not in the notes.",
  "- Output STRICT JSON only, with no markdown fences and no commentary:",
  '  {"proposals":[{"title":"...","summary":"...","tags":["..."],"kind":"knowledge|conventions","page_id":"optional existing page slug","body":"markdown body"}]}',
  "- title is a short noun phrase (<= 80 chars), summary <= 300 chars, tags <= 12 short tags.",
  '- Stable project rules (commit style, test conventions, naming) use kind "conventions"; everything else "knowledge".'
];
function extractionSystem(existingRefs = []) {
  const lines = [...EXTRACTION_RULES];
  if (existingRefs.length > 0) {
    lines.push("", "Existing accepted pages (do not propose duplicates of these):");
    for (const ref of existingRefs.slice(0, 200)) lines.push(`- ${ref.slug} \u2014 ${ref.title}`);
    lines.push("", "If a conclusion updates one of these pages, set proposals[].page_id to its slug instead of creating a duplicate. If it does not match any existing page, omit page_id.");
  }
  return lines.join("\n");
}
function asRecord(value, label) {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`${label} must be an object`);
  }
  return value;
}
function truncateUtf8(text, maxBytes) {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  let bytes = 0;
  let result = "";
  for (const character of text) {
    const next = Buffer.byteLength(character, "utf8");
    if (bytes + next > maxBytes) break;
    bytes += next;
    result += character;
  }
  return result;
}
function truncateNotePart(text, maxBytes) {
  const marker = "\n[truncated to auto-draft input budget]";
  const markerBytes = Buffer.byteLength(marker, "utf8");
  if (maxBytes <= markerBytes) return truncateUtf8(text, maxBytes);
  return `${truncateUtf8(text, maxBytes - markerBytes).trimEnd()}${marker}`;
}
function frameNoteBatch(entries, maxBytes = 32e3) {
  const parts = entries.map((entry) => `--- ${entry.time} \xB7 session ${entry.sessionId} ---
${entry.text}`);
  const prefix = "Raw session notes:\n";
  if (maxBytes <= Buffer.byteLength(prefix, "utf8")) {
    throw new RangeError("auto-draft input budget is too small for the notes envelope");
  }
  let total = Buffer.byteLength(prefix, "utf8");
  const kept = [];
  const selected = [];
  for (let index = 0; index < parts.length; index += 1) {
    const bytes = Buffer.byteLength(parts[index], "utf8");
    const separatorBytes = kept.length === 0 ? 0 : 2;
    if (total + separatorBytes + bytes > maxBytes) {
      if (kept.length > 0) break;
      kept.push(truncateNotePart(parts[index], maxBytes - total));
      selected.push(entries[index]);
      break;
    }
    total += separatorBytes + bytes;
    kept.push(parts[index]);
    selected.push(entries[index]);
  }
  return { text: `${prefix}${kept.join("\n\n")}`, entries: selected };
}
function extractProposalJson(text, maxProposals) {
  const cleaned = text.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
  let parsed;
  try {
    parsed = JSON.parse(cleaned);
  } catch {
    return void 0;
  }
  const record2 = asRecord(parsed, "auto-draft output");
  const proposals = record2.proposals;
  if (!Array.isArray(proposals)) return void 0;
  const out = [];
  for (const raw of proposals.slice(0, maxProposals)) {
    const item = asRecord(raw, "auto-draft proposal");
    const title = typeof item.title === "string" ? item.title.trim() : "";
    const body = typeof item.body === "string" ? item.body.trim() : "";
    if (title === "" || body === "") continue;
    out.push({
      title: title.slice(0, 160),
      ...typeof item.summary === "string" && item.summary.trim() !== "" ? { summary: item.summary.trim().slice(0, 300) } : {},
      ...Array.isArray(item.tags) && item.tags.every((tag) => typeof tag === "string") ? { tags: item.tags.slice(0, 12) } : {},
      ...item.kind === "conventions" ? { kind: "conventions" } : {},
      ...typeof item.page_id === "string" && item.page_id.trim() !== "" ? { pageId: item.page_id.trim().slice(0, 160) } : {},
      body: body.slice(0, 4e3)
    });
  }
  return out.length === 0 ? void 0 : out;
}
function routeFor(turn, options) {
  if (options.provider !== void 0 && options.model !== void 0) {
    return { provider: options.provider, model: options.model };
  }
  const requestContext = turn.session.requestContext?.();
  if (typeof requestContext === "object" && requestContext !== null) {
    const record2 = requestContext;
    if (typeof record2.provider === "string" && typeof record2.model === "string") {
      return { provider: record2.provider, model: record2.model };
    }
  }
  return void 0;
}
async function callLlm(llm, createAssembler, options, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const onExternalAbort = () => {
    controller.abort();
  };
  options.signal?.addEventListener("abort", onExternalAbort, { once: true });
  try {
    const assembler = createAssembler();
    for await (const chunk of llm.stream({
      ...options.provider === void 0 ? {} : { provider: options.provider },
      ...options.model === void 0 ? {} : { model: options.model },
      messages: options.messages,
      ...options.system === void 0 ? {} : { system: options.system },
      ...options.maxTokens === void 0 ? {} : { maxTokens: options.maxTokens },
      ...options.sessionId === void 0 ? {} : { sessionId: options.sessionId },
      purpose: options.purpose,
      signal: controller.signal
    })) {
      assembler.push(chunk);
    }
    const finish = assembler.finish;
    if (finish !== void 0 && finish.kind !== "stop") {
      const failure2 = finish.failure;
      const error = new Error(`wiki auto-draft llm finish ${finish.kind}${failure2?.message ? `: ${failure2.message}` : ""}`);
      if (failure2?.code !== void 0) error.code = failure2.code;
      throw error;
    }
    const text = assembler.blocks().filter((block) => block.type === "text").map((block) => block.text ?? "").join("");
    if (text.trim() === "") throw new Error("wiki auto-draft llm produced no text");
    return text;
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", onExternalAbort);
  }
}
async function runConsolidation(deps, entries, cursor, options, turn, existingRefs = []) {
  const unconsumed = entries.filter((entry) => (cursor[entry.sessionId] ?? 0) < entry.seq);
  if (unconsumed.length === 0) return { created: 0, remaining: 0 };
  const route = routeFor(turn, options);
  if (route === void 0) return { created: 0, remaining: unconsumed.length };
  const batch = frameNoteBatch(unconsumed, options.maxInputBytes);
  const output = await callLlm(deps.llm, deps.createAssembler, {
    ...route.provider === void 0 ? {} : { provider: route.provider },
    ...route.model === void 0 ? {} : { model: route.model },
    messages: [{ role: "user", content: [{ type: "text", text: batch.text }] }],
    system: extractionSystem(existingRefs),
    maxTokens: options.maxOutputTokens,
    sessionId: options.sessionId,
    purpose: AUTO_DRAFT_PURPOSE,
    ...options.signal === void 0 ? {} : { signal: options.signal }
  }, options.timeoutMs);
  const proposals = (extractProposalJson(output, options.maxProposals) ?? []).filter((proposal) => proposal.pageId === void 0 || existingRefs.some((ref) => ref.id === proposal.pageId || ref.slug === proposal.pageId));
  for (const input of proposals) {
    await deps.createProposal(input);
  }
  const next = { ...cursor };
  for (const entry of batch.entries) {
    next[entry.sessionId] = Math.max(next[entry.sessionId] ?? 0, entry.seq);
  }
  await deps.writeCursor(next);
  return { created: proposals.length, remaining: unconsumed.length - batch.entries.length };
}
function installAutoDraft(ctx, service, options, createAssembler) {
  const BACKOFF_BASE_MS = 5 * 60 * 1e3;
  const BACKOFF_CAP_MS = 6 * 60 * 60 * 1e3;
  const lastRunAt = /* @__PURE__ */ new Map();
  const lastActivityAt = /* @__PURE__ */ new Map();
  const backoff = /* @__PURE__ */ new Map();
  const latestTurns = /* @__PURE__ */ new Map();
  const timers = /* @__PURE__ */ new Map();
  const running = /* @__PURE__ */ new Set();
  let stopped = false;
  const schedule = (cwd) => {
    const previous = timers.get(cwd);
    if (previous !== void 0) clearTimeout(previous);
    if (stopped || !options.enabled || !latestTurns.has(cwd)) return;
    const retryAt = backoff.get(cwd)?.until ?? 0;
    const readyAt = Math.max(
      (lastActivityAt.get(cwd) ?? Date.now()) + options.idleMs,
      (lastRunAt.get(cwd) ?? 0) + options.minIntervalMs,
      retryAt
    );
    const timer = setTimeout(() => {
      timers.delete(cwd);
      void consolidate(cwd);
    }, Math.max(0, readyAt - Date.now()));
    timer.unref?.();
    timers.set(cwd, timer);
  };
  const consolidate = async (cwd) => {
    const turn = latestTurns.get(cwd);
    if (stopped || turn === void 0) return;
    const now = Date.now();
    if (!shouldConsolidate({
      now,
      lastActivityAt: lastActivityAt.get(cwd) ?? 0,
      lastRunAt: lastRunAt.get(cwd) ?? 0,
      idleMs: options.idleMs,
      minIntervalMs: options.minIntervalMs
    })) {
      schedule(cwd);
      return;
    }
    const activeBackoff = backoff.get(cwd);
    if (activeBackoff !== void 0 && now < activeBackoff.until) {
      schedule(cwd);
      return;
    }
    if (running.has(cwd)) {
      schedule(cwd);
      return;
    }
    running.add(cwd);
    lastRunAt.set(cwd, now);
    try {
      const [cursor, entries, pages] = await Promise.all([
        service.readDraftCursor(cwd),
        service.readNotes(cwd),
        service.listPageRefs(cwd)
      ]);
      const result = await runConsolidation({
        llm: ctx.llm,
        createAssembler,
        createProposal: async (input) => {
          await service.draftProposals(cwd, { kind: "agent", sessionId: turn.sessionId }, [input]);
        },
        writeCursor: (cursorValue) => service.writeDraftCursor(cwd, cursorValue)
      }, entries, cursor, { ...options, sessionId: turn.sessionId }, turn, pages);
      backoff.delete(cwd);
      if (result.created > 0) {
        ctx.logger.warn(`dsh-project-wiki: auto-drafted ${result.created} knowledge proposal(s) for review`);
      }
      if (result.remaining > 0) schedule(cwd);
    } catch (error) {
      if (isBackoffError(error)) {
        const current = backoff.get(cwd);
        const attempt = (current?.attempt ?? 0) + 1;
        const delay = nextBackoffMs(attempt, BACKOFF_BASE_MS, BACKOFF_CAP_MS);
        backoff.set(cwd, { until: Date.now() + delay, attempt });
        ctx.logger.warn(`dsh-project-wiki: auto-draft backed off for ${delay}ms (${String(error)})`);
      } else {
        ctx.logger.warn(`dsh-project-wiki: auto-draft consolidation failed (will retry): ${String(error)}`);
      }
      schedule(cwd);
    } finally {
      running.delete(cwd);
    }
  };
  const stopWatcher = installTurnWatcher(ctx, async (turn) => {
    latestTurns.set(turn.cwd, turn);
    lastActivityAt.set(turn.cwd, Date.now());
    if (options.enabled) schedule(turn.cwd);
  });
  return () => {
    stopped = true;
    stopWatcher();
    for (const timer of timers.values()) clearTimeout(timer);
    timers.clear();
  };
}

// src/llm-assembler.ts
import { BlockAssembler } from "@deepseek-ai/dsh-llm";
function createBlockAssembler() {
  return new BlockAssembler();
}

// src/memory-summary.ts
import { randomUUID } from "node:crypto";
var WIKI_MEMORY_PLUGIN = "dsh-project-wiki";
var SUMMARY_BUDGET_BYTES = 2e3;
var TOP_PAGES = 12;
var WIKI_SUMMARY_SOURCE = { kind: "plugin", plugin: WIKI_MEMORY_PLUGIN };
function norm(value) {
  return value.normalize("NFKC").trim().toLowerCase();
}
function utf8Bytes(text) {
  return new TextEncoder().encode(text).length;
}
function truncateUtf82(text, maxBytes) {
  if (utf8Bytes(text) <= maxBytes) return text;
  let bytes = 0;
  let result = "";
  for (const character of text) {
    const next = utf8Bytes(character);
    if (bytes + next > maxBytes) break;
    bytes += next;
    result += character;
  }
  return result;
}
function enforceReminderBudget(text, budget) {
  if (utf8Bytes(text) <= budget) return text;
  const opening = "<system-reminder>\n";
  const closing = "\n</system-reminder>";
  const marker = "\n\u2026";
  const available = budget - utf8Bytes(opening) - utf8Bytes(marker) - utf8Bytes(closing);
  if (available <= 0) return truncateUtf82(text, budget);
  const body = text.startsWith(opening) && text.endsWith(closing) ? text.slice(opening.length, -closing.length) : text;
  return `${opening}${truncateUtf82(body, available).trimEnd()}${marker}${closing}`;
}
function titleList(titles, limit = 5) {
  const visible = titles.slice(0, limit).join(", ");
  const remaining = titles.length - Math.min(titles.length, limit);
  return remaining === 0 ? visible : `${visible} (+${remaining} more)`;
}
function isWikiSummarySource(source) {
  if (typeof source !== "object" || source === null) return false;
  const record2 = source;
  return record2.kind === WIKI_SUMMARY_SOURCE.kind && record2.plugin === WIKI_SUMMARY_SOURCE.plugin;
}
function hasWikiSummary(messages) {
  return messages.some((message) => {
    if (typeof message !== "object" || message === null) return false;
    return isWikiSummarySource(message.source);
  });
}
function composeWikiSummary(snapshot, budget = SUMMARY_BUDGET_BYTES) {
  const pages = snapshot.pages;
  if (pages.length === 0) return void 0;
  const proposals = snapshot.proposals;
  const stale = pages.filter((page) => page.status === "stale");
  const aliases = /* @__PURE__ */ new Map();
  for (const page of pages) {
    aliases.set(norm(page.slug), page.id);
    aliases.set(norm(page.title), page.id);
  }
  const inDegree = /* @__PURE__ */ new Map();
  const unresolved = /* @__PURE__ */ new Set();
  for (const page of pages) {
    const seen = /* @__PURE__ */ new Set();
    for (const link of page.links ?? []) {
      const target = aliases.get(norm(link));
      if (target === void 0) {
        unresolved.add(link);
        continue;
      }
      if (seen.has(target)) continue;
      seen.add(target);
      inDegree.set(target, (inDegree.get(target) ?? 0) + 1);
    }
  }
  const ranked = [...pages].sort((left, right) => (right.kind === "conventions" ? 1 : 0) - (left.kind === "conventions" ? 1 : 0) || (inDegree.get(right.id) ?? 0) - (inDegree.get(left.id) ?? 0) || right.updatedAt.localeCompare(left.updatedAt));
  const build = (topCount2) => {
    const parts = [
      `Project Wiki memory for "${snapshot.scope.workspaceName}": ${pages.length} page${pages.length === 1 ? "" : "s"} \xB7 ${proposals.length} proposal${proposals.length === 1 ? "" : "s"} awaiting approval \xB7 ${stale.length} stale \xB7 ${unresolved.size} unresolved [[link]]${unresolved.size === 1 ? "" : "s"}.`,
      "",
      "Top knowledge (most linked, then recent; conventions first):",
      ...ranked.slice(0, topCount2).map((page) => `\u2022 ${page.slug} \u2014 ${page.title} \xB7 ${page.status === "stale" ? "STALE" : "current"}${page.kind === "conventions" ? " \xB7 conventions" : ""}`)
    ];
    if (stale.length > 0) {
      parts.push("", `Stale pages (source files changed, re-check before trusting): ${titleList(stale.map((page) => page.title))}`);
    }
    if (proposals.length > 0) {
      parts.push("", `Proposals awaiting human approval: ${titleList(proposals.map((proposal) => `"${proposal.title}"`))}`);
    }
    parts.push("", "Read pages with wiki_read <id|slug>; search with wiki_search. Record new knowledge with wiki_propose \u2014 it stays a proposal until approved in the Wiki tab.");
    return `<system-reminder>
${parts.join("\n")}
</system-reminder>`;
  };
  let topCount = TOP_PAGES;
  let text = build(topCount);
  while (utf8Bytes(text) > budget && topCount > 0) {
    topCount = Math.floor(topCount / 2);
    text = build(topCount);
  }
  return enforceReminderBudget(text, budget);
}
function installWikiMemorySummary(ctx, service) {
  const lastPayload = /* @__PURE__ */ new WeakMap();
  const lastComposedAt = /* @__PURE__ */ new WeakMap();
  const RECOMPOSE_COOLDOWN_MS = 5e3;
  return ctx.on("agent/pre-step", async (payload, next) => {
    const decision = await next();
    const agent = payload.agent;
    if (!ctx.agents.roots().includes(agent)) return decision;
    if (decision.kind !== "enter" || hasWikiSummary(decision.messages)) return decision;
    if (payload.step !== 1) {
      if (lastPayload.get(agent) === void 0) return decision;
      const last = lastComposedAt.get(agent) ?? 0;
      if (Date.now() - last < RECOMPOSE_COOLDOWN_MS) return decision;
    }
    let desired;
    try {
      const snapshot = await service.snapshot({ sessionId: agent.id, actorKind: "agent" }, payload.signal);
      desired = composeWikiSummary(snapshot);
    } catch (error) {
      if (!payload.signal.aborted) ctx.logger.warn(`dsh-project-wiki: memory summary skipped: ${String(error)}`);
      desired = void 0;
    }
    lastPayload.set(agent, desired);
    lastComposedAt.set(agent, Date.now());
    if (payload.signal.aborted || desired === void 0) return decision;
    const message = {
      id: randomUUID(),
      role: "user",
      content: [{ type: "text", text: desired }],
      source: WIKI_SUMMARY_SOURCE
    };
    const lastClaimedIndex = decision.messages.findLastIndex((candidate) => payload.messages.includes(candidate));
    return {
      ...decision,
      messages: decision.messages.toSpliced(lastClaimedIndex + 1, 0, message)
    };
  });
}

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
import { createHash, randomUUID as randomUUID2 } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { mkdir, readFile, readdir, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { parse, stringify } from "yaml";
var FRONTMATTER = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n)?([\s\S]*)$/;
var MAX_SOURCE_BYTES = 20 * 1024 * 1024;
function asRecord2(value, label) {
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
  const record2 = asRecord2(value, label);
  const kind = requiredString(record2.kind, `${label}.kind`);
  if (kind !== "agent" && kind !== "web") throw new Error(`${label}.kind must be agent or web`);
  return { kind, sessionId: requiredString(record2.sessionId, `${label}.sessionId`) };
}
function sources(value) {
  if (!Array.isArray(value)) throw new Error("sources must be an array");
  return value.map((item, index) => {
    const record2 = asRecord2(item, `sources[${index}]`);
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
  return slug || `page-${randomUUID2().slice(0, 8)}`;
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
    kind: page.kind,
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
function pageKind(value) {
  return value === "conventions" ? "conventions" : "knowledge";
}
function parsePage(source, filename) {
  const match = FRONTMATTER.exec(source);
  if (match === null) throw new Error(`Wiki page ${filename} has invalid frontmatter`);
  const raw = asRecord2(parse(match[1] ?? ""), `${filename} frontmatter`);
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
    kind: pageKind(raw.kind),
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
  const raw = asRecord2(value, filename);
  return {
    id: requiredString(raw.id, `${filename}.id`),
    title: requiredString(raw.title, `${filename}.title`),
    summary: typeof raw.summary === "string" ? raw.summary : "",
    tags: stringArray(raw.tags ?? [], `${filename}.tags`),
    kind: pageKind(raw.kind),
    ...raw.pageId === void 0 ? {} : { pageId: requiredString(raw.pageId, `${filename}.pageId`) },
    body: requiredString(raw.body, `${filename}.body`),
    sourcePaths: stringArray(raw.sourcePaths ?? [], `${filename}.sourcePaths`),
    createdAt: requiredString(raw.createdAt, `${filename}.createdAt`),
    createdBy: actor(raw.createdBy, `${filename}.createdBy`)
  };
}
function historyEntryOf(page) {
  return {
    id: page.id,
    revision: page.revision,
    slug: page.slug,
    title: page.title,
    kind: page.kind,
    body: page.body,
    sources: page.sources,
    updatedAt: page.updatedAt,
    updatedBy: page.updatedBy
  };
}
function demoteStale(hits) {
  const fresh = [];
  const stale = [];
  for (const hit of hits) (hit.status === "stale" ? stale : fresh).push(hit);
  return [...fresh, ...stale];
}
function staleRank(status) {
  return status === "stale" ? 1 : 0;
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
  }).filter((item) => terms.length === 0 || item.score > 0).sort((left, right) => staleRank(left.page.status) - staleRank(right.page.status) || right.score - left.score || right.page.updatedAt.localeCompare(left.page.updatedAt)).slice(0, limit).map(({ page }) => ({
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
var WikiStore = class _WikiStore {
  workspacePath;
  root;
  pagesDirectory;
  proposalsDirectory;
  historyDirectory;
  indexPath;
  notesPath;
  draftCursorPath;
  maxPages;
  static HASH_CACHE_LIMIT = 8192;
  static ORPHAN_AGE_MS = 30 * 24 * 60 * 60 * 1e3;
  static PROPOSAL_AGE_MS = 14 * 24 * 60 * 60 * 1e3;
  pagesCache;
  hashCache = /* @__PURE__ */ new Map();
  indexFingerprint;
  writeChain = Promise.resolve();
  constructor(workspacePath, options = {}) {
    this.workspacePath = path.resolve(workspacePath);
    const directory = options.directory ?? ".dsh/wiki";
    if (path.isAbsolute(directory)) throw new Error("Wiki directory must be relative to the workspace");
    this.root = path.resolve(this.workspacePath, directory);
    if (!isInside(this.workspacePath, this.root)) throw new Error("Wiki directory must stay inside the workspace");
    this.pagesDirectory = path.join(this.root, "pages");
    this.proposalsDirectory = path.join(this.root, "proposals");
    this.historyDirectory = path.join(this.root, "history");
    this.indexPath = path.join(this.root, ".index.sqlite");
    this.notesPath = path.join(this.root, "notes.md");
    this.draftCursorPath = path.join(this.root, ".auto-draft.json");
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
      mkdir(this.proposalsDirectory, { recursive: true }),
      mkdir(this.historyDirectory, { recursive: true })
    ]);
  }
  /** Read and parse every page file, cached until a page file's size or nanosecond mtime changes. */
  async loadPages() {
    await this.ensureLayout();
    const names = (await readdir(this.pagesDirectory)).filter((name2) => name2.endsWith(".md")).sort();
    const entries = await Promise.all(names.map(async (name2) => {
      const full = path.join(this.pagesDirectory, name2);
      const meta = await stat(full, { bigint: true });
      return { name: name2, full, statKey: `${name2}:${meta.size}:${meta.mtimeNs}` };
    }));
    const fingerprint = entries.map((entry) => entry.statKey).join("|");
    if (this.pagesCache !== void 0 && this.pagesCache.fingerprint === fingerprint) {
      return this.pagesCache;
    }
    const pages = await Promise.all(entries.map(async ({ name: name2, full }) => parsePage(
      await readFile(full, "utf8"),
      name2
    )));
    pages.sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
    this.pagesCache = { fingerprint, pages };
    return this.pagesCache;
  }
  async listPages() {
    return [...(await this.loadPages()).pages];
  }
  async readPage(idOrSlug) {
    const page = (await this.listPages()).find((item) => item.id === idOrSlug || item.slug === idOrSlug);
    if (page === void 0) throw new Error(`Unknown wiki page '${idOrSlug}'`);
    return page;
  }
  async savePage(input, actorValue) {
    return this.withWriteLock(async () => {
      const title = input.title.trim().slice(0, 160);
      const body = input.body.trim();
      if (title === "") throw new Error("title must be a non-empty string");
      if (body === "") throw new Error("body must be a non-empty string");
      const kind = input.kind === "conventions" ? "conventions" : "knowledge";
      const summary = (input.summary?.trim() || deriveSummary(body)).slice(0, 300);
      const tags = normalizeTags(input.tags);
      assertNoSecrets(title, "title");
      assertNoSecrets(summary, "summary");
      assertNoSecrets(body, "body");
      assertNoSecrets(tags.join(" "), "tags");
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
        id: existing?.id ?? `wiki_${randomUUID2()}`,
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
        status: "current",
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
        createdBy: existing?.createdBy ?? actorValue,
        updatedBy: actorValue
      };
      if (existing !== void 0) {
        await this.archiveVersion(existing);
      }
      const nextPath = path.join(this.pagesDirectory, `${page.slug}.md`);
      await this.atomicWrite(nextPath, serializePage(page));
      if (existing !== void 0 && existing.slug !== page.slug) {
        await rm(path.join(this.pagesDirectory, `${existing.slug}.md`), { force: true });
      }
      await this.rebuildIndex(await this.loadPages(), true);
      return page;
    });
  }
  async deletePage(id) {
    await this.withWriteLock(async () => {
      const page = await this.readPage(id);
      await this.archiveVersion(page);
      await rm(path.join(this.pagesDirectory, `${page.slug}.md`));
      await this.rebuildIndex(await this.loadPages(), true);
    });
  }
  async search(query, limit = 20) {
    const loaded = await this.loadPages();
    const pages = loaded.pages;
    const boundedLimit = Math.max(1, Math.min(limit, 100));
    if (query.trim() === "") return lexicalHits(pages, "", boundedLimit);
    const match = ftsQuery(query);
    if (match === "") return [];
    try {
      await this.ensureIndexFresh(loaded);
      const db = new DatabaseSync(this.indexPath);
      try {
        const rows = db.prepare(`
          SELECT id, snippet(wiki_fts, 5, '', '', ' ... ', 22) AS snippet
          FROM wiki_fts
          WHERE wiki_fts MATCH ?
          ORDER BY bm25(wiki_fts, 0, 0, 10, 6, 3, 1)
        `).all(match);
        const byId = new Map(pages.map((page) => [page.id, page]));
        const hits = rows.flatMap((row) => {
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
        return demoteStale(hits).slice(0, boundedLimit);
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
    return this.withWriteLock(async () => {
      const title = input.title.trim().slice(0, 160);
      const body = input.body.trim();
      if (title === "") throw new Error("title must be a non-empty string");
      if (body === "") throw new Error("body must be a non-empty string");
      const kind = input.kind === "conventions" ? "conventions" : "knowledge";
      const summary = (input.summary?.trim() || deriveSummary(body)).slice(0, 300);
      const tags = normalizeTags(input.tags);
      assertNoSecrets(title, "title");
      assertNoSecrets(summary, "summary");
      assertNoSecrets(body, "body");
      assertNoSecrets(tags.join(" "), "tags");
      const sourcePaths = await this.validateSourcePaths(input.sourcePaths ?? []);
      let pageId;
      if (input.pageId !== void 0) {
        const target = (await this.listPages()).find((page) => page.id === input.pageId || page.slug === input.pageId);
        if (target === void 0) throw new Error(`Unknown wiki page '${input.pageId}'`);
        pageId = target.id;
      }
      const proposal = {
        id: `proposal_${randomUUID2()}`,
        title,
        summary,
        tags,
        kind,
        ...pageId === void 0 ? {} : { pageId },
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
    });
  }
  /**
   * Apply then reject the proposal. This deliberately does not take the write
   * lock itself: savePage and rejectProposal already serialize individually,
   * and nesting the lock here would deadlock against the inner acquisitions.
   */
  async applyProposal(id, actorValue) {
    const proposal = (await this.listProposals()).find((item) => item.id === id);
    if (proposal === void 0) throw new Error(`Unknown wiki proposal '${id}'`);
    const page = await this.savePage({
      ...proposal.pageId === void 0 ? {} : { id: proposal.pageId },
      title: proposal.title,
      summary: proposal.summary,
      tags: proposal.tags,
      kind: proposal.kind,
      body: proposal.body,
      sourcePaths: proposal.sourcePaths
    }, actorValue);
    await this.rejectProposal(id);
    return page;
  }
  async rejectProposal(id) {
    await this.withWriteLock(async () => {
      const proposal = (await this.listProposals()).find((item) => item.id === id);
      if (proposal === void 0) throw new Error(`Unknown wiki proposal '${id}'`);
      await rm(path.join(this.proposalsDirectory, `${proposal.id}.json`));
    });
  }
  async backlinks(idOrSlug) {
    const target = await this.readPage(idOrSlug);
    const aliases = /* @__PURE__ */ new Set([target.slug.toLowerCase(), target.title.toLowerCase()]);
    return (await this.listPages()).filter((page) => page.id !== target.id && page.links.some((link) => aliases.has(link)));
  }
  /** Persist one page version into the archive before it is overwritten or deleted. */
  async archiveVersion(page) {
    await this.ensureLayout();
    await this.atomicWrite(
      path.join(this.historyDirectory, `${page.id}-r${page.revision}.md`),
      serializePage(page)
    );
  }
  /** List archived revisions for a page, newest first. Works for deleted pages via slug. */
  async listHistory(idOrSlug) {
    await this.ensureLayout();
    const key = idOrSlug.trim();
    const current = (await this.listPages()).find((page) => page.id === key || page.slug === key.toLowerCase());
    const targetId = current?.id ?? (key.startsWith("wiki_") ? key : void 0);
    const targetSlug = current === void 0 && targetId === void 0 ? key.toLowerCase() : void 0;
    const names = (await readdir(this.historyDirectory)).filter((name2) => name2.endsWith(".md"));
    const archived = await Promise.all(names.map(async (name2) => parsePage(
      await readFile(path.join(this.historyDirectory, name2), "utf8"),
      name2
    )));
    return archived.filter((page) => targetId === void 0 ? page.slug === targetSlug : page.id === targetId).map(historyEntryOf).sort((left, right) => right.revision - left.revision || right.updatedAt.localeCompare(left.updatedAt));
  }
  /** Read one archived revision of a page. */
  async readHistory(idOrSlug, revision) {
    const entry = (await this.listHistory(idOrSlug)).find((item) => item.revision === revision);
    if (entry === void 0) throw new Error(`Wiki page '${idOrSlug}' has no revision ${revision}`);
    return entry;
  }
  /** Memory-hygiene overview: orphans, aging proposals, unresolved links, staleness. */
  async health() {
    await this.ensureLayout();
    const pages = await this.listPages();
    const proposals = await this.listProposals();
    const stale = await this.scanStale(false);
    const staleCount = stale.filter((item) => item.status === "stale").length;
    const aliasToId = /* @__PURE__ */ new Map();
    for (const page of pages) {
      aliasToId.set(page.slug, page.id);
      aliasToId.set(page.title.toLowerCase(), page.id);
    }
    const inDegree = /* @__PURE__ */ new Map();
    const unresolved = /* @__PURE__ */ new Set();
    for (const page of pages) {
      const seen = /* @__PURE__ */ new Set();
      for (const link of page.links) {
        const target = aliasToId.get(link);
        if (target === void 0) {
          unresolved.add(link);
          continue;
        }
        if (seen.has(target)) continue;
        seen.add(target);
        inDegree.set(target, (inDegree.get(target) ?? 0) + 1);
      }
    }
    const now = Date.now();
    const orphanPages = pages.filter((page) => (inDegree.get(page.id) ?? 0) === 0 && now - Date.parse(page.updatedAt) > _WikiStore.ORPHAN_AGE_MS).map((page) => ({ id: page.id, slug: page.slug, title: page.title, status: page.status, updatedAt: page.updatedAt })).sort((left, right) => left.updatedAt.localeCompare(right.updatedAt));
    const agingProposals = proposals.filter((proposal) => now - Date.parse(proposal.createdAt) > _WikiStore.PROPOSAL_AGE_MS).map((proposal) => ({
      id: proposal.id,
      title: proposal.title,
      createdAt: proposal.createdAt,
      ageDays: Math.floor((now - Date.parse(proposal.createdAt)) / (24 * 60 * 60 * 1e3))
    })).sort((left, right) => right.ageDays - left.ageDays);
    return {
      pageCount: pages.length,
      proposalCount: proposals.length,
      staleCount,
      unresolvedLinkCount: unresolved.size,
      orphanPages,
      agingProposals
    };
  }
  /** Bundle every accepted page and pending proposal for sharing across machines or teammates. */
  async exportWiki() {
    await this.ensureLayout();
    const [pages, proposals] = await Promise.all([this.listPages(), this.listProposals()]);
    return {
      format: "dsh-project-wiki-export",
      version: 1,
      exportedAt: (/* @__PURE__ */ new Date()).toISOString(),
      pages,
      proposals
    };
  }
  /** Import accepted pages from an export bundle as review proposals (never as accepted pages). */
  async importWiki(input, actorValue) {
    if (!Array.isArray(input.pages)) throw new Error("import.pages must be an array");
    let created = 0;
    for (const record2 of input.pages) {
      const raw = asRecord2(record2, "import page");
      const title = typeof raw.title === "string" ? raw.title.trim().slice(0, 160) : "";
      const body = typeof raw.body === "string" ? raw.body.trim() : "";
      if (title === "" || body === "") continue;
      const kind = raw.kind === "conventions" ? "conventions" : "knowledge";
      const summary = typeof raw.summary === "string" ? raw.summary.slice(0, 300) : void 0;
      const tags = Array.isArray(raw.tags) && raw.tags.every((tag) => typeof tag === "string") ? raw.tags : void 0;
      const directSourcePaths = raw.sourcePaths ?? raw.source_paths;
      let sourcePaths;
      if (Array.isArray(directSourcePaths) && directSourcePaths.every((item) => typeof item === "string")) {
        sourcePaths = directSourcePaths;
      } else if (Array.isArray(raw.sources)) {
        const exportedPaths = raw.sources.map((source) => {
          if (typeof source !== "object" || source === null || Array.isArray(source)) return void 0;
          const sourcePath = source.path;
          return typeof sourcePath === "string" ? sourcePath : void 0;
        });
        if (exportedPaths.every((sourcePath) => sourcePath !== void 0)) {
          sourcePaths = exportedPaths;
        }
      }
      await this.createProposal({
        title,
        ...summary === void 0 ? {} : { summary },
        ...tags === void 0 ? {} : { tags },
        ...kind === "knowledge" ? {} : { kind },
        body,
        ...sourcePaths === void 0 ? {} : { sourcePaths }
      }, actorValue);
      created += 1;
    }
    return { created };
  }
  /** Append one raw session-memory block to the workspace notes file. */
  async appendNote(entry) {
    await this.withWriteLock(async () => {
      await this.ensureLayout();
      let existing = "";
      try {
        existing = await readFile(this.notesPath, "utf8");
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
      const block = `<!-- wiki-note: ${entry.sessionId} ${entry.seq} ${entry.time} -->
${entry.text.trim()}
`;
      await this.atomicWrite(this.notesPath, `${existing.trimEnd()}${existing === "" ? "" : "\n\n"}${block}`);
    });
  }
  /** Parse the workspace notes file into its ordered blocks. */
  async readNotes() {
    await this.ensureLayout();
    let content = "";
    try {
      content = await readFile(this.notesPath, "utf8");
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      return [];
    }
    const entries = [];
    for (const chunk of content.split(/(?=<!-- wiki-note: )/)) {
      const header = /^<!-- wiki-note: ([^\s]+) (\d+) ([^\s]+) -->\r?\n([\s\S]*)$/.exec(chunk);
      if (header === null) continue;
      const sessionId = header[1];
      const seq = Number(header[2]);
      if (!Number.isSafeInteger(seq)) continue;
      entries.push({ sessionId, seq, time: header[3], text: header[4].trim() });
    }
    return entries;
  }
  /** Durable per-session consumption cursor for auto-draft consolidation. */
  async readDraftCursor() {
    try {
      const raw = JSON.parse(await readFile(this.draftCursorPath, "utf8"));
      if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return {};
      const cursor = {};
      for (const [sessionId, value] of Object.entries(raw)) {
        if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) cursor[sessionId] = value;
      }
      return cursor;
    } catch {
      return {};
    }
  }
  async writeDraftCursor(cursor) {
    await this.withWriteLock(async () => {
      await this.ensureLayout();
      await this.atomicWrite(this.draftCursorPath, `${JSON.stringify(cursor, null, 2)}
`);
    });
  }
  async scanStale(persist = false) {
    const run = async () => {
      await this.ensureLayout();
      const [workspaceRealPath, wikiRealPath] = await Promise.all([
        realpath(this.workspacePath),
        realpath(this.root)
      ]);
      const pages = await this.listPages();
      const results = await Promise.all(pages.map(async (page) => {
        const outcomes = await Promise.all(page.sources.map(async (source) => {
          try {
            const validated = await this.validateSourcePath(source.path, workspaceRealPath, wikiRealPath);
            if (validated === null) throw new Error("Source path is empty");
            const current = await this.hashFile(path.join(this.workspacePath, validated));
            return { stale: current !== source.sha256, path: source.path };
          } catch {
            return { stale: true, path: source.path };
          }
        }));
        const staleSources = [];
        for (const outcome of outcomes) {
          if (outcome.stale) staleSources.push(outcome.path);
        }
        const status = staleSources.length === 0 ? "current" : "stale";
        if (persist && (status !== page.status || staleSources.join("\0") !== page.staleSources.join("\0"))) {
          const updated = { ...page, status, staleSources };
          await this.atomicWrite(path.join(this.pagesDirectory, `${page.slug}.md`), serializePage(updated));
        }
        return { pageId: page.id, title: page.title, status, staleSources };
      }));
      if (persist) await this.rebuildIndex(await this.loadPages(), true);
      return results;
    };
    return persist ? this.withWriteLock(run) : run();
  }
  async validateSourcePaths(paths) {
    await this.ensureLayout();
    const [workspaceRealPath, wikiRealPath] = await Promise.all([
      realpath(this.workspacePath),
      realpath(this.root)
    ]);
    const normalized = [];
    for (const sourcePath of paths) {
      const validated = await this.validateSourcePath(sourcePath, workspaceRealPath, wikiRealPath);
      if (validated !== null) normalized.push(validated);
    }
    return [...new Set(normalized)].slice(0, 40);
  }
  /** Validate one workspace-relative source path against pre-resolved layout realpaths. */
  async validateSourcePath(value, workspaceRealPath, wikiRealPath) {
    const trimmed = value.trim();
    if (trimmed === "") return null;
    if (path.isAbsolute(trimmed)) throw new Error(`Source path '${trimmed}' must be workspace-relative`);
    const absolute = path.resolve(this.workspacePath, trimmed);
    if (!isInside(this.workspacePath, absolute)) throw new Error(`Source path '${trimmed}' leaves the workspace`);
    if (isInside(this.root, absolute)) throw new Error(`Source path '${trimmed}' cannot point into the wiki directory`);
    const targetRealPath = await realpath(absolute);
    if (!isInside(workspaceRealPath, targetRealPath)) {
      throw new Error(`Source path '${trimmed}' leaves the workspace through a symbolic link`);
    }
    if (isInside(wikiRealPath, targetRealPath)) {
      throw new Error(`Source path '${trimmed}' cannot point into the wiki directory`);
    }
    const metadata = await stat(absolute);
    if (!metadata.isFile()) throw new Error(`Source path '${trimmed}' must point to a file`);
    if (metadata.size > MAX_SOURCE_BYTES) throw new Error(`Source path '${trimmed}' exceeds 20 MiB`);
    return path.relative(this.workspacePath, absolute).split(path.sep).join("/");
  }
  async fingerprintSources(paths) {
    const normalized = await this.validateSourcePaths(paths);
    return Promise.all(normalized.map(async (sourcePath) => ({
      path: sourcePath,
      sha256: await this.hashFile(path.join(this.workspacePath, sourcePath))
    })));
  }
  /** SHA-256 of a workspace source file, cached by size + nanosecond mtime. */
  async hashFile(filename) {
    const meta = await stat(filename, { bigint: true });
    const cached = this.hashCache.get(filename);
    if (cached !== void 0 && cached.size === meta.size && cached.mtimeNs === meta.mtimeNs) {
      return cached.sha256;
    }
    const sha256 = createHash("sha256").update(await readFile(filename)).digest("hex");
    this.hashCache.set(filename, { size: meta.size, mtimeNs: meta.mtimeNs, sha256 });
    this.trimHashCache();
    return sha256;
  }
  /** Bound the source hash cache; evict the oldest entries first when it overflows. */
  trimHashCache() {
    if (this.hashCache.size <= _WikiStore.HASH_CACHE_LIMIT) return;
    const excess = this.hashCache.size - _WikiStore.HASH_CACHE_LIMIT;
    let removed = 0;
    for (const key of this.hashCache.keys()) {
      if (removed >= excess) break;
      this.hashCache.delete(key);
      removed += 1;
    }
  }
  /** Serialize all write operations for this store so no read-modify-write races. */
  async withWriteLock(fn) {
    const previous = this.writeChain;
    let release;
    this.writeChain = new Promise((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      return await fn();
    } finally {
      release();
    }
  }
  async atomicWrite(filename, contents) {
    await mkdir(path.dirname(filename), { recursive: true });
    const temporary = `${filename}.${process.pid}.${randomUUID2()}.tmp`;
    await writeFile(temporary, contents, { encoding: "utf8", mode: 384 });
    await rename(temporary, filename);
  }
  /**
   * Rebuild the FTS index unless it already matches the given pages. Write
   * paths pass force=true because their pages just changed; read paths rely on
   * the fingerprint check plus an existence probe so a deleted index file is
   * recreated without re-reading the pages.
   */
  async rebuildIndex(loaded, force = false) {
    if (!force && this.indexFingerprint === loaded.fingerprint) {
      try {
        await stat(this.indexPath);
        return;
      } catch {
      }
    }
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
      for (const page of loaded.pages) {
        insert.run(page.id, page.slug, page.title, page.summary, page.tags.join(" "), page.body);
      }
    } finally {
      db.close();
    }
    this.indexFingerprint = loaded.fingerprint;
  }
  /**
   * Make sure the FTS index matches the current pages before a read. Re-reads
   * inside the write lock so a concurrent writer's fresher pages win.
   */
  async ensureIndexFresh(loaded) {
    if (this.indexFingerprint === loaded.fingerprint) {
      try {
        await stat(this.indexPath);
        return;
      } catch {
      }
    }
    await this.withWriteLock(async () => {
      const fresh = await this.loadPages();
      await this.rebuildIndex(fresh);
    });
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
    kind: page.kind,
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
  async history(scope2, idOrSlug, signal) {
    const resolved = await this.resolve(scope2, signal);
    const entries = await resolved.store.listHistory(idOrSlug);
    throwIfCancelled(signal);
    return entries;
  }
  async health(scope2, signal) {
    const resolved = await this.resolve(scope2, signal);
    const report = await resolved.store.health();
    throwIfCancelled(signal);
    return report;
  }
  async exportWiki(scope2, signal) {
    const resolved = await this.resolve(scope2, signal);
    const bundle = await resolved.store.exportWiki();
    throwIfCancelled(signal);
    return bundle;
  }
  async importWiki(scope2, input, signal) {
    const resolved = await this.resolve(scope2, signal);
    const result = await resolved.store.importWiki(input, actorOf(scope2));
    throwIfCancelled(signal);
    return result;
  }
  /** Host-internal: append a raw session-memory block to the workspace notes file. */
  async appendNote(cwd, entry) {
    const resolved = await this.resolveByCwd(cwd);
    await resolved.store.appendNote(entry);
  }
  async readNotes(cwd) {
    const resolved = await this.resolveByCwd(cwd);
    return resolved.store.readNotes();
  }
  /** Accepted-page id/slug/title refs, for auto-draft merge/dedupe guidance. */
  async listPageRefs(cwd) {
    const resolved = await this.resolveByCwd(cwd);
    const pages = await resolved.store.listPages();
    return pages.map((page) => ({ id: page.id, slug: page.slug, title: page.title }));
  }
  async readDraftCursor(cwd) {
    const resolved = await this.resolveByCwd(cwd);
    return resolved.store.readDraftCursor();
  }
  async writeDraftCursor(cwd, cursor) {
    const resolved = await this.resolveByCwd(cwd);
    await resolved.store.writeDraftCursor(cursor);
  }
  /** Host-internal: persist extracted knowledge as review proposals (human approval still applies). */
  async draftProposals(cwd, actor2, inputs) {
    const resolved = await this.resolveByCwd(cwd);
    let created = 0;
    for (const input of inputs) {
      await resolved.store.createProposal(input, actor2);
      created += 1;
    }
    return created;
  }
  async resolve(scope2, signal) {
    throwIfCancelled(signal);
    const agent = this.ctx.agents.get(SessionId(scope2.sessionId));
    if (agent === void 0) throw new Error("The wiki UI/tool requires a live source session.");
    const cwd = agent.session.header.cwd;
    if (cwd === void 0) throw new Error("The source session has no workspace directory.");
    const resolved = await this.resolveByCwd(cwd);
    if (this.ctx.agents.get(SessionId(scope2.sessionId)) !== agent) {
      throw new Error("The wiki UI/tool requires a live source session.");
    }
    return {
      scope: {
        sessionId: scope2.sessionId,
        workspaceId: resolved.workspaceId,
        workspaceName: resolved.workspaceName,
        workspacePath: resolved.workspacePath,
        actorKind: scope2.actorKind
      },
      store: resolved.store
    };
  }
  /** Resolve a registered workspace and its store directly from a working directory. */
  async resolveByCwd(cwd) {
    const workspace = await this.ctx.workspaceRegistry.resolveByPath(cwd);
    if (workspace === void 0) throw new Error("The source session directory is not registered as a DSH workspace.");
    const workspacePath = workspace.path;
    let store = this.stores.get(workspacePath);
    if (store === void 0) {
      store = new WikiStore(workspacePath, this.options);
      this.stores.set(workspacePath, store);
    }
    return {
      workspacePath,
      workspaceId: String(workspace.id),
      workspaceName: workspace.title,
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
function registerWikiTools(service, agent, options = {}) {
  const scope2 = { sessionId: agent.id, actorKind: "agent" };
  const disposers = [];
  const register = (definition) => {
    disposers.push(agent.ctx.tools.register(definition));
  };
  try {
    register(defineTool({
      name: "wiki_search",
      description: "Search the auditable project Wiki for this exact workspace. Results are backed by Markdown pages and a rebuildable local FTS index; stale pages rank below fresh ones.",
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
      description: "Read one project Wiki page by id or slug, including source fingerprints, links, revision, kind, and staleness.",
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
      name: "wiki_history",
      description: "List archived revisions of a page (works for deleted pages via slug) so past conclusions can be audited or restored.",
      parameters: { id: { type: "string", required: true } },
      output: JSON_OUTPUT,
      async execute(args, exec) {
        if (exec.agent !== agent || exec.signal.aborted) return json({ ok: false, code: "cancelled" });
        try {
          return json({ ok: true, history: await service.history(scope2, args.id, exec.signal) });
        } catch (error) {
          return failure(error, exec.signal);
        }
      },
      presentCall: (args) => present("Read Wiki history", "read", args.id)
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
      name: "wiki_health",
      description: "Wiki memory-hygiene overview: orphan pages (no backlinks, not updated in 30 days), proposals awaiting review for 14+ days, stale count, and unresolved [[links]].",
      parameters: {},
      output: JSON_OUTPUT,
      async execute(_args, exec) {
        if (exec.agent !== agent || exec.signal.aborted) return json({ ok: false, code: "cancelled" });
        try {
          return json({ ok: true, health: await service.health(scope2, exec.signal) });
        } catch (error) {
          return failure(error, exec.signal);
        }
      },
      presentCall: () => present("Check Wiki health", "read")
    }));
    register(defineTool({
      name: "wiki_export",
      description: "Export every accepted page and pending proposal of this workspace Wiki as one JSON bundle for sharing or backup.",
      parameters: {},
      output: JSON_OUTPUT,
      async execute(_args, exec) {
        if (exec.agent !== agent || exec.signal.aborted) return json({ ok: false, code: "cancelled" });
        try {
          return json({ ok: true, bundle: await service.exportWiki(scope2, exec.signal) });
        } catch (error) {
          return failure(error, exec.signal);
        }
      },
      presentCall: () => present("Export project Wiki", "read")
    }));
    if (options.readonly !== true) {
      register(defineTool({
        name: "wiki_propose",
        description: "Create a reviewable project Wiki proposal. This does not change an accepted page; a human can approve it in the Wiki tab or with wiki_apply_proposal. Pass page_id to propose an update to an existing accepted page (the stale\u2192update workflow).",
        parameters: {
          title: { type: "string", required: true },
          summary: { type: "string" },
          tags: { type: "array", items: { type: "string" } },
          kind: { type: "string", enum: ["knowledge", "conventions"], description: "conventions pages hold stable project rules and are prioritized in the session memory summary." },
          page_id: { type: "string", description: "id or slug of an existing accepted page this proposal updates." },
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
              ...args.kind === void 0 ? {} : { kind: args.kind },
              ...args.page_id === void 0 ? {} : { pageId: args.page_id },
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
        name: "wiki_import",
        description: "Import accepted pages from a wiki_export bundle as review proposals. Nothing is accepted automatically; every imported page becomes a proposal a human must approve.",
        parameters: {
          pages: { type: "array", items: { type: "object" }, description: "The pages array returned by wiki_export. Exported sources[].path values are validated and preserved as proposal source paths." }
        },
        output: JSON_OUTPUT,
        async execute(args, exec) {
          if (exec.agent !== agent || exec.signal.aborted) return json({ ok: false, code: "cancelled" });
          try {
            return json({ ok: true, result: await service.importWiki(scope2, { pages: args.pages ?? [] }, exec.signal) });
          } catch (error) {
            return failure(error, exec.signal);
          }
        },
        presentCall: () => present("Import Wiki proposals", "other")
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
    }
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
var inject = ["agents", "workspaceRegistry", "tools", "connection", "llm"];
var Config = z.object({
  directory: z.string().default(".dsh/wiki"),
  maxPages: z.number().step(1).min(1).max(1e4).default(1e3),
  readonly: z.boolean().default(false),
  captureDrafts: z.boolean().default(false),
  autoDraft: z.boolean().default(false),
  draftIdleMs: z.number().step(1).min(6e4).max(24 * 60 * 60 * 1e3).default(15 * 60 * 1e3),
  draftIntervalMs: z.number().step(1).min(6e4).max(24 * 60 * 60 * 1e3).default(10 * 60 * 1e3),
  draftTimeoutMs: z.number().step(1).min(5e3).max(10 * 60 * 1e3).default(6e4),
  draftMaxProposals: z.number().step(1).min(1).max(10).default(3),
  draftProvider: z.string(),
  draftModel: z.string()
});
var MUTATING_TOOLS = /* @__PURE__ */ new Set(["wiki_propose", "wiki_import", "wiki_apply_proposal"]);
function needsHumanApproval(exec, mounted) {
  return mounted && !exec.signal.aborted && MUTATING_TOOLS.has(exec.name);
}
function humanApprovalReason(toolName) {
  return toolName === "wiki_apply_proposal" ? "This accepts a proposal into the durable project Wiki. Review its claims and cited source files first." : "This writes a durable Wiki proposal into the project workspace. Review the proposed claim and source files.";
}
function apply(ctx, rawConfig) {
  const config = rawConfig;
  if (config.draftProvider === void 0 !== (config.draftModel === void 0)) {
    throw new Error("dsh-project-wiki: draftProvider and draftModel must be configured together");
  }
  ctx.effect(() => {
    const service = new WikiService(ctx, config);
    const mounted = /* @__PURE__ */ new Map();
    let alive = true;
    const mount = (agent) => {
      if (!alive || mounted.has(agent) || !ctx.agents.roots().includes(agent)) return;
      const dispose = agent.ctx.effect(
        () => registerWikiTools(service, agent, { readonly: config.readonly }),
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
    const stopMemorySummary = installWikiMemorySummary(ctx, service);
    const stopDraftCollector = config.captureDrafts || config.autoDraft ? installDraftCollector(ctx, service) : () => {
    };
    const autoDraftOptions = {
      enabled: config.autoDraft,
      idleMs: config.draftIdleMs,
      minIntervalMs: config.draftIntervalMs,
      timeoutMs: config.draftTimeoutMs,
      maxProposals: config.draftMaxProposals,
      maxOutputTokens: 1200,
      maxInputBytes: 32e3,
      ...config.draftProvider === void 0 ? {} : { provider: config.draftProvider },
      ...config.draftModel === void 0 ? {} : { model: config.draftModel }
    };
    const stopAutoDraft = installAutoDraft(ctx, service, autoDraftOptions, createBlockAssembler);
    return async () => {
      alive = false;
      for (const stop of [stopCreated, stopDisposed, stopApproval, stopMemorySummary, stopDraftCollector, stopAutoDraft]) {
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
