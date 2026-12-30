import { v } from "convex/values";
import {
  action,
  internalAction,
  internalMutation,
  internalQuery,
  mutation,
  query,
  type ActionCtx,
} from "./_generated/server";
import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { embedTextGemini } from "./lib/gemini";
import { decryptSecret, isEncryptedSecret } from "./lib/crypto";
import { requireIdentity } from "./lib/identity";

export const SLACK_USER_SCOPES = [
  "channels:history",
  "channels:read",
  "files:read",
  "groups:history",
  "groups:read",
  "im:history",
  "mpim:history",
  "search:read",
  "users:read",
];

export const GITHUB_SCOPES = ["repo", "read:org", "user:email"];

const OAUTH_STATE_TTL_MS = 10 * 60 * 1000;
const CHUNK_SIZE = 1200;

function isStoredSlackDocument(doc: { source: string; type: string; externalId?: string }): boolean {
  return (
    doc.source.toLowerCase() === "slack" ||
    doc.type === "slack_channel" ||
    doc.type === "slack_file" ||
    Boolean(doc.externalId?.startsWith("slack:"))
  );
}

export interface DecryptedUserConnection {
  status: string;
  organizationId: string;
  accessToken: string | null;
  accountId: string | null;
  accountName: string | null;
  workspaceId: string | null;
  scopes: string[];
}

function getConvexSiteBaseUrl(): string {
  const raw = process.env.CONVEX_SITE_URL ?? "";
  if (!raw) {
    throw new Error("CONVEX_SITE_URL is not configured on the Convex deployment.");
  }
  return raw.replace(/\/$/, "");
}

function chunkText(text: string): string[] {
  const cleaned = text.trim();
  if (!cleaned) return [];
  const chunks: string[] = [];
  for (let i = 0; i < cleaned.length && chunks.length < 20; i += CHUNK_SIZE) {
    chunks.push(cleaned.slice(i, i + CHUNK_SIZE));
  }
  return chunks;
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

export const startOAuth = mutation({
  args: {
    organizationId: v.string(),
    provider: v.union(v.literal("slack"), v.literal("github")),
  },
  returns: v.object({
    authorizationUrl: v.string(),
    state: v.string(),
    redirectUri: v.string(),
  }),
  handler: async (ctx, args) => {
    const user = await requireIdentity(ctx);
    const siteBase = getConvexSiteBaseUrl();
    const redirectUri = `${siteBase}/integrations/${args.provider}/callback`;
    const state = `${args.provider}_${crypto.randomUUID().replace(/-/g, "")}`;

    let authorizationUrl = "";
    if (args.provider === "slack") {
      const clientId = process.env.SLACK_CLIENT_ID;
      if (!clientId) {
        throw new Error(
          "Missing SLACK_CLIENT_ID in Convex env. Run: npx convex env set SLACK_CLIENT_ID <your-client-id>",
        );
      }
      // Request user_scope (not bot scope) so Slack returns authed_user.access_token
      // scoped strictly to what THIS individual user may access.
      const params = new URLSearchParams({
        client_id: clientId,
        user_scope: SLACK_USER_SCOPES.join(","),
        redirect_uri: redirectUri,
        state,
      });
      authorizationUrl = `https://slack.com/oauth/v2/authorize?${params.toString()}`;
    } else {
      const clientId = process.env.GITHUB_CLIENT_ID;
      if (!clientId) {
        throw new Error(
          "Missing GITHUB_CLIENT_ID in Convex env. Run: npx convex env set GITHUB_CLIENT_ID <your-client-id>",
        );
      }
      const params = new URLSearchParams({
        client_id: clientId,
        scope: GITHUB_SCOPES.join(" "),
        redirect_uri: redirectUri,
        state,
      });
      authorizationUrl = `https://github.com/login/oauth/authorize?${params.toString()}`;
    }

    await ctx.db.insert("oauthStates", {
      state,
      provider: args.provider,
      organizationId: args.organizationId,
      userId: user.userId,
      expiresAt: Date.now() + OAUTH_STATE_TTL_MS,
    });

    return { authorizationUrl, state, redirectUri };
  },
});

export const consumeOAuthState = internalMutation({
  args: {
    state: v.string(),
    provider: v.string(),
  },
  returns: v.union(
    v.null(),
    v.object({
      organizationId: v.string(),
      userId: v.string(),
    }),
  ),
  handler: async (ctx, args) => {
    const row = await ctx.db
      .query("oauthStates")
      .withIndex("by_state", (q) => q.eq("state", args.state))
      .first();

    if (!row) {
      return null;
    }

    await ctx.db.delete(row._id);

    if (row.provider !== args.provider || row.expiresAt < Date.now() || !row.userId) {
      return null;
    }

    return { organizationId: row.organizationId, userId: row.userId };
  },
});

export const upsertUserConnection = internalMutation({
  args: {
    userId: v.string(),
    organizationId: v.string(),
    provider: v.union(v.literal("slack"), v.literal("github")),
    accountId: v.optional(v.string()),
    accountName: v.optional(v.string()),
    workspaceId: v.optional(v.string()),
    encryptedAccessToken: v.string(),
    encryptedRefreshToken: v.optional(v.string()),
    scopes: v.optional(v.array(v.string())),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    if (!isEncryptedSecret(args.encryptedAccessToken)) {
      throw new Error("Refusing to store an unencrypted access token.");
    }
    if (args.encryptedRefreshToken && !isEncryptedSecret(args.encryptedRefreshToken)) {
      throw new Error("Refusing to store an unencrypted refresh token.");
    }

    const existing = await ctx.db
      .query("userIntegrations")
      .withIndex("by_user_provider", (q) =>
        q.eq("userId", args.userId).eq("provider", args.provider),
      )
      .first();

    const now = Date.now();
    if (existing) {
      await ctx.db.patch(existing._id, {
        organizationId: args.organizationId,
        status: "connected",
        accountId: args.accountId,
        accountName: args.accountName,
        workspaceId: args.workspaceId,
        encryptedAccessToken: args.encryptedAccessToken,
        encryptedRefreshToken: args.encryptedRefreshToken,
        scopes: args.scopes,
        lastSyncAt: now,
      });
    } else {
      await ctx.db.insert("userIntegrations", {
        userId: args.userId,
        organizationId: args.organizationId,
        provider: args.provider,
        status: "connected",
        accountId: args.accountId,
        accountName: args.accountName,
        workspaceId: args.workspaceId,
        encryptedAccessToken: args.encryptedAccessToken,
        encryptedRefreshToken: args.encryptedRefreshToken,
        scopes: args.scopes,
        eventsIngested: 0,
        lastSyncAt: now,
      });
    }
    return null;
  },
});

export const listMyIntegrations = query({
  args: {},
  returns: v.array(
    v.object({
      id: v.id("userIntegrations"),
      provider: v.union(v.literal("slack"), v.literal("github")),
      organizationId: v.string(),
      status: v.string(),
      accountId: v.union(v.string(), v.null()),
      accountName: v.union(v.string(), v.null()),
      workspaceId: v.union(v.string(), v.null()),
      scopes: v.array(v.string()),
      eventsIngested: v.number(),
      lastSyncAt: v.union(v.string(), v.null()),
    }),
  ),
  handler: async (ctx) => {
    const user = await requireIdentity(ctx);
    const rows = await ctx.db
      .query("userIntegrations")
      .withIndex("by_user_provider", (q) => q.eq("userId", user.userId))
      .take(10);

    return rows.map((row) => ({
      id: row._id,
      provider: row.provider,
      organizationId: row.organizationId,
      status: row.status,
      accountId: row.accountId ?? null,
      accountName: row.accountName ?? null,
      workspaceId: row.workspaceId ?? null,
      scopes: row.scopes ?? [],
      eventsIngested: row.eventsIngested ?? 0,
      lastSyncAt: row.lastSyncAt ? new Date(row.lastSyncAt).toISOString() : null,
    }));
  },
});

export const disconnectIntegration = mutation({
  args: {
    provider: v.union(v.literal("slack"), v.literal("github")),
  },
  returns: v.object({ disconnected: v.boolean() }),
  handler: async (ctx, args) => {
    const user = await requireIdentity(ctx);
    const existing = await ctx.db
      .query("userIntegrations")
      .withIndex("by_user_provider", (q) =>
        q.eq("userId", user.userId).eq("provider", args.provider),
      )
      .first();

    if (!existing) {
      return { disconnected: false };
    }

    await ctx.db.patch(existing._id, {
      status: "disconnected",
      encryptedAccessToken: undefined,
      encryptedRefreshToken: undefined,
      scopes: undefined,
    });
    return { disconnected: true };
  },
});

export const getUserConnectionEncrypted = internalQuery({
  args: {
    userId: v.string(),
    provider: v.union(v.literal("slack"), v.literal("github")),
  },
  returns: v.union(
    v.null(),
    v.object({
      status: v.string(),
      organizationId: v.string(),
      encryptedAccessToken: v.union(v.string(), v.null()),
      accountId: v.union(v.string(), v.null()),
      accountName: v.union(v.string(), v.null()),
      workspaceId: v.union(v.string(), v.null()),
      scopes: v.array(v.string()),
    }),
  ),
  handler: async (ctx, args) => {
    const row = await ctx.db
      .query("userIntegrations")
      .withIndex("by_user_provider", (q) =>
        q.eq("userId", args.userId).eq("provider", args.provider),
      )
      .first();

    if (!row) return null;
    return {
      status: row.status,
      organizationId: row.organizationId,
      encryptedAccessToken: row.encryptedAccessToken ?? null,
      accountId: row.accountId ?? null,
      accountName: row.accountName ?? null,
      workspaceId: row.workspaceId ?? null,
      scopes: row.scopes ?? [],
    };
  },
});

export const listUserConnectionsMetadata = internalQuery({
  args: {
    userId: v.string(),
  },
  returns: v.array(
    v.object({
      provider: v.union(v.literal("slack"), v.literal("github")),
      organizationId: v.string(),
      status: v.string(),
      accountId: v.union(v.string(), v.null()),
      accountName: v.union(v.string(), v.null()),
      workspaceId: v.union(v.string(), v.null()),
      scopes: v.array(v.string()),
      eventsIngested: v.number(),
      lastSyncAt: v.union(v.string(), v.null()),
    }),
  ),
  handler: async (ctx, args) => {
    const rows = await ctx.db
      .query("userIntegrations")
      .withIndex("by_user_provider", (q) => q.eq("userId", args.userId))
      .take(10);

    return rows.map((row) => ({
      provider: row.provider,
      organizationId: row.organizationId,
      status: row.status,
      accountId: row.accountId ?? null,
      accountName: row.accountName ?? null,
      workspaceId: row.workspaceId ?? null,
      scopes: row.scopes ?? [],
      eventsIngested: row.eventsIngested ?? 0,
      lastSyncAt: row.lastSyncAt ? new Date(row.lastSyncAt).toISOString() : null,
    }));
  },
});

/**
 * Server-only helper to load and decrypt a single user's provider token.
 * Never call from a public query/mutation or return the token to clients.
 */
export async function getDecryptedUserConnection(
  ctx: ActionCtx,
  userId: string,
  provider: "slack" | "github",
): Promise<DecryptedUserConnection | null> {
  const row: {
    status: string;
    organizationId: string;
    encryptedAccessToken: string | null;
    accountId: string | null;
    accountName: string | null;
    workspaceId: string | null;
    scopes: string[];
  } | null = await ctx.runQuery(internal.integrations.getUserConnectionEncrypted, {
    userId,
    provider,
  });

  if (!row) return null;

  let accessToken: string | null = null;
  if (row.status === "connected" && row.encryptedAccessToken) {
    accessToken = await decryptSecret(row.encryptedAccessToken);
  }

  return {
    status: row.status,
    organizationId: row.organizationId,
    accessToken,
    accountId: row.accountId,
    accountName: row.accountName,
    workspaceId: row.workspaceId,
    scopes: row.scopes,
  };
}

export const clearLegacyPlaintextTokens = internalMutation({
  args: {},
  returns: v.object({ cleared: v.number() }),
  handler: async (ctx) => {
    let cleared = 0;
    for await (const row of ctx.db.query("integrations")) {
      if (row.accessToken || row.refreshToken) {
        await ctx.db.patch(row._id, {
          accessToken: undefined,
          refreshToken: undefined,
        });
        cleared += 1;
      }
    }
    return { cleared };
  },
});

export const upsertSyncedDocument = internalMutation({
  args: {
    organizationId: v.string(),
    ownerUserId: v.string(),
    externalId: v.string(),
    source: v.string(),
    type: v.string(),
    title: v.string(),
    content: v.string(),
    author: v.string(),
    owner: v.string(),
    tags: v.array(v.string()),
    chunks: v.array(
      v.object({
        chunkIndex: v.number(),
        content: v.string(),
        embedding: v.array(v.float64()),
      }),
    ),
  },
  returns: v.id("documents"),
  handler: async (ctx, args) => {
    const existing = await ctx.db
      .query("documents")
      .withIndex("by_owner_external", (q) =>
        q.eq("ownerUserId", args.ownerUserId).eq("externalId", args.externalId),
      )
      .first();

    const now = Date.now();
    let docId: Id<"documents">;
    if (existing) {
      docId = existing._id;
      await ctx.db.patch(docId, {
        organizationId: args.organizationId,
        ownerUserId: args.ownerUserId,
        visibilityScope: "private_user",
        source: args.source,
        type: args.type,
        title: args.title,
        content: args.content,
        author: args.author,
        owner: args.owner,
        authorityScore: 0.95,
        freshnessScore: 1.0,
        status: "healthy",
        tags: args.tags,
        chunkCount: args.chunks.length,
        updatedAt: now,
      });
      const oldChunks = await ctx.db
        .query("documentChunks")
        .withIndex("by_document", (q) => q.eq("documentId", docId))
        .take(200);
      for (const old of oldChunks) {
        await ctx.db.delete(old._id);
      }
    } else {
      docId = await ctx.db.insert("documents", {
        organizationId: args.organizationId,
        ownerUserId: args.ownerUserId,
        visibilityScope: "private_user",
        externalId: args.externalId,
        source: args.source,
        type: args.type,
        title: args.title,
        content: args.content,
        author: args.author,
        owner: args.owner,
        authorityScore: 0.95,
        freshnessScore: 1.0,
        status: "healthy",
        tags: args.tags,
        chunkCount: args.chunks.length,
        updatedAt: now,
      });
    }

    for (const chk of args.chunks) {
      await ctx.db.insert("documentChunks", {
        organizationId: args.organizationId,
        ownerUserId: args.ownerUserId,
        visibilityScope: "private_user",
        documentId: docId,
        chunkIndex: chk.chunkIndex,
        content: chk.content,
        embedding: chk.embedding,
        tokenCount: chk.content.split(/\s+/).filter(Boolean).length,
      });
    }

    return docId;
  },
});

export const touchLastSync = internalMutation({
  args: {
    userId: v.string(),
    provider: v.union(v.literal("slack"), v.literal("github")),
    accountName: v.optional(v.string()),
    eventsIngested: v.optional(v.number()),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    const row = await ctx.db
      .query("userIntegrations")
      .withIndex("by_user_provider", (q) =>
        q.eq("userId", args.userId).eq("provider", args.provider),
      )
      .first();

    if (row) {
      await ctx.db.patch(row._id, {
        lastSyncAt: Date.now(),
        ...(args.accountName ? { accountName: args.accountName } : {}),
        ...(typeof args.eventsIngested === "number"
          ? { eventsIngested: args.eventsIngested }
          : {}),
      });
    }
    return null;
  },
});

export const recordWebhookEvent = internalMutation({
  args: {
    organizationId: v.string(),
    provider: v.string(),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    const row = await ctx.db
      .query("integrations")
      .withIndex("by_org_provider", (q) =>
        q.eq("organizationId", args.organizationId).eq("provider", args.provider),
      )
      .first();

    if (row) {
      await ctx.db.patch(row._id, {
        eventsIngested: (row.eventsIngested ?? 0) + 1,
        lastSyncAt: Date.now(),
      });
    }
    return null;
  },
});

async function indexUserDocument(
  ctx: ActionCtx,
  params: {
    organizationId: string;
    ownerUserId: string;
    externalId: string;
    source: string;
    type: string;
    title: string;
    content: string;
    author: string;
    owner: string;
    tags: string[];
  },
): Promise<void> {
  const rawChunks = chunkText(params.content);
  const chunks = await Promise.all(
    rawChunks.map(async (text, idx) => ({
      chunkIndex: idx,
      content: text,
      embedding: await embedTextGemini(`${params.title}\n${text}`, 768),
    })),
  );
  await ctx.runMutation(internal.integrations.upsertSyncedDocument, {
    ...params,
    chunks,
  });
}

export const purgeUserSlackDocuments = internalMutation({
  args: { userId: v.string() },
  returns: v.object({ deletedDocs: v.number(), deletedChunks: v.number() }),
  handler: async (ctx, args) => {
    let deletedDocs = 0;
    let deletedChunks = 0;
    for await (const doc of ctx.db
      .query("documents")
      .withIndex("by_owner", (q) => q.eq("ownerUserId", args.userId))) {
      if (!isStoredSlackDocument(doc)) continue;
      for await (const chunk of ctx.db
        .query("documentChunks")
        .withIndex("by_document", (q) => q.eq("documentId", doc._id))) {
        await ctx.db.delete(chunk._id);
        deletedChunks += 1;
      }
      await ctx.db.delete(doc._id);
      deletedDocs += 1;
    }
    return { deletedDocs, deletedChunks };
  },
});

/**
 * One-time cleanup mutation for legacy stored Slack documents and their chunks/embeddings.
 * Defaults to `dryRun: true` so operators can inspect exact counts before deleting anything.
 * Does NOT touch GitHub/Notion docs, userIntegrations, conflicts, auditLogs, or chat history.
 */
export const purgeAllStoredSlackDocuments = internalMutation({
  args: {
    dryRun: v.optional(v.boolean()),
  },
  returns: v.object({
    dryRun: v.boolean(),
    matchedDocs: v.number(),
    matchedChunks: v.number(),
    deletedDocs: v.number(),
    deletedChunks: v.number(),
    byType: v.record(v.string(), v.number()),
  }),
  handler: async (ctx, args) => {
    const dryRun = args.dryRun ?? true;
    let matchedDocs = 0;
    let matchedChunks = 0;
    let deletedDocs = 0;
    let deletedChunks = 0;
    const byType: Record<string, number> = {};

    for await (const doc of ctx.db.query("documents")) {
      if (!isStoredSlackDocument(doc)) continue;
      matchedDocs += 1;
      const typeKey = `${doc.source}:${doc.type}`;
      byType[typeKey] = (byType[typeKey] ?? 0) + 1;

      for await (const chunk of ctx.db
        .query("documentChunks")
        .withIndex("by_document", (q) => q.eq("documentId", doc._id))) {
        matchedChunks += 1;
        if (!dryRun) {
          await ctx.db.delete(chunk._id);
          deletedChunks += 1;
        }
      }
      if (!dryRun) {
        await ctx.db.delete(doc._id);
        deletedDocs += 1;
      }
    }
    return { dryRun, matchedDocs, matchedChunks, deletedDocs, deletedChunks, byType };
  },
});

async function runProviderSync(
  ctx: ActionCtx,
  organizationId: string,
  userId: string,
  provider: "slack" | "github",
): Promise<{ ok: boolean; accountName: string | null; message: string }> {
  const conn = await getDecryptedUserConnection(ctx, userId, provider);

  if (!conn || conn.status !== "connected" || !conn.accessToken) {
    return {
      ok: false,
      accountName: null,
      message: `${provider} is not connected for your account yet.`,
    };
  }

  if (provider === "github") {
    const ghHeaders = {
      Authorization: `Bearer ${conn.accessToken}`,
      Accept: "application/vnd.github+json",
      "User-Agent": "CompanyBrain-OS",
    };

    const userResp = await fetch("https://api.github.com/user", { headers: ghHeaders });
    const userData = (await userResp.json().catch(() => ({}))) as Record<string, unknown>;
    if (!userResp.ok || typeof userData.login !== "string") {
      return {
        ok: false,
        accountName: conn.accountName,
        message: `GitHub verification failed (HTTP ${userResp.status}).`,
      };
    }

    const login = userData.login;
    const accountName = `github.com/${login}`;

    const repos: Array<Record<string, unknown>> = [];
    for (let page = 1; page <= 3; page++) {
      const reposResp = await fetch(
        `https://api.github.com/user/repos?per_page=100&page=${page}&sort=updated&affiliation=owner,collaborator,organization_member`,
        { headers: ghHeaders },
      );
      if (!reposResp.ok) break;
      const batch = (await reposResp.json().catch(() => [])) as unknown;
      if (!Array.isArray(batch) || batch.length === 0) break;
      for (const item of batch) {
        if (item && typeof item === "object") {
          repos.push(item as Record<string, unknown>);
        }
      }
      if (batch.length < 100) break;
    }

    const privateCount = repos.filter((r) => r.private === true).length;
    const publicCount = repos.length - privateCount;
    const ownedCount = repos.filter((r) => {
      const owner = r.owner && typeof r.owner === "object" ? (r.owner as Record<string, unknown>) : null;
      return owner?.login === login;
    }).length;

    const repoLines = repos.map((r) => {
      const name = String(r.full_name ?? r.name ?? "unknown");
      const vis = r.private === true ? "private" : "public";
      const lang = typeof r.language === "string" ? r.language : "n/a";
      const stars = typeof r.stargazers_count === "number" ? r.stargazers_count : 0;
      const branch = typeof r.default_branch === "string" ? r.default_branch : "main";
      const desc =
        typeof r.description === "string" && r.description.trim()
          ? ` — ${r.description.trim()}`
          : "";
      return `- ${name} (${vis}, branch: ${branch}, lang: ${lang}, stars: ${stars})${desc}`;
    });

    const summaryContent = [
      `Connected GitHub Account: ${login} (${accountName})`,
      `Total Accessible Repositories: ${repos.length}`,
      `Owned by ${login}: ${ownedCount}`,
      `Public Repositories: ${publicCount}`,
      `Private Repositories: ${privateCount}`,
      `Last Synced At: ${new Date().toISOString()}`,
      "",
      "Repositories List:",
      repoLines.length > 0 ? repoLines.join("\n") : "(No repositories found for this account.)",
    ].join("\n");

    await indexUserDocument(ctx, {
      organizationId,
      ownerUserId: userId,
      externalId: "github:repos-summary",
      source: "GitHub",
      type: "integration_summary",
      title: `Connected GitHub Repositories Summary (${login})`,
      content: summaryContent,
      author: login,
      owner: login,
      tags: ["github", "repositories", "summary"],
    });

    const topRepos = repos.slice(0, 12);
    for (const r of topRepos) {
      const fullName = typeof r.full_name === "string" ? r.full_name : "";
      if (!fullName) continue;
      let readmeText = "";
      try {
        const rmResp = await fetch(`https://api.github.com/repos/${fullName}/readme`, {
          headers: ghHeaders,
        });
        if (rmResp.ok) {
          const rmData = (await rmResp.json().catch(() => ({}))) as Record<string, unknown>;
          if (typeof rmData.content === "string") {
            readmeText = decodeBase64Utf8(rmData.content).slice(0, 4000);
          }
        }
      } catch {
        // README optional
      }

      const content = [
        `Repository: ${fullName}`,
        `Visibility: ${r.private === true ? "private" : "public"}`,
        `URL: ${String(r.html_url ?? "")}`,
        `Default Branch: ${String(r.default_branch ?? "main")}`,
        `Primary Language: ${String(r.language ?? "unknown")}`,
        `Stars: ${String(r.stargazers_count ?? 0)} | Open Issues: ${String(r.open_issues_count ?? 0)}`,
        `Description: ${String(r.description ?? "No description")}`,
        readmeText ? `\nREADME:\n${readmeText}` : "",
      ]
        .filter(Boolean)
        .join("\n");

      await indexUserDocument(ctx, {
        organizationId,
        ownerUserId: userId,
        externalId: `github:repo:${fullName}`,
        source: "GitHub",
        type: "repository",
        title: `GitHub Repo: ${fullName}`,
        content,
        author: login,
        owner: login,
        tags: [
          "github",
          "repo",
          ...(typeof r.language === "string" ? [r.language.toLowerCase()] : []),
        ],
      });
    }

    await ctx.runMutation(internal.integrations.touchLastSync, {
      userId,
      provider: "github",
      accountName,
      eventsIngested: repos.length,
    });

    return {
      ok: true,
      accountName,
      message: `Synced ${repos.length} GitHub repo${repos.length === 1 ? "" : "s"} (${publicCount} public, ${privateCount} private) for ${accountName}.`,
    };
  }

  // Slack runs strictly in LIVE-SEARCH mode (no messages, files, or channel summaries
  // are stored in Convex). Verify the user token, count accessible channels, and purge
  // any stale legacy Slack copies previously indexed for this user.
  const slackHeaders = { Authorization: `Bearer ${conn.accessToken}` };
  const authResp = await fetch("https://slack.com/api/auth.test", {
    method: "POST",
    headers: slackHeaders,
  });
  const authData = (await authResp.json().catch(() => ({}))) as Record<string, unknown>;
  if (!authResp.ok || authData.ok !== true) {
    return {
      ok: false,
      accountName: conn.accountName,
      message: `Slack auth.test failed: ${String(authData.error ?? authResp.status)}`,
    };
  }

  const teamName =
    typeof authData.team === "string" ? authData.team : conn.accountName ?? "Slack Workspace";
  const slackUserName = typeof authData.user === "string" ? authData.user : conn.accountId ?? "user";
  const accountLabel = `${slackUserName} (${teamName})`;

  let accessibleChannels = 0;
  const chResp = await fetch(
    "https://slack.com/api/conversations.list?types=public_channel,private_channel&exclude_archived=true&limit=100",
    { headers: slackHeaders },
  );
  const chData = (await chResp.json().catch(() => ({}))) as Record<string, unknown>;
  if (chResp.ok && chData.ok === true && Array.isArray(chData.channels)) {
    accessibleChannels = chData.channels.length;
  }

  const purged: { deletedDocs: number; deletedChunks: number } = await ctx.runMutation(
    internal.integrations.purgeUserSlackDocuments,
    { userId },
  );

  await ctx.runMutation(internal.integrations.touchLastSync, {
    userId,
    provider: "slack",
    accountName: accountLabel,
    eventsIngested: 0,
  });

  const purgeNote =
    purged.deletedDocs > 0 ? ` Removed ${purged.deletedDocs} legacy cached Slack doc(s).` : "";

  return {
    ok: true,
    accountName: accountLabel,
    message: `Verified live Slack search for ${accountLabel} (${accessibleChannels} accessible channel${accessibleChannels === 1 ? "" : "s"}). Messages and files are queried live and not stored.${purgeNote}`,
  };
}

export const syncProviderInternal = internalAction({
  args: {
    organizationId: v.string(),
    userId: v.string(),
    provider: v.union(v.literal("slack"), v.literal("github")),
  },
  returns: v.null(),
  handler: async (ctx, args): Promise<null> => {
    await runProviderSync(ctx, args.organizationId, args.userId, args.provider);
    return null;
  },
});

export const syncIntegration = action({
  args: {
    organizationId: v.string(),
    provider: v.union(v.literal("slack"), v.literal("github")),
  },
  returns: v.object({
    ok: v.boolean(),
    accountName: v.union(v.string(), v.null()),
    message: v.string(),
  }),
  handler: async (
    ctx,
    args,
  ): Promise<{ ok: boolean; accountName: string | null; message: string }> => {
    const user = await requireIdentity(ctx);
    return await runProviderSync(ctx, args.organizationId, user.userId, args.provider);
  },
});
