import { v } from "convex/values";
import { action, internalMutation, internalQuery, mutation } from "./_generated/server";
import { internal } from "./_generated/api";

const SLACK_SCOPES = [
  "channels:history",
  "channels:read",
  "chat:write",
  "groups:history",
  "groups:read",
  "im:history",
  "mpim:history",
  "users:read",
];

const GITHUB_SCOPES = ["repo", "read:org", "user:email"];

const OAUTH_STATE_TTL_MS = 10 * 60 * 1000;

function getConvexSiteBaseUrl(): string {
  const raw = process.env.CONVEX_SITE_URL ?? "";
  if (!raw) {
    throw new Error("CONVEX_SITE_URL is not configured on the Convex deployment.");
  }
  return raw.replace(/\/$/, "");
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

export const touchLastSync = internalMutation({
  args: {
    organizationId: v.string(),
    provider: v.string(),
    accountName: v.optional(v.string()),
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
    const conn: {
      status: string;
      accessToken: string | null;
      accountId: string | null;
      accountName: string | null;
    } | null = await ctx.runQuery(internal.integrations.getConnectionToken, {
      organizationId: args.organizationId,
      provider: args.provider,
    });

    if (!conn || conn.status !== "connected" || !conn.accessToken) {
      return {
        ok: false,
        accountName: null,
        message: `${args.provider} is not connected yet.`,
      };
    }

    if (args.provider === "slack") {
      const resp = await fetch("https://slack.com/api/auth.test", {
        method: "POST",
        headers: { Authorization: `Bearer ${conn.accessToken}` },
      });
      const data = (await resp.json().catch(() => ({}))) as Record<string, unknown>;
      if (!resp.ok || data.ok !== true) {
        return {
          ok: false,
          accountName: conn.accountName,
          message: `Slack auth.test failed: ${String(data.error ?? resp.status)}`,
        };
      }
      const teamName = typeof data.team === "string" ? data.team : conn.accountName ?? undefined;
      await ctx.runMutation(internal.integrations.touchLastSync, {
        organizationId: args.organizationId,
        provider: "slack",
        accountName: teamName,
      });
      return {
        ok: true,
        accountName: teamName ?? null,
        message: `Verified Slack workspace${teamName ? ` (${teamName})` : ""}.`,
      };
    }

    const resp = await fetch("https://api.github.com/user", {
      headers: {
        Authorization: `Bearer ${conn.accessToken}`,
        Accept: "application/vnd.github+json",
        "User-Agent": "CompanyBrain-OS",
      },
    });
    const data = (await resp.json().catch(() => ({}))) as Record<string, unknown>;
    if (!resp.ok || typeof data.login !== "string") {
      return {
        ok: false,
        accountName: conn.accountName,
        message: `GitHub verification failed (HTTP ${resp.status}).`,
      };
    }
    const accountName = `github.com/${data.login}`;
    await ctx.runMutation(internal.integrations.touchLastSync, {
      organizationId: args.organizationId,
      provider: "github",
      accountName,
    });
    return {
      ok: true,
      accountName,
      message: `Verified GitHub account (${accountName}).`,
    };
  },
});
