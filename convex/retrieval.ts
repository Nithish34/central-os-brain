import { v } from "convex/values";
import { action, internalAction, internalQuery, type ActionCtx } from "./_generated/server";
import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import type { LoadedChunk } from "./rag";
import { getDecryptedUserConnection } from "./integrations";
import { embedTextGemini, generateChatCompletionGemini } from "./lib/gemini";
import { requireIdentity } from "./lib/identity";

export interface DecisionSource {
  provider: "slack" | "github" | "document" | "conflict";
  title: string;
  url?: string;
  author?: string;
  timestamp?: string;
  snippet: string;
}

export interface DecisionItem {
  title: string;
  rationale: string;
  status: "open" | "approved" | "rejected" | "inferred";
  oldClaim?: string;
  newClaim?: string;
  sources: DecisionSource[];
}

export interface DecisionResult {
  topic: string;
  summary: string;
  confidence: number;
  decisions: DecisionItem[];
  connectedSources: { slack: boolean; github: boolean };
  warnings: string[];
  citations: LoadedChunk[];
  grounding: {
    connectedIntegrations: Array<{
      provider: string;
      status: string;
      accountName: string | null;
      eventsIngested: number;
      lastSyncAt: string | null;
    }>;
    summaryDocs: Array<{
      documentId: string;
      source: string;
      title: string;
      content: string;
    }>;
    totalDocuments: number;
    recentHistory: Array<{ role: string; content: string }>;
  };
}

export interface ExplainWhyResult {
  repo: string;
  file: string;
  line: number;
  accessible: boolean;
  why: string;
  lineSnippet?: string;
  commit?: {
    sha: string;
    message: string;
    author: string;
    date: string;
    url: string;
  };
  pullRequest?: {
    number: number;
    title: string;
    body: string;
    author: string;
    url: string;
    mergedAt?: string;
  };
  slackThreads: Array<{
    channel: string;
    author: string;
    text: string;
    timestamp: string;
    url?: string;
  }>;
  relatedDecisions: Array<{
    title: string;
    status: string;
    oldClaim: string;
    newClaim: string;
  }>;
  sources: DecisionSource[];
  warnings: string[];
}

interface UserRetrievalContext {
  resolvedOrganizationId: string;
  connectedIntegrations: Array<{
    provider: string;
    status: string;
    accountName: string | null;
    eventsIngested: number;
    lastSyncAt: string | null;
  }>;
  summaryDocs: Array<{
    documentId: string;
    source: string;
    title: string;
    content: string;
  }>;
  matchingConflicts: Array<{
    title: string;
    description: string;
    status: string;
    oldClaim: string;
    newClaim: string;
    recommendedUpdate: string;
    targetRepo: string | null;
    targetFilePath: string | null;
    updatedAt: string;
  }>;
  totalDocuments: number;
  recentHistory: Array<{ role: string; content: string }>;
}

const MIN_VECTOR_SCORE = 0.55;
const MAX_CHUNKS_PER_DOC = 2;

function isStoredSlackDoc(doc: { source: string; type?: string; externalId?: string }): boolean {
  return (
    doc.source.toLowerCase() === "slack" ||
    doc.type === "slack_channel" ||
    doc.type === "slack_file" ||
    Boolean(doc.externalId?.startsWith("slack:"))
  );
}

function extractLineIdentifier(line: string): string | null {
  const matches = line.match(/\b[a-zA-Z_][a-zA-Z0-9_]{5,}\b/g) ?? [];
  const skip = new Set(["import", "export", "return", "const", "function", "default", "interface", "string", "number", "boolean", "promise", "module", "require", "undefined", "null"]);
  for (const m of matches) {
    if (!skip.has(m.toLowerCase())) return m;
  }
  return null;
}

function tokenize(text: string): string[] {
  return Array.from(new Set(text.toLowerCase().match(/[a-z0-9_]{3,}/g) ?? []));
}

function overlapScore(queryTokens: string[], text: string): number {
  if (queryTokens.length === 0) return 0;
  const lower = text.toLowerCase();
  let matched = 0;
  for (const token of queryTokens) {
    if (lower.includes(token)) matched += 1;
  }
  return matched / queryTokens.length;
}

function decodeBase64Utf8(b64: string): string {
  try {
    const normalized = b64.replace(/\s+/g, "");
    const bin = atob(normalized);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) {
      bytes[i] = bin.charCodeAt(i);
    }
    return new TextDecoder("utf-8", { fatal: false }).decode(bytes);
  } catch {
    return "";
  }
}

export const getUserRetrievalContext = internalQuery({
  args: {
    userId: v.string(),
    organizationId: v.optional(v.string()),
    query: v.string(),
    sessionId: v.optional(v.id("chatSessions")),
  },
  handler: async (ctx, args): Promise<UserRetrievalContext> => {
    const userConnections = await ctx.db
      .query("userIntegrations")
      .withIndex("by_user_provider", (q) => q.eq("userId", args.userId))
      .take(10);

    const resolvedOrganizationId =
      args.organizationId?.trim() ||
      userConnections.find((c) => c.organizationId)?.organizationId ||
      "org-default";

    const [userDocs, conflicts, historyDesc] = await Promise.all([
      ctx.db
        .query("documents")
        .withIndex("by_owner", (q) => q.eq("ownerUserId", args.userId))
        .take(60),
      ctx.db
        .query("conflicts")
        .withIndex("by_org_status", (q) => q.eq("organizationId", resolvedOrganizationId))
        .take(50),
      args.sessionId
        ? ctx.db
            .query("chatMessages")
            .withIndex("by_session", (q) => q.eq("sessionId", args.sessionId!))
            .order("desc")
            .take(8)
        : Promise.resolve([]),
    ]);

    const connectedIntegrations = userConnections.map((i) => ({
      provider: i.provider,
      status: i.status,
      accountName: i.accountName ?? null,
      eventsIngested: i.eventsIngested ?? 0,
      lastSyncAt: i.lastSyncAt ? new Date(i.lastSyncAt).toISOString() : null,
    }));

    // Live-only Slack policy: exclude any legacy stored Slack documents from retrieval.
    const nonSlackUserDocs = userDocs.filter((d) => !isStoredSlackDoc(d));

    const summaryDocs = nonSlackUserDocs
      .filter((d) => d.type === "integration_summary")
      .slice(0, 12)
      .map((d) => ({
        documentId: d._id,
        source: d.source,
        title: d.title,
        content: d.content,
      }));

    const qTokens = tokenize(args.query);
    const matchingConflicts = conflicts
      .map((c) => {
        const hay = `${c.title} ${c.description} ${c.oldClaim} ${c.newClaim} ${c.recommendedUpdate} ${c.targetRepo ?? ""} ${c.targetFilePath ?? ""}`;
        return { conflict: c, score: qTokens.length > 0 ? overlapScore(qTokens, hay) : 0 };
      })
      .filter((item) => item.score > 0 || qTokens.length === 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, 5)
      .map(({ conflict: c }) => ({
        title: c.title,
        description: c.description,
        status: c.status,
        oldClaim: c.oldClaim,
        newClaim: c.newClaim,
        recommendedUpdate: c.recommendedUpdate,
        targetRepo: c.targetRepo ?? null,
        targetFilePath: c.targetFilePath ?? null,
        updatedAt: new Date(c.updatedAt).toISOString(),
      }));

    return {
      resolvedOrganizationId,
      connectedIntegrations,
      summaryDocs,
      matchingConflicts,
      totalDocuments: nonSlackUserDocs.length,
      recentHistory: historyDesc.reverse().map((m) => ({ role: m.role, content: m.content })),
    };
  },
});

async function verifyGitHubRepoAccess(token: string, repo: string): Promise<boolean> {
  try {
    const resp = await fetch(`https://api.github.com/repos/${repo}`, {
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/vnd.github+json",
        "User-Agent": "CompanyBrain-OS",
      },
    });
    return resp.ok;
  } catch {
    return false;
  }
}

async function searchSlackLive(
  slackToken: string,
  query: string,
  count = 6,
): Promise<{
  matches: Array<{ channel: string; author: string; text: string; timestamp: string; url?: string }>;
  warning?: string;
}> {
  try {
    const resp = await fetch(
      `https://slack.com/api/search.messages?query=${encodeURIComponent(query)}&count=${count}&sort=timestamp&sort_dir=desc`,
      { headers: { Authorization: `Bearer ${slackToken}` } },
    );
    const data = (await resp.json().catch(() => ({}))) as Record<string, unknown>;
    if (!resp.ok || data.ok !== true) {
      return {
        matches: [],
        warning: `Slack live search unavailable (${String(data.error ?? `http_${resp.status}`)}). Reconnect Slack if search:read scope is missing.`,
      };
    }
    const messages =
      data.messages && typeof data.messages === "object"
        ? (data.messages as Record<string, unknown>)
        : {};
    const rawMatches = Array.isArray(messages.matches) ? messages.matches : [];
    const matches = rawMatches
      .filter((m): m is Record<string, unknown> => Boolean(m && typeof m === "object"))
      .map((m) => {
        const ch = m.channel && typeof m.channel === "object" ? (m.channel as Record<string, unknown>) : {};
        return {
          channel: typeof ch.name === "string" ? ch.name : "channel",
          author: typeof m.username === "string" ? m.username : "slack-user",
          text: typeof m.text === "string" ? m.text.slice(0, 500) : "",
          timestamp:
            typeof m.ts === "string" && !Number.isNaN(Number(m.ts))
              ? new Date(Number(m.ts) * 1000).toISOString()
              : "",
          url: typeof m.permalink === "string" ? m.permalink : undefined,
        };
      })
      .filter((m) => m.text.length > 0);
    return { matches };
  } catch {
    return { matches: [], warning: "Slack live search failed due to a network error." };
  }
}

async function searchGitHubLive(
  ghToken: string,
  topic: string,
  repoFilter?: string,
): Promise<{ sources: DecisionSource[]; warning?: string }> {
  try {
    const ghHeaders = {
      Authorization: `Bearer ${ghToken}`,
      Accept: "application/vnd.github+json",
      "User-Agent": "CompanyBrain-OS",
    };

    const allowedRepos = new Set<string>();
    if (repoFilter) {
      allowedRepos.add(repoFilter.toLowerCase());
    } else {
      const userReposResp = await fetch(
        "https://api.github.com/user/repos?per_page=100&sort=updated&affiliation=owner,collaborator,organization_member",
        { headers: ghHeaders },
      );
      if (userReposResp.ok) {
        const repos = (await userReposResp.json().catch(() => [])) as unknown;
        if (Array.isArray(repos)) {
          for (const r of repos) {
            if (r && typeof r === "object" && typeof (r as Record<string, unknown>).full_name === "string") {
              allowedRepos.add(String((r as Record<string, unknown>).full_name).toLowerCase());
            }
          }
        }
      }
    }

    const scopedQuery = repoFilter ? `${topic} repo:${repoFilter}` : topic;
    const searchResp = await fetch(
      `https://api.github.com/search/issues?q=${encodeURIComponent(scopedQuery)}+in:title,body&per_page=8&sort=updated`,
      { headers: ghHeaders },
    );
    if (!searchResp.ok) {
      return {
        sources: [],
        warning: `GitHub live search returned HTTP ${searchResp.status}.`,
      };
    }

    const payload = (await searchResp.json().catch(() => ({}))) as Record<string, unknown>;
    const items = Array.isArray(payload.items) ? payload.items : [];
    const sources: DecisionSource[] = [];

    for (const raw of items) {
      if (!raw || typeof raw !== "object") continue;
      const item = raw as Record<string, unknown>;
      const repoUrl = typeof item.repository_url === "string" ? item.repository_url : "";
      const repoFullName = repoUrl.split("/repos/")[1] ?? "";
      if (allowedRepos.size > 0 && repoFullName && !allowedRepos.has(repoFullName.toLowerCase())) {
        continue;
      }
      const userObj = item.user && typeof item.user === "object" ? (item.user as Record<string, unknown>) : {};
      const title = `${repoFullName ? `[${repoFullName}] ` : ""}${String(item.title ?? "GitHub item")}`;
      sources.push({
        provider: "github",
        title,
        url: typeof item.html_url === "string" ? item.html_url : undefined,
        author: typeof userObj.login === "string" ? userObj.login : undefined,
        timestamp: typeof item.updated_at === "string" ? item.updated_at : undefined,
        snippet: String(item.body ?? "").slice(0, 400),
      });
    }

    return { sources };
  } catch {
    return { sources: [], warning: "GitHub live search failed due to a network error." };
  }
}

/**
 * Reusable user-scoped decision lookup used by BOTH the chatbot and MCP server.
 * Guarantees two users with different Slack/GitHub access get different results.
 */
export async function findDecisionForUser(
  ctx: ActionCtx,
  params: {
    userId: string;
    organizationId?: string;
    topic: string;
    repo?: string;
    topK?: number;
    sessionId?: Id<"chatSessions">;
    skipSummary?: boolean;
  },
): Promise<DecisionResult> {
  const topK = Math.max(1, Math.min(params.topK ?? 6, 12));
  const warnings: string[] = [];
  const repoFilter = params.repo?.trim() || undefined;
  if (repoFilter && !/^[^/\s]+\/[^/\s]+$/.test(repoFilter)) {
    throw new Error("Invalid repo filter; expected 'owner/repo'.");
  }

  const [grounding, slackConn, githubConn] = await Promise.all([
    ctx.runQuery(internal.retrieval.getUserRetrievalContext, {
      userId: params.userId,
      organizationId: params.organizationId,
      query: repoFilter ? `${params.topic} ${repoFilter}` : params.topic,
      sessionId: params.sessionId,
    }) as Promise<UserRetrievalContext>,
    getDecryptedUserConnection(ctx, params.userId, "slack").catch(() => {
      warnings.push("Failed to decrypt Slack token; check TOKEN_ENCRYPTION_KEY_CURRENT.");
      return null;
    }),
    getDecryptedUserConnection(ctx, params.userId, "github").catch(() => {
      warnings.push("Failed to decrypt GitHub token; check TOKEN_ENCRYPTION_KEY_CURRENT.");
      return null;
    }),
  ]);

  // If caller requested a specific repo, verify THIS user has GitHub access before reading anything.
  if (repoFilter) {
    if (!githubConn?.accessToken) {
      return {
        topic: params.topic,
        summary: "GitHub is not connected for this user. Connect GitHub in Connections to filter by repository.",
        confidence: 0,
        decisions: [],
        connectedSources: {
          slack: Boolean(slackConn?.status === "connected" && slackConn?.accessToken),
          github: false,
        },
        warnings,
        citations: [],
        grounding: {
          connectedIntegrations: grounding.connectedIntegrations,
          summaryDocs: [],
          totalDocuments: grounding.totalDocuments,
          recentHistory: grounding.recentHistory,
        },
      };
    }
    const canReadRepo = await verifyGitHubRepoAccess(githubConn.accessToken, repoFilter);
    if (!canReadRepo) {
      return {
        topic: params.topic,
        summary: `Repository "${repoFilter}" was not found or is not accessible with this user's GitHub token.`,
        confidence: 0,
        decisions: [],
        connectedSources: {
          slack: Boolean(slackConn?.status === "connected" && slackConn?.accessToken),
          github: true,
        },
        warnings,
        citations: [],
        grounding: {
          connectedIntegrations: grounding.connectedIntegrations,
          summaryDocs: [],
          totalDocuments: grounding.totalDocuments,
          recentHistory: grounding.recentHistory,
        },
      };
    }
  }

  const queryVec = await embedTextGemini(params.topic, 768);
  const rawHits = await ctx.vectorSearch("documentChunks", "by_embedding", {
    vector: queryVec,
    limit: Math.max(topK * 2, 12),
    filter: (q) => q.eq("ownerUserId", params.userId),
  });

  // 1. Score cutoff: drop low-similarity noise so unrelated docs never appear as evidence.
  const qualifiedHits = rawHits.filter((h) => h._score >= MIN_VECTOR_SCORE);
  const loadedChunks: LoadedChunk[] =
    qualifiedHits.length > 0
      ? await ctx.runQuery(internal.rag.loadChunksByIds, {
          chunkIds: qualifiedHits.map((h) => h._id),
        })
      : [];

  // 2. Live-only Slack + optional repo filter + per-document chunk cap (max 2 chunks per doc).
  const chunksPerDoc = new Map<string, number>();
  const vectorCitations: LoadedChunk[] = [];
  for (const chunk of loadedChunks) {
    if (isStoredSlackDoc({ source: chunk.documentSource })) continue;
    if (
      repoFilter &&
      chunk.documentSource.toLowerCase() === "github" &&
      !chunk.documentTitle.toLowerCase().includes(repoFilter.toLowerCase()) &&
      !chunk.content.toLowerCase().includes(repoFilter.toLowerCase())
    ) {
      continue;
    }
    const count = chunksPerDoc.get(chunk.documentId) ?? 0;
    if (count >= MAX_CHUNKS_PER_DOC) continue;
    chunksPerDoc.set(chunk.documentId, count + 1);
    vectorCitations.push(chunk);
    if (vectorCitations.length >= topK) break;
  }

  const citations: LoadedChunk[] = [...vectorCitations];
  const seenDocIds = new Set(citations.map((c) => c.documentId));
  for (const s of grounding.summaryDocs) {
    if (repoFilter && s.source.toLowerCase() === "github" && !s.content.toLowerCase().includes(repoFilter.toLowerCase())) {
      continue;
    }
    if (!seenDocIds.has(s.documentId)) {
      citations.unshift({
        chunkId: s.documentId,
        documentId: s.documentId,
        documentTitle: s.title,
        documentSource: s.source,
        owner: s.source,
        content: s.content.slice(0, 600),
      });
      seenDocIds.add(s.documentId);
    }
  }

  // Live permission-scoped searches using THIS user's decrypted tokens.
  const slackQuery = repoFilter ? `${params.topic} ${repoFilter.split("/")[1]}` : params.topic;
  const slackLive = slackConn?.accessToken
    ? await searchSlackLive(slackConn.accessToken, slackQuery, 6)
    : { matches: [] };
  if (slackLive.warning) warnings.push(slackLive.warning);

  const githubLive = githubConn?.accessToken
    ? await searchGitHubLive(githubConn.accessToken, params.topic, repoFilter)
    : { sources: [] };
  if (githubLive.warning) warnings.push(githubLive.warning);

  // Only include repo-linked conflicts if THIS user can actually access that repo via their GitHub token.
  const visibleConflicts: UserRetrievalContext["matchingConflicts"] = [];
  for (const conflict of grounding.matchingConflicts) {
    if (repoFilter && conflict.targetRepo?.toLowerCase() !== repoFilter.toLowerCase()) {
      continue;
    }
    if (conflict.targetRepo) {
      if (!githubConn?.accessToken) continue;
      const canAccess = await verifyGitHubRepoAccess(githubConn.accessToken, conflict.targetRepo);
      if (!canAccess) continue;
    }
    visibleConflicts.push(conflict);
  }

  const rawSources: DecisionSource[] = [];
  for (const s of slackLive.matches) {
    rawSources.push({
      provider: "slack",
      title: `Slack #${s.channel}`,
      url: s.url,
      author: s.author,
      timestamp: s.timestamp,
      snippet: s.text,
    });
  }
  rawSources.push(...githubLive.sources);
  for (const c of vectorCitations) {
    rawSources.push({
      provider:
        c.documentSource.toLowerCase() === "github" ? "github" : "document",
      title: c.documentTitle,
      author: c.owner,
      snippet: c.content.slice(0, 400),
    });
  }
  for (const conf of visibleConflicts) {
    rawSources.push({
      provider: "conflict",
      title: conf.title,
      timestamp: conf.updatedAt,
      snippet: `${conf.oldClaim} -> ${conf.newClaim}`,
    });
  }

  // Deduplicate identical (provider, title, snippet-prefix) sources
  const seenSourceKeys = new Set<string>();
  const allSources: DecisionSource[] = [];
  for (const src of rawSources) {
    const key = `${src.provider}|${src.title}|${src.snippet.slice(0, 100)}`;
    if (seenSourceKeys.has(key)) continue;
    seenSourceKeys.add(key);
    allSources.push(src);
  }

  const decisions: DecisionItem[] = visibleConflicts.map((c) => ({
    title: c.title,
    rationale: c.description || c.recommendedUpdate,
    status:
      c.status === "approved" || c.status === "rejected" || c.status === "open"
        ? c.status
        : "inferred",
    oldClaim: c.oldClaim,
    newClaim: c.newClaim,
    sources: [
      {
        provider: "conflict",
        title: c.title,
        timestamp: c.updatedAt,
        snippet: c.recommendedUpdate,
      },
    ],
  }));

  if (decisions.length === 0 && allSources.length > 0) {
    decisions.push({
      title: `Decision context for "${params.topic}"`,
      rationale: "Inferred from sources accessible to the authenticated user.",
      status: "inferred",
      sources: allSources.slice(0, 8),
    });
  }

  const evidenceBlock = allSources
    .slice(0, 10)
    .map(
      (s, i) =>
        `${i + 1}. [${s.provider}] ${s.title}${s.author ? ` (${s.author})` : ""}${s.timestamp ? ` @ ${s.timestamp}` : ""}: ${s.snippet}`,
    )
    .join("\n");

  let summary: string;
  if (allSources.length === 0) {
    summary =
      slackConn?.accessToken || githubConn?.accessToken
        ? `No accessible Slack messages, GitHub items, or indexed documents matched "${params.topic}" for this user.`
        : `No Slack or GitHub account is connected for this user yet. Connect your own Slack and GitHub in Connections first.`;
  } else if (params.skipSummary) {
    summary = `Found ${allSources.length} user-accessible source(s) for "${params.topic}".`;
  } else {
    summary =
      (await generateChatCompletionGemini(
        [
          "Summarize why the decision(s) on the requested topic were made using ONLY the user-accessible sources listed below.",
          "Cite exact providers/titles inline. Do not invent facts or reference unverified external knowledge.",
        ].join(" "),
        `Topic: ${params.topic}\n\nAccessible Sources:\n${evidenceBlock}`,
        { distinctId: params.userId, spanName: "find_decision_summary" },
      )) ?? `Found ${allSources.length} user-accessible source(s) for "${params.topic}".`;
  }

  const confidence =
    allSources.length === 0
      ? 0
      : Math.min(0.95, Number((0.4 + Math.min(allSources.length, 6) * 0.09).toFixed(2)));

  return {
    topic: params.topic,
    summary,
    confidence,
    decisions,
    connectedSources: {
      slack: Boolean(slackConn?.status === "connected" && slackConn?.accessToken),
      github: Boolean(githubConn?.status === "connected" && githubConn?.accessToken),
    },
    warnings,
    citations,
    grounding: {
      connectedIntegrations: grounding.connectedIntegrations,
      summaryDocs: grounding.summaryDocs,
      totalDocuments: grounding.totalDocuments,
      recentHistory: grounding.recentHistory,
    },
  };
}

/**
 * Reusable line-level provenance lookup (`explainWhy(userId, repo, file, line)`).
 * Always verifies GitHub repo access using THIS user's decrypted token before reading code or conflicts.
 */
export async function explainWhyForUser(
  ctx: ActionCtx,
  params: {
    userId: string;
    organizationId?: string;
    repo: string;
    file: string;
    line: number;
  },
): Promise<ExplainWhyResult> {
  const warnings: string[] = [];
  const sources: DecisionSource[] = [];

  if (!/^[^/\s]+\/[^/\s]+$/.test(params.repo)) {
    throw new Error("Invalid repo format; expected 'owner/repo'.");
  }
  if (!Number.isInteger(params.line) || params.line < 1) {
    throw new Error("Invalid line number; expected a positive integer.");
  }

  const [githubConn, slackConn, grounding] = await Promise.all([
    getDecryptedUserConnection(ctx, params.userId, "github").catch(() => {
      warnings.push("Failed to decrypt GitHub token.");
      return null;
    }),
    getDecryptedUserConnection(ctx, params.userId, "slack").catch(() => {
      warnings.push("Failed to decrypt Slack token.");
      return null;
    }),
    ctx.runQuery(internal.retrieval.getUserRetrievalContext, {
      userId: params.userId,
      organizationId: params.organizationId,
      query: `${params.repo} ${params.file}`,
    }) as Promise<UserRetrievalContext>,
  ]);

  if (!githubConn?.accessToken) {
    return {
      repo: params.repo,
      file: params.file,
      line: params.line,
      accessible: false,
      why: "GitHub is not connected for this user. Connect your own GitHub account in Connections to inspect repository history.",
      slackThreads: [],
      relatedDecisions: [],
      sources: [],
      warnings,
    };
  }

  const ghHeaders = {
    Authorization: `Bearer ${githubConn.accessToken}`,
    Accept: "application/vnd.github+json",
    "User-Agent": "CompanyBrain-OS",
  };

  // Explicit per-user access check (never disclose private repo existence on 403/404)
  const repoResp = await fetch(`https://api.github.com/repos/${params.repo}`, {
    headers: ghHeaders,
  });
  if (!repoResp.ok) {
    return {
      repo: params.repo,
      file: params.file,
      line: params.line,
      accessible: false,
      why: `Repository "${params.repo}" was not found or is not accessible with this user's GitHub token.`,
      slackThreads: [],
      relatedDecisions: [],
      sources: [],
      warnings,
    };
  }

  const repoMeta = (await repoResp.json().catch(() => ({}))) as Record<string, unknown>;
  const defaultBranch = typeof repoMeta.default_branch === "string" ? repoMeta.default_branch : "main";
  const [owner, repoName] = params.repo.split("/");

  // 1. Fetch line context snippet
  let lineSnippet: string | undefined;
  let targetLineText = "";
  const encodedPath = params.file
    .split("/")
    .map((seg) => encodeURIComponent(seg))
    .join("/");
  const fileResp = await fetch(
    `https://api.github.com/repos/${params.repo}/contents/${encodedPath}?ref=${encodeURIComponent(defaultBranch)}`,
    { headers: ghHeaders },
  );
  if (fileResp.ok) {
    const fileData = (await fileResp.json().catch(() => ({}))) as Record<string, unknown>;
    if (typeof fileData.content === "string") {
      const lines = decodeBase64Utf8(fileData.content).split(/\r?\n/);
      const idx = params.line - 1;
      targetLineText = lines[idx] ?? "";
      const start = Math.max(0, idx - 3);
      const end = Math.min(lines.length, idx + 4);
      lineSnippet = lines
        .slice(start, end)
        .map((l, i) => `${start + i + 1}${start + i === idx ? " > " : "   "}${l}`)
        .join("\n");
    }
  } else {
    warnings.push(`Could not load file contents for ${params.file} (HTTP ${fileResp.status}).`);
  }

  // 2. Try GitHub GraphQL blame for exact line commit, falling back to REST file commits
  let commit: ExplainWhyResult["commit"];
  try {
    const gqlResp = await fetch("https://api.github.com/graphql", {
      method: "POST",
      headers: { ...ghHeaders, "Content-Type": "application/json" },
      body: JSON.stringify({
        query: `query($owner:String!,$name:String!,$expr:String!,$path:String!){
          repository(owner:$owner,name:$name){
            object(expression:$expr){
              ... on Commit {
                blame(path:$path){
                  ranges {
                    startingLine
                    endingLine
                    commit {
                      oid
                      messageHeadline
                      message
                      committedDate
                      url
                      author { name user { login } }
                    }
                  }
                }
              }
            }
          }
        }`,
        variables: { owner, name: repoName, expr: defaultBranch, path: params.file },
      }),
    });
    if (gqlResp.ok) {
      const gqlData = (await gqlResp.json().catch(() => ({}))) as Record<string, unknown>;
      const ranges = (
        gqlData?.data as {
          repository?: { object?: { blame?: { ranges?: Array<Record<string, unknown>> } } };
        }
      )?.repository?.object?.blame?.ranges;
      if (Array.isArray(ranges)) {
        const hit = ranges.find(
          (r) =>
            typeof r.startingLine === "number" &&
            typeof r.endingLine === "number" &&
            params.line >= r.startingLine &&
            params.line <= r.endingLine,
        );
        const c = hit?.commit && typeof hit.commit === "object" ? (hit.commit as Record<string, unknown>) : null;
        if (c && typeof c.oid === "string") {
          const authorObj = c.author && typeof c.author === "object" ? (c.author as Record<string, unknown>) : {};
          const loginObj =
            authorObj.user && typeof authorObj.user === "object"
              ? (authorObj.user as Record<string, unknown>)
              : {};
          commit = {
            sha: c.oid,
            message: String(c.message ?? c.messageHeadline ?? ""),
            author: String(loginObj.login ?? authorObj.name ?? "unknown"),
            date: String(c.committedDate ?? ""),
            url: String(c.url ?? `https://github.com/${params.repo}/commit/${c.oid}`),
          };
        }
      }
    }
  } catch {
    warnings.push("GraphQL blame lookup failed; fell back to REST commit history.");
  }

  if (!commit) {
    const commitsResp = await fetch(
      `https://api.github.com/repos/${params.repo}/commits?path=${encodeURIComponent(params.file)}&per_page=1`,
      { headers: ghHeaders },
    );
    if (commitsResp.ok) {
      const list = (await commitsResp.json().catch(() => [])) as unknown;
      const first = Array.isArray(list) ? (list[0] as Record<string, unknown> | undefined) : undefined;
      if (first && typeof first.sha === "string") {
        const cMeta =
          first.commit && typeof first.commit === "object"
            ? (first.commit as Record<string, unknown>)
            : {};
        const cAuthor =
          cMeta.author && typeof cMeta.author === "object"
            ? (cMeta.author as Record<string, unknown>)
            : {};
        const ghAuthor =
          first.author && typeof first.author === "object"
            ? (first.author as Record<string, unknown>)
            : {};
        commit = {
          sha: first.sha,
          message: String(cMeta.message ?? ""),
          author: String(ghAuthor.login ?? cAuthor.name ?? "unknown"),
          date: String(cAuthor.date ?? ""),
          url: String(first.html_url ?? `https://github.com/${params.repo}/commit/${first.sha}`),
        };
        warnings.push("Line-level blame was unavailable; showing the latest commit touching this file.");
      }
    }
  }

  if (commit) {
    sources.push({
      provider: "github",
      title: `Commit ${commit.sha.slice(0, 7)}: ${commit.message.split("\n")[0]}`,
      url: commit.url,
      author: commit.author,
      timestamp: commit.date,
      snippet: commit.message.slice(0, 400),
    });
  }

  // 3. Look up associated PR for the commit
  let pullRequest: ExplainWhyResult["pullRequest"];
  if (commit?.sha) {
    const prsResp = await fetch(
      `https://api.github.com/repos/${params.repo}/commits/${commit.sha}/pulls`,
      { headers: ghHeaders },
    );
    if (prsResp.ok) {
      const prs = (await prsResp.json().catch(() => [])) as unknown;
      const pr = Array.isArray(prs) ? (prs[0] as Record<string, unknown> | undefined) : undefined;
      if (pr && typeof pr.number === "number") {
        const userObj = pr.user && typeof pr.user === "object" ? (pr.user as Record<string, unknown>) : {};
        pullRequest = {
          number: pr.number,
          title: String(pr.title ?? ""),
          body: String(pr.body ?? "").slice(0, 1200),
          author: String(userObj.login ?? "unknown"),
          url: String(pr.html_url ?? ""),
          mergedAt: typeof pr.merged_at === "string" ? pr.merged_at : undefined,
        };
        sources.push({
          provider: "github",
          title: `PR #${pullRequest.number}: ${pullRequest.title}`,
          url: pullRequest.url,
          author: pullRequest.author,
          timestamp: pullRequest.mergedAt,
          snippet: pullRequest.body.slice(0, 400),
        });
      }
    }
  }

  // 4. Live Slack search with fallback keywords when no PR exists (e.g. direct-to-main commits).
  let slackThreads: ExplainWhyResult["slackThreads"] = [];
  if (slackConn?.accessToken) {
    const baseName = params.file.split("/").pop() ?? params.file;
    const stem = baseName.replace(/\.[^.]+$/, "");
    const ident = extractLineIdentifier(targetLineText);
    const terms: string[] = [];
    if (pullRequest) terms.push(`#${pullRequest.number}`);
    if (commit?.sha) terms.push(commit.sha.slice(0, 7));
    if (!pullRequest && stem.length >= 4) terms.push(stem);
    if (!pullRequest && ident && ident.toLowerCase() !== stem.toLowerCase()) terms.push(ident);

    const seenSlack = new Set<string>();
    for (const term of terms.slice(0, 3)) {
      if (slackThreads.length >= 5) break;
      const slackRes = await searchSlackLive(slackConn.accessToken, term, 5);
      if (slackRes.warning) warnings.push(slackRes.warning);
      for (const m of slackRes.matches) {
        const key = m.url ?? `${m.channel}:${m.timestamp}:${m.text.slice(0, 60)}`;
        if (seenSlack.has(key)) continue;
        seenSlack.add(key);
        slackThreads.push(m);
        if (slackThreads.length >= 5) break;
      }
      if (slackThreads.length >= 2 && term.startsWith("#")) break;
    }

    for (const s of slackThreads) {
      sources.push({
        provider: "slack",
        title: `Slack #${s.channel}`,
        url: s.url,
        author: s.author,
        timestamp: s.timestamp,
        snippet: s.text,
      });
    }
  }

  // 5. Related org decisions (safe because repo access was verified above)
  const relatedDecisions = grounding.matchingConflicts
    .filter(
      (c) =>
        !c.targetRepo ||
        c.targetRepo.toLowerCase() === params.repo.toLowerCase() ||
        c.targetFilePath === params.file,
    )
    .slice(0, 4)
    .map((c) => ({
      title: c.title,
      status: c.status,
      oldClaim: c.oldClaim,
      newClaim: c.newClaim,
    }));

  for (const d of relatedDecisions) {
    sources.push({
      provider: "conflict",
      title: d.title,
      snippet: `${d.oldClaim} -> ${d.newClaim}`,
    });
  }

  const evidenceSummary = [
    targetLineText ? `Line ${params.line}: ${targetLineText}` : "",
    commit ? `Commit ${commit.sha.slice(0, 7)} by ${commit.author}: ${commit.message}` : "",
    pullRequest ? `PR #${pullRequest.number} (${pullRequest.title}): ${pullRequest.body.slice(0, 600)}` : "",
    slackThreads.length > 0
      ? `Slack Threads:\n${slackThreads.map((s) => `- #${s.channel} (${s.author}): ${s.text}`).join("\n")}`
      : "",
    relatedDecisions.length > 0
      ? `Related Decisions:\n${relatedDecisions.map((d) => `- [${d.status}] ${d.title}: ${d.oldClaim} -> ${d.newClaim}`).join("\n")}`
      : "",
  ]
    .filter(Boolean)
    .join("\n\n");

  const why =
    (await generateChatCompletionGemini(
      "Explain why this specific line of code exists using ONLY the verified commit, PR, Slack, and decision evidence below. Cite sources explicitly. Never speculate.",
      `Repo: ${params.repo}\nFile: ${params.file}:${params.line}\n\n${evidenceSummary || "No commit, PR, or Slack discussion was found."}`,
      { distinctId: params.userId, spanName: "explain_why_synthesis" },
    )) ??
    (evidenceSummary
      ? `Provenance for ${params.repo}/${params.file}:${params.line}:\n\n${evidenceSummary}`
      : `No commit, PR, or Slack discussion was found for ${params.repo}/${params.file}:${params.line}.`);

  return {
    repo: params.repo,
    file: params.file,
    line: params.line,
    accessible: true,
    why,
    lineSnippet,
    commit,
    pullRequest,
    slackThreads,
    relatedDecisions,
    sources,
    warnings,
  };
}

export const findDecision = internalAction({
  args: {
    userId: v.string(),
    organizationId: v.optional(v.string()),
    topic: v.string(),
    repo: v.optional(v.string()),
    topK: v.optional(v.number()),
  },
  handler: async (ctx, args): Promise<DecisionResult> => {
    return await findDecisionForUser(ctx, args);
  },
});

export const explainWhy = internalAction({
  args: {
    userId: v.string(),
    organizationId: v.optional(v.string()),
    repo: v.string(),
    file: v.string(),
    line: v.number(),
  },
  handler: async (ctx, args): Promise<ExplainWhyResult> => {
    return await explainWhyForUser(ctx, args);
  },
});

export const findDecisionPublic = action({
  args: {
    organizationId: v.optional(v.string()),
    topic: v.string(),
    repo: v.optional(v.string()),
    topK: v.optional(v.number()),
  },
  handler: async (ctx, args): Promise<DecisionResult> => {
    const user = await requireIdentity(ctx);
    return await findDecisionForUser(ctx, {
      userId: user.userId,
      organizationId: args.organizationId,
      topic: args.topic,
      repo: args.repo,
      topK: args.topK,
    });
  },
});

export const explainWhyPublic = action({
  args: {
    organizationId: v.optional(v.string()),
    repo: v.string(),
    file: v.string(),
    line: v.number(),
  },
  handler: async (ctx, args): Promise<ExplainWhyResult> => {
    const user = await requireIdentity(ctx);
    return await explainWhyForUser(ctx, {
      userId: user.userId,
      organizationId: args.organizationId,
      repo: args.repo,
      file: args.file,
      line: args.line,
    });
  },
});
