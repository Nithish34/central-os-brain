import { v } from "convex/values";
import { action, internalAction, internalMutation, internalQuery, mutation, type ActionCtx } from "./_generated/server";
import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { embedTextGemini } from "./lib/gemini";

const SLACK_SCOPES = [
  "channels:history",
  "channels:read",
  "chat:write",
  "files:read",
  "groups:history",
  "groups:read",
  "im:history",
  "mpim:history",
  "users:read",
];

const GITHUB_SCOPES = ["repo", "read:org", "user:email"];

const OAUTH_STATE_TTL_MS = 10 * 60 * 1000;
const CHUNK_SIZE = 1200;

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
  for (let i = 0; i < cleaned.length && chunks.length < 8; i += CHUNK_SIZE) {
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
    const identity = await ctx.auth.getUserIdentity();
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
      const params = new URLSearchParams({
        client_id: clientId,
        scope: SLACK_SCOPES.join(","),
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
      userId: identity?.tokenIdentifier,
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
  returns: v.union(v.null(), v.object({ organizationId: v.string() })),
  handler: async (ctx, args) => {
    const row = await ctx.db
      .query("oauthStates")
      .withIndex("by_state", (q) => q.eq("state", args.state))
      .first();

    if (!row) {
      return null;
    }

    await ctx.db.delete(row._id);

    if (row.provider !== args.provider || row.expiresAt < Date.now()) {
      return null;
    }

    return { organizationId: row.organizationId };
  },
});

export const upsertConnection = internalMutation({
  args: {
    organizationId: v.string(),
    provider: v.string(),
    accountId: v.optional(v.string()),
    accountName: v.optional(v.string()),
    accessToken: v.string(),
    refreshToken: v.optional(v.string()),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    const existing = await ctx.db
      .query("integrations")
      .withIndex("by_org_provider", (q) =>
        q.eq("organizationId", args.organizationId).eq("provider", args.provider),
      )
      .first();

    const now = Date.now();
    if (existing) {
      await ctx.db.patch(existing._id, {
        status: "connected",
        accountId: args.accountId,
        accountName: args.accountName,
        accessToken: args.accessToken,
        refreshToken: args.refreshToken,
        lastSyncAt: now,
      });
    } else {
      await ctx.db.insert("integrations", {
        organizationId: args.organizationId,
        provider: args.provider,
        status: "connected",
        accountId: args.accountId,
        accountName: args.accountName,
        accessToken: args.accessToken,
        refreshToken: args.refreshToken,
        eventsIngested: 0,
        lastSyncAt: now,
      });
    }
    return null;
  },
});

export const disconnectIntegration = mutation({
  args: {
    organizationId: v.string(),
    provider: v.string(),
  },
  returns: v.object({ disconnected: v.boolean() }),
  handler: async (ctx, args) => {
    const existing = await ctx.db
      .query("integrations")
      .withIndex("by_org_provider", (q) =>
        q.eq("organizationId", args.organizationId).eq("provider", args.provider),
      )
      .first();

    if (!existing) {
      return { disconnected: false };
    }

    await ctx.db.patch(existing._id, {
      status: "disconnected",
      accessToken: undefined,
      refreshToken: undefined,
    });
    return { disconnected: true };
  },
});

export const getConnectionToken = internalQuery({
  args: {
    organizationId: v.string(),
    provider: v.string(),
  },
  returns: v.union(
    v.null(),
    v.object({
      status: v.string(),
      accessToken: v.union(v.string(), v.null()),
      accountId: v.union(v.string(), v.null()),
      accountName: v.union(v.string(), v.null()),
    }),
  ),
  handler: async (ctx, args) => {
    const row = await ctx.db
      .query("integrations")
      .withIndex("by_org_provider", (q) =>
        q.eq("organizationId", args.organizationId).eq("provider", args.provider),
      )
      .first();

    if (!row) return null;
    return {
      status: row.status,
      accessToken: row.accessToken ?? null,
      accountId: row.accountId ?? null,
      accountName: row.accountName ?? null,
    };
  },
});

export const upsertSyncedDocument = internalMutation({
  args: {
    organizationId: v.string(),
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
      .withIndex("by_org_external", (q) =>
        q.eq("organizationId", args.organizationId).eq("externalId", args.externalId),
      )
      .first();

    const now = Date.now();
    let docId: Id<"documents">;
    if (existing) {
      docId = existing._id;
      await ctx.db.patch(docId, {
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
        .collect();
      for (const old of oldChunks) {
        await ctx.db.delete(old._id);
      }
    } else {
      docId = await ctx.db.insert("documents", {
        organizationId: args.organizationId,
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
    organizationId: v.string(),
    provider: v.string(),
    accountName: v.optional(v.string()),
    eventsIngested: v.optional(v.number()),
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

async function indexDocument(
  ctx: ActionCtx,
  params: {
    organizationId: string;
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

async function runProviderSync(
  ctx: ActionCtx,
  organizationId: string,
  provider: "slack" | "github",
): Promise<{ ok: boolean; accountName: string | null; message: string }> {
  const conn: {
    status: string;
    accessToken: string | null;
    accountId: string | null;
    accountName: string | null;
  } | null = await ctx.runQuery(internal.integrations.getConnectionToken, {
    organizationId,
    provider,
  });

  if (!conn || conn.status !== "connected" || !conn.accessToken) {
    return {
      ok: false,
      accountName: null,
      message: `${provider} is not connected yet.`,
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

    // Paginate repositories accessible to this connected account (up to 300 repos)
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
      const desc = typeof r.description === "string" && r.description.trim() ? ` — ${r.description.trim()}` : "";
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

    await indexDocument(ctx, {
      organizationId,
      externalId: "github:repos-summary",
      source: "GitHub",
      type: "integration_summary",
      title: `Connected GitHub Repositories Summary (${login})`,
      content: summaryContent,
      author: login,
      owner: login,
      tags: ["github", "repositories", "summary"],
    });

    // Index up to 12 most recently updated repositories with README snippets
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

      await indexDocument(ctx, {
        organizationId,
        externalId: `github:repo:${fullName}`,
        source: "GitHub",
        type: "repository",
        title: `GitHub Repo: ${fullName}`,
        content,
        author: login,
        owner: login,
        tags: ["github", "repo", ...(typeof r.language === "string" ? [r.language.toLowerCase()] : [])],
      });
    }

    await ctx.runMutation(internal.integrations.touchLastSync, {
      organizationId,
      provider: "github",
      accountName,
      eventsIngested: repos.length,
    });

    return {
      ok: true,
      accountName,
      message: `Synced ${repos.length} GitHub repo${repos.length === 1 ? "" : "s"} (${publicCount} public, ${privateCount} private) from ${accountName}.`,
    };
  }

  // Slack sync: verify token, list channels, fetch recent messages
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

  const teamName = typeof authData.team === "string" ? authData.team : conn.accountName ?? "Slack Workspace";
  let channels: Array<Record<string, unknown>> = [];
  const chResp = await fetch(
    "https://slack.com/api/conversations.list?types=public_channel,private_channel&exclude_archived=true&limit=25",
    { headers: slackHeaders },
  );
  const chData = (await chResp.json().catch(() => ({}))) as Record<string, unknown>;
  if (chResp.ok && chData.ok === true && Array.isArray(chData.channels)) {
    channels = chData.channels.filter((c): c is Record<string, unknown> => Boolean(c && typeof c === "object"));
  }

  let totalMessages = 0;
  const channelSummaryLines: string[] = [];

  for (const ch of channels.slice(0, 10)) {
    const channelId = typeof ch.id === "string" ? ch.id : "";
    const channelName = typeof ch.name === "string" ? ch.name : channelId;
    if (!channelId) continue;

    let messages: Array<Record<string, unknown>> = [];
    const histResp = await fetch(
      `https://slack.com/api/conversations.history?channel=${encodeURIComponent(channelId)}&limit=25`,
      { headers: slackHeaders },
    );
    const histData = (await histResp.json().catch(() => ({}))) as Record<string, unknown>;
    if (histResp.ok && histData.ok === true && Array.isArray(histData.messages)) {
      messages = histData.messages.filter((m): m is Record<string, unknown> => Boolean(m && typeof m === "object"));
    }

    totalMessages += messages.length;
    channelSummaryLines.push(`- #${channelName} (${messages.length} recent messages synced)`);

    if (messages.length > 0) {
      const lines = messages
        .filter((m) => typeof m.text === "string" && m.text.trim().length > 0)
        .map((m) => `[${String(m.user ?? "user")}] ${String(m.text)}`);

      if (lines.length > 0) {
        await indexDocument(ctx, {
          organizationId,
          externalId: `slack:channel:${channelId}`,
          source: "Slack",
          type: "slack_channel",
          title: `Slack #${channelName} (${teamName})`,
          content: `Workspace: ${teamName}\nChannel: #${channelName}\n\nRecent Messages:\n${lines.join("\n")}`,
          author: teamName,
          owner: teamName,
          tags: ["slack", channelName],
        });
      }
    }
  }

const TRUSTED_SLACK_HOST_SUFFIXES = [
  "slack.com",
  "slack-files.com",
  "slack-edge.com",
  "slack-msgs.com",
];

const MAX_SLACK_FILE_BYTES = 12 * 1024 * 1024;
const MAX_SLACK_EXTRACTED_CHARS = 40_000;

function isTrustedSlackUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return false;
    const host = parsed.hostname.toLowerCase();
    return TRUSTED_SLACK_HOST_SUFFIXES.some((s) => host === s || host.endsWith(`.${s}`));
  } catch {
    return false;
  }
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) {
    binary += String.fromCharCode(...bytes.subarray(i, i + step));
  }
  return btoa(binary);
}

function stripHtmlSimple(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<\/?(p|div|br|li|tr|h[1-6])[^>]*>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/[ \t]+/g, " ")
    .replace(/\n\s*\n+/g, "\n")
    .trim();
}

function isTextLikeFile(filename: string, mimetype: string): boolean {
  const mt = mimetype.toLowerCase();
  if (
    mt.startsWith("text/") ||
    mt === "application/json" ||
    mt === "application/xml" ||
    mt === "application/javascript" ||
    mt === "application/x-yaml" ||
    mt === "application/yaml" ||
    mt === "image/svg+xml"
  ) {
    return true;
  }
  return /\.(txt|md|markdown|log|csv|tsv|json|jsonl|ya?ml|toml|ini|cfg|conf|xml|html?|xhtml|svg|css|js|jsx|ts|tsx|py|rb|go|rs|java|kt|c|cc|cpp|h|cs|php|sh|sql|graphql|proto|tf|diff|patch)$/i.test(
    filename,
  );
}

async function downloadSlackFile(
  url: string,
  slackToken: string,
): Promise<{ bytes: Uint8Array | null; error: string | null }> {
  if (!url) return { bytes: null, error: "missing_url" };
  if (!isTrustedSlackUrl(url)) return { bytes: null, error: "untrusted_host" };

  let currentUrl = url;
  for (let hop = 0; hop < 5; hop++) {
    const headers: Record<string, string> = isTrustedSlackUrl(currentUrl)
      ? { Authorization: `Bearer ${slackToken}` }
      : {};
    const resp = await fetch(currentUrl, { headers, redirect: "manual" });
    if (resp.status >= 300 && resp.status < 400) {
      const loc = resp.headers.get("location");
      if (!loc) return { bytes: null, error: "invalid_redirect" };
      currentUrl = new URL(loc, currentUrl).toString();
      continue;
    }
    if (resp.status === 401 || resp.status === 403) {
      return { bytes: null, error: "unauthorized_missing_files_read_scope" };
    }
    if (!resp.ok) {
      return { bytes: null, error: `http_${resp.status}` };
    }
    const contentLen = Number(resp.headers.get("content-length") ?? "0");
    if (contentLen > MAX_SLACK_FILE_BYTES) {
      return { bytes: null, error: "file_too_large" };
    }
    const buf = new Uint8Array(await resp.arrayBuffer());
    if (buf.byteLength > MAX_SLACK_FILE_BYTES) {
      return { bytes: null, error: "file_too_large" };
    }
    const ctype = (resp.headers.get("content-type") ?? "").toLowerCase();
    if (ctype.includes("text/html") && !/\.(html?|xhtml)$/i.test(url)) {
      const head = new TextDecoder("utf-8", { fatal: false }).decode(buf.subarray(0, 512)).toLowerCase();
      if (head.includes("slack") && (head.includes("sign in") || head.includes("oauth") || head.includes("login"))) {
        return { bytes: null, error: "slack_login_redirect_missing_files_read_scope" };
      }
    }
    return { bytes: buf, error: null };
  }
  return { bytes: null, error: "too_many_redirects" };
}

async function extractSlackFileWithGemini(
  bytes: Uint8Array,
  filename: string,
  mimetype: string,
): Promise<string | null> {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey || bytes.byteLength > MAX_SLACK_FILE_BYTES) return null;

  const mt = mimetype || "application/octet-stream";
  const prompt = mt.startsWith("image/")
    ? `Analyze this image shared in Slack ('${filename}'). Transcribe all visible text verbatim (OCR), describe charts/tables/diagrams, and summarize what it shows.`
    : mt.startsWith("audio/")
      ? `Transcribe this audio file shared in Slack ('${filename}') and summarize key decisions and action items.`
      : mt.startsWith("video/")
        ? `Summarize this video shared in Slack ('${filename}'), transcribing key spoken points and visible text.`
        : `Extract all readable text, tables, headings, and key facts from this file ('${filename}', mime: ${mt}). Preserve structure faithfully.`;

  const base64Data = bytesToBase64(bytes);
  for (const model of ["gemini-2.5-flash", "gemini-2.0-flash", "gemini-3.1-flash-lite-preview"]) {
    try {
      const resp = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            contents: [
              {
                parts: [
                  { text: prompt },
                  { inline_data: { mime_type: mt, data: base64Data } },
                ],
              },
            ],
            generationConfig: { temperature: 0.1, maxOutputTokens: 4096 },
          }),
        },
      );
      if (resp.ok) {
        const body = (await resp.json()) as {
          candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
        };
        const text = (body.candidates?.[0]?.content?.parts ?? [])
          .map((p) => (typeof p.text === "string" ? p.text : ""))
          .join("\n")
          .trim();
        if (text) return text;
      }
    } catch {
      // try next model
    }
  }
  return null;
}

function decodeXmlEntities(s: string): string {
  return s
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex: string) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#([0-9]+);/g, (_, dec: string) => String.fromCodePoint(parseInt(dec, 10)))
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

function readU16LE(bytes: Uint8Array, offset: number): number {
  return bytes[offset] | (bytes[offset + 1] << 8);
}

function readU32LE(bytes: Uint8Array, offset: number): number {
  return (
    (bytes[offset]) |
    (bytes[offset + 1] << 8) |
    (bytes[offset + 2] << 16) |
    (bytes[offset + 3] << 24)
  ) >>> 0;
}

async function inflateRaw(compressed: Uint8Array): Promise<Uint8Array> {
  const ds = new DecompressionStream("deflate-raw");
  const writer = ds.writable.getWriter();
  const copy = new Uint8Array(compressed.byteLength);
  copy.set(compressed);
  void writer.write(copy).then(() => writer.close());
  const reader = ds.readable.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) {
      chunks.push(value);
      total += value.byteLength;
      if (total > 16 * 1024 * 1024) {
        await reader.cancel();
        break;
      }
    }
  }
  const out = new Uint8Array(total);
  let pos = 0;
  for (const c of chunks) {
    out.set(c, pos);
    pos += c.byteLength;
  }
  return out;
}

interface ZipEntry {
  name: string;
  data: Uint8Array;
}

async function readZipEntries(
  bytes: Uint8Array,
  filter?: (name: string) => boolean,
  maxEntries = 50,
): Promise<ZipEntry[]> {
  // Locate End of Central Directory (signature 0x06054b50) scanning from end
  const minPos = Math.max(0, bytes.byteLength - 65558);
  let eocd = -1;
  for (let i = bytes.byteLength - 22; i >= minPos; i--) {
    if (
      bytes[i] === 0x50 &&
      bytes[i + 1] === 0x4b &&
      bytes[i + 2] === 0x05 &&
      bytes[i + 3] === 0x06
    ) {
      eocd = i;
      break;
    }
  }
  if (eocd === -1) return [];

  const totalEntries = readU16LE(bytes, eocd + 10);
  const cdOffset = readU32LE(bytes, eocd + 16);
  const decoder = new TextDecoder("utf-8", { fatal: false });
  const results: ZipEntry[] = [];
  let pos = cdOffset;
  let totalUncompressed = 0;

  for (let idx = 0; idx < totalEntries && results.length < maxEntries; idx++) {
    if (pos + 46 > bytes.byteLength || readU32LE(bytes, pos) !== 0x02014b50) break;
    const method = readU16LE(bytes, pos + 10);
    const compSize = readU32LE(bytes, pos + 20);
    const uncompSize = readU32LE(bytes, pos + 24);
    const nameLen = readU16LE(bytes, pos + 28);
    const extraLen = readU16LE(bytes, pos + 30);
    const commentLen = readU16LE(bytes, pos + 32);
    const localHeaderOffset = readU32LE(bytes, pos + 42);
    const name = decoder.decode(bytes.subarray(pos + 46, pos + 46 + nameLen));
    pos += 46 + nameLen + extraLen + commentLen;

    if (name.endsWith("/") || name.includes("..") || name.startsWith("/")) continue;
    if (filter && !filter(name)) continue;
    if (uncompSize > 8 * 1024 * 1024) continue;
    if (totalUncompressed + uncompSize > 16 * 1024 * 1024) break;
    if (localHeaderOffset + 30 > bytes.byteLength || readU32LE(bytes, localHeaderOffset) !== 0x04034b50) continue;

    const lNameLen = readU16LE(bytes, localHeaderOffset + 26);
    const lExtraLen = readU16LE(bytes, localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + lNameLen + lExtraLen;
    if (dataStart + compSize > bytes.byteLength) continue;
    const rawSlice = bytes.subarray(dataStart, dataStart + compSize);

    try {
      let data: Uint8Array;
      if (method === 0) {
        data = rawSlice;
      } else if (method === 8) {
        data = await inflateRaw(rawSlice);
      } else {
        continue;
      }
      totalUncompressed += data.byteLength;
      results.push({ name, data });
    } catch {
      // skip corrupt entry
    }
  }
  return results;
}

function extractXmlTextRuns(xml: string, tagRegex: RegExp): string[] {
  const out: string[] = [];
  let m: RegExpExecArray | null;
  tagRegex.lastIndex = 0;
  while ((m = tagRegex.exec(xml)) !== null) {
    out.push(decodeXmlEntities(m[1]));
  }
  return out;
}

async function extractDocxText(bytes: Uint8Array): Promise<string> {
  const entries = await readZipEntries(
    bytes,
    (n) => n === "word/document.xml" || /^word\/(header|footer)\d*\.xml$/.test(n),
  );
  entries.sort((a, b) => (a.name === "word/document.xml" ? -1 : b.name === "word/document.xml" ? 1 : a.name.localeCompare(b.name)));
  const decoder = new TextDecoder("utf-8", { fatal: false });
  const lines: string[] = [];

  for (const entry of entries) {
    const xml = decoder.decode(entry.data);
    // Split on table rows and paragraphs to preserve readable structure
    const blocks = xml.split(/<\/w:p>|<\/w:tr>/);
    for (const block of blocks) {
      const texts = extractXmlTextRuns(block.replace(/<w:tab\/>/g, "\t").replace(/<w:br[^>]*\/>/g, "\n"), /<w:t[^>]*>([\s\S]*?)<\/w:t>/g);
      const joined = texts.join("").trim();
      if (joined) lines.push(joined);
    }
  }
  return lines.join("\n");
}

async function extractPptxText(bytes: Uint8Array): Promise<string> {
  const entries = await readZipEntries(
    bytes,
    (n) => /^ppt\/slides\/slide\d+\.xml$/.test(n) || /^ppt\/notesSlides\/notesSlide\d+\.xml$/.test(n),
    60,
  );
  const slideNum = (n: string) => Number((n.match(/(\d+)\.xml$/) ?? ["0", "0"])[1]);
  entries.sort((a, b) => {
    const aNote = a.name.includes("notesSlide") ? 1 : 0;
    const bNote = b.name.includes("notesSlide") ? 1 : 0;
    if (aNote !== bNote) return aNote - bNote;
    return slideNum(a.name) - slideNum(b.name);
  });
  const decoder = new TextDecoder("utf-8", { fatal: false });
  const sections: string[] = [];

  for (const entry of entries) {
    const xml = decoder.decode(entry.data);
    const texts = extractXmlTextRuns(xml, /<a:t>([\s\S]*?)<\/a:t>/g)
      .map((t) => t.trim())
      .filter(Boolean);
    if (texts.length > 0) {
      const label = entry.name.includes("notesSlide")
        ? `[Slide ${slideNum(entry.name)} Notes]`
        : `[Slide ${slideNum(entry.name)}]`;
      sections.push(`${label}\n${texts.join("\n")}`);
    }
  }
  return sections.join("\n\n");
}

async function extractXlsxText(bytes: Uint8Array): Promise<string> {
  const entries = await readZipEntries(
    bytes,
    (n) => n === "xl/workbook.xml" || n === "xl/sharedStrings.xml" || /^xl\/worksheets\/sheet\d+\.xml$/.test(n),
    30,
  );
  const decoder = new TextDecoder("utf-8", { fatal: false });
  const byName = new Map(entries.map((e) => [e.name, decoder.decode(e.data)]));

  const sharedStrings: string[] = [];
  const ssXml = byName.get("xl/sharedStrings.xml") ?? "";
  if (ssXml) {
    const siMatches = ssXml.split(/<\/si>/);
    for (const si of siMatches) {
      const runs = extractXmlTextRuns(si, /<t[^>]*>([\s\S]*?)<\/t>/g);
      if (runs.length > 0) sharedStrings.push(runs.join(""));
    }
  }

  const sheetTitles: string[] = [];
  const wbXml = byName.get("xl/workbook.xml") ?? "";
  if (wbXml) {
    const re = /<sheet[^>]*name="([^"]+)"/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(wbXml)) !== null) {
      sheetTitles.push(decodeXmlEntities(m[1]));
    }
  }

  const sheetNames = Array.from(byName.keys())
    .filter((n) => /^xl\/worksheets\/sheet\d+\.xml$/.test(n))
    .sort((a, b) => Number((a.match(/(\d+)\.xml$/) ?? ["0", "0"])[1]) - Number((b.match(/(\d+)\.xml$/) ?? ["0", "0"])[1]));

  const sections: string[] = [];
  for (let i = 0; i < sheetNames.length; i++) {
    const xml = byName.get(sheetNames[i]) ?? "";
    const title = sheetTitles[i] ?? `Sheet ${i + 1}`;
    const rows: string[] = [];
    const rowRe = /<row[^>]*>([\s\S]*?)<\/row>/g;
    let rm: RegExpExecArray | null;
    while ((rm = rowRe.exec(xml)) !== null && rows.length < 400) {
      const vals: string[] = [];
      const cellRe = /<c([^>]*)>([\s\S]*?)<\/c>/g;
      let cm: RegExpExecArray | null;
      while ((cm = cellRe.exec(rm[1])) !== null) {
        const attrs = cm[1];
        const body = cm[2];
        const isShared = /t="s"/.test(attrs);
        const vMatch = body.match(/<v>([\s\S]*?)<\/v>/);
        const tMatch = body.match(/<t[^>]*>([\s\S]*?)<\/t>/);
        if (vMatch) {
          if (isShared) {
            const idx = Number(vMatch[1]);
            vals.push((sharedStrings[idx] ?? vMatch[1]).trim());
          } else {
            vals.push(decodeXmlEntities(vMatch[1]).trim());
          }
        } else if (tMatch) {
          vals.push(decodeXmlEntities(tMatch[1]).trim());
        }
      }
      if (vals.some(Boolean)) rows.push(vals.join(" | "));
    }
    if (rows.length > 0) sections.push(`[Sheet: ${title}]\n${rows.join("\n")}`);
  }
  return sections.join("\n\n");
}

async function extractOdfText(bytes: Uint8Array): Promise<string> {
  const entries = await readZipEntries(bytes, (n) => n === "content.xml", 1);
  if (entries.length === 0) return "";
  const xml = new TextDecoder("utf-8", { fatal: false }).decode(entries[0].data);
  return stripHtmlSimple(xml);
}

async function extractEpubText(bytes: Uint8Array): Promise<string> {
  const entries = await readZipEntries(bytes, (n) => /\.(xhtml|html?)$/i.test(n), 25);
  entries.sort((a, b) => a.name.localeCompare(b.name));
  const decoder = new TextDecoder("utf-8", { fatal: false });
  const chapters: string[] = [];
  for (const e of entries) {
    const text = stripHtmlSimple(decoder.decode(e.data));
    if (text) chapters.push(text);
  }
  return chapters.join("\n\n");
}

function extractRtfText(bytes: Uint8Array): string {
  const raw = new TextDecoder("utf-8", { fatal: false }).decode(bytes);
  return raw
    .replace(/\\par[d]?\b/g, "\n")
    .replace(/\\tab\b/g, "\t")
    .replace(/\\'([0-9a-fA-F]{2})/g, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)))
    .replace(/\\[a-zA-Z]+-?\d* ?/g, "")
    .replace(/[{}]/g, "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .join("\n");
}

async function extractZipArchiveText(bytes: Uint8Array): Promise<string> {
  const entries = await readZipEntries(bytes, undefined, 25);
  if (entries.length === 0) return "";
  const decoder = new TextDecoder("utf-8", { fatal: false });
  const sections: string[] = [`[ZIP Archive Contents (${entries.length} files): ${entries.map((e) => e.name).join(", ")}]`];
  for (const e of entries) {
    if (isTextLikeFile(e.name, "")) {
      const text = decoder.decode(e.data).slice(0, 4000).trim();
      if (text) sections.push(`--- ${e.name} ---\n${text}`);
    }
  }
  return sections.join("\n\n");
}

async function extractSlackFileContent(
  bytes: Uint8Array,
  filename: string,
  mimetype: string,
  filetype: string,
): Promise<{ text: string; method: string }> {
  const mt = (mimetype || "").toLowerCase();
  const ft = (filetype || "").toLowerCase();
  const lower = filename.toLowerCase();

  if (isTextLikeFile(filename, mt)) {
    let raw = new TextDecoder("utf-8", { fatal: false }).decode(bytes);
    if (mt.includes("html") || /\.(html?|xhtml)$/i.test(filename) || ft === "quip" || ft === "canvas") {
      raw = stripHtmlSimple(raw);
      return { text: raw.slice(0, MAX_SLACK_EXTRACTED_CHARS), method: "html-text" };
    }
    return { text: raw.slice(0, MAX_SLACK_EXTRACTED_CHARS), method: "text" };
  }

  // Office Open XML (.docx, .xlsx, .pptx)
  if (lower.endsWith(".docx") || ft === "docx" || mt.includes("wordprocessingml.document")) {
    const text = await extractDocxText(bytes);
    if (text.trim()) return { text: text.slice(0, MAX_SLACK_EXTRACTED_CHARS), method: "docx-ooxml" };
  }
  if (lower.endsWith(".xlsx") || ft === "xlsx" || mt.includes("spreadsheetml.sheet")) {
    const text = await extractXlsxText(bytes);
    if (text.trim()) return { text: text.slice(0, MAX_SLACK_EXTRACTED_CHARS), method: "xlsx-ooxml" };
  }
  if (lower.endsWith(".pptx") || ft === "pptx" || mt.includes("presentationml.presentation")) {
    const text = await extractPptxText(bytes);
    if (text.trim()) return { text: text.slice(0, MAX_SLACK_EXTRACTED_CHARS), method: "pptx-ooxml" };
  }

  // OpenDocument (.odt, .ods, .odp)
  if (/\.(odt|ods|odp)$/i.test(lower) || mt.startsWith("application/vnd.oasis.opendocument.")) {
    const text = await extractOdfText(bytes);
    if (text.trim()) return { text: text.slice(0, MAX_SLACK_EXTRACTED_CHARS), method: "odf-xml" };
  }

  // EPUB
  if (lower.endsWith(".epub") || mt === "application/epub+zip") {
    const text = await extractEpubText(bytes);
    if (text.trim()) return { text: text.slice(0, MAX_SLACK_EXTRACTED_CHARS), method: "epub" };
  }

  // RTF
  if (lower.endsWith(".rtf") || ft === "rtf" || mt === "application/rtf" || mt === "text/rtf") {
    const text = extractRtfText(bytes);
    if (text.trim()) return { text: text.slice(0, MAX_SLACK_EXTRACTED_CHARS), method: "rtf" };
  }

  // ZIP archives
  if (lower.endsWith(".zip") || ft === "zip" || mt === "application/zip" || mt === "application/x-zip-compressed") {
    const text = await extractZipArchiveText(bytes);
    if (text.trim()) return { text: text.slice(0, MAX_SLACK_EXTRACTED_CHARS), method: "zip-archive" };
  }

  // Gemini multimodal handles PDF, images, audio, video
  const geminiMime =
    mt ||
    (ft === "pdf"
      ? "application/pdf"
      : "application/octet-stream");
  if (
    geminiMime === "application/pdf" ||
    geminiMime.startsWith("image/") ||
    geminiMime.startsWith("audio/") ||
    geminiMime.startsWith("video/")
  ) {
    const extracted = await extractSlackFileWithGemini(bytes, filename, geminiMime);
    if (extracted) {
      return { text: extracted.slice(0, MAX_SLACK_EXTRACTED_CHARS), method: `gemini-${geminiMime.split("/")[0]}` };
    }
  }

  return { text: "", method: "metadata-only" };
}

async function syncSlackFiles(
  ctx: ActionCtx,
  organizationId: string,
  slackToken: string,
  teamName: string,
  channelNames: Map<string, string>,
): Promise<{ indexed: number; error: string | null; lines: string[] }> {
  const filesResp = await fetch("https://slack.com/api/files.list?count=50", {
    headers: { Authorization: `Bearer ${slackToken}` },
  });
  const filesData = (await filesResp.json().catch(() => ({}))) as Record<string, unknown>;
  if (!filesResp.ok || filesData.ok !== true) {
    return {
      indexed: 0,
      error: typeof filesData.error === "string" ? filesData.error : `http_${filesResp.status}`,
      lines: [],
    };
  }

  const rawFiles = Array.isArray(filesData.files)
    ? filesData.files.filter((f): f is Record<string, unknown> => Boolean(f && typeof f === "object"))
    : [];

  let indexed = 0;
  const lines: string[] = [];

  for (const f of rawFiles.slice(0, 20)) {
    const fileId = typeof f.id === "string" ? f.id : "";
    const filename = typeof f.name === "string" ? f.name : typeof f.title === "string" ? f.title : "slack-file";
    const title = typeof f.title === "string" ? f.title : filename;
    const mimetype = typeof f.mimetype === "string" ? f.mimetype : "";
    const filetype = typeof f.filetype === "string" ? f.filetype : "";
    const mode = typeof f.mode === "string" ? f.mode : "";
    const size = typeof f.size === "number" ? f.size : 0;
    const permalink = typeof f.permalink === "string" ? f.permalink : "";
    const downloadUrl =
      typeof f.url_private_download === "string"
        ? f.url_private_download
        : typeof f.url_private === "string"
          ? f.url_private
          : "";
    const preview =
      typeof f.plain_text === "string"
        ? f.plain_text
        : typeof f.preview === "string"
          ? f.preview
          : typeof f.preview_plain_text === "string"
            ? f.preview_plain_text
            : "";

    const chList = Array.isArray(f.channels)
      ? f.channels
      : Array.isArray(f.groups)
        ? f.groups
        : Array.isArray(f.ims)
          ? f.ims
          : [];
    const chId = typeof chList[0] === "string" ? chList[0] : "shared";
    const chName = channelNames.get(chId) ?? chId;

    let extractedText = "";
    let method = "metadata-only";
    let dlError: string | null = null;

    if (mode === "external") {
      method = "external-link";
      extractedText = preview.trim();
    } else if (downloadUrl) {
      const dl = await downloadSlackFile(downloadUrl, slackToken);
      dlError = dl.error;
      if (dl.bytes) {
        const res = await extractSlackFileContent(dl.bytes, filename, mimetype, filetype);
        extractedText = res.text;
        method = res.method;
      }
    } else if (preview) {
      extractedText = preview.trim();
      method = "slack-preview";
    }

    if (!extractedText && preview) {
      extractedText = preview.trim();
      method = `${method}+preview`;
    }

    const header = [
      `Slack File Shared in #${chName}`,
      `Filename: ${filename}`,
      `Title: ${title}`,
      `Type: ${mimetype || filetype || "unknown"} (${size} bytes)`,
      `Extraction Method: ${method}`,
      permalink ? `Slack Link: ${permalink}` : "",
      dlError ? `Download Note: ${dlError}` : "",
    ]
      .filter(Boolean)
      .join("\n");

    const body =
      extractedText.trim() ||
      "Binary or non-text file shared in Slack. File metadata is indexed above; no extractable text content was produced.";

    const tags = ["slack", "slack-file", chName];
    if (filetype) tags.push(filetype.toLowerCase());

    await indexDocument(ctx, {
      organizationId,
      externalId: `slack:file:${fileId || filename}`,
      source: "Slack",
      type: "slack_file",
      title: `Slack #${chName}: ${title}`.slice(0, 200),
      content: `${header}\n\n---\n\n${body}`.slice(0, MAX_SLACK_EXTRACTED_CHARS),
      author: typeof f.user === "string" ? f.user : teamName,
      owner: teamName,
      tags: Array.from(new Set(tags)),
    });

    indexed += 1;
    lines.push(`- ${filename} (${method}, #${chName})`);
  }

  return { indexed, error: null, lines };
}

  const channelNamesMap = new Map<string, string>();
  for (const ch of channels) {
    const id = typeof ch.id === "string" ? ch.id : "";
    const name = typeof ch.name === "string" ? ch.name : id;
    if (id) channelNamesMap.set(id, name);
  }
  const fileSync = await syncSlackFiles(ctx, organizationId, conn.accessToken, teamName, channelNamesMap);

  const slackSummary = [
    `Connected Slack Workspace: ${teamName}`,
    `Channels Found: ${channels.length}`,
    `Recent Messages Indexed: ${totalMessages}`,
    `Files Indexed: ${fileSync.indexed}`,
    fileSync.error ? `Files Sync Note: ${fileSync.error}` : "",
    `Last Synced At: ${new Date().toISOString()}`,
    "",
    "Channels:",
    channelSummaryLines.length > 0 ? channelSummaryLines.join("\n") : "(No accessible channels found — invite the Slack app to channels.)",
    "",
    "Shared Files:",
    fileSync.lines.length > 0 ? fileSync.lines.join("\n") : "(No accessible files found.)",
  ]
    .filter((line, idx, arr) => !(line === "" && arr[idx - 1] === ""))
    .join("\n");

  await indexDocument(ctx, {
    organizationId,
    externalId: "slack:workspace-summary",
    source: "Slack",
    type: "integration_summary",
    title: `Connected Slack Workspace Summary (${teamName})`,
    content: slackSummary,
    author: teamName,
    owner: teamName,
    tags: ["slack", "summary"],
  });

  await ctx.runMutation(internal.integrations.touchLastSync, {
    organizationId,
    provider: "slack",
    accountName: teamName,
    eventsIngested: totalMessages,
  });

  return {
    ok: true,
    accountName: teamName,
    message: `Synced ${channels.length} Slack channel${channels.length === 1 ? "" : "s"} (${totalMessages} messages, ${fileSync.indexed} file${fileSync.indexed === 1 ? "" : "s"}) from ${teamName}.${fileSync.error ? ` (files note: ${fileSync.error})` : ""}`,
  };
}

export const syncProviderInternal = internalAction({
  args: {
    organizationId: v.string(),
    provider: v.union(v.literal("slack"), v.literal("github")),
  },
  returns: v.null(),
  handler: async (ctx, args): Promise<null> => {
    await runProviderSync(ctx, args.organizationId, args.provider);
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
    return await runProviderSync(ctx, args.organizationId, args.provider);
  },
});
