import { httpRouter } from "convex/server";
import { httpAction } from "./_generated/server";
import { api, internal } from "./_generated/api";
import { authComponent, createAuth } from "./auth";
import { encryptSecret } from "./lib/crypto";
import { getOptionalIdentity } from "./lib/identity";

const http = httpRouter();

authComponent.registerRoutes(http, createAuth, { cors: true });

function getFrontendBaseUrl(): string {
  return (process.env.SITE_URL ?? "http://localhost:5173").replace(/\/$/, "");
}

function getConvexSiteBaseUrl(): string {
  return (process.env.CONVEX_SITE_URL ?? "").replace(/\/$/, "");
}

function redirectToIntegrations(params: Record<string, string>): Response {
  const qs = new URLSearchParams(params).toString();
  const location = `${getFrontendBaseUrl()}/?${qs}#integrations`;
  return new Response(null, {
    status: 302,
    headers: { Location: location },
  });
}

http.route({
  path: "/integrations/slack/callback",
  method: "GET",
  handler: httpAction(async (ctx, request) => {
    const url = new URL(request.url);
    const oauthError = url.searchParams.get("error");
    if (oauthError) {
      return redirectToIntegrations({ oauth_error: `slack:${oauthError}` });
    }

    const code = url.searchParams.get("code");
    const state = url.searchParams.get("state");
    if (!code || !state) {
      return redirectToIntegrations({ oauth_error: "slack:missing_code_or_state" });
    }

    const stateRecord: { organizationId: string; userId: string } | null = await ctx.runMutation(
      internal.integrations.consumeOAuthState,
      { state, provider: "slack" },
    );
    if (!stateRecord) {
      return redirectToIntegrations({ oauth_error: "slack:invalid_or_expired_state" });
    }

    const clientId = process.env.SLACK_CLIENT_ID;
    const clientSecret = process.env.SLACK_CLIENT_SECRET;
    if (!clientId || !clientSecret) {
      return redirectToIntegrations({ oauth_error: "slack:missing_env_credentials" });
    }

    const redirectUri = `${getConvexSiteBaseUrl()}/integrations/slack/callback`;
    const body = new URLSearchParams({
      client_id: clientId,
      client_secret: clientSecret,
      code,
      redirect_uri: redirectUri,
    });

    const tokenResp = await fetch("https://slack.com/api/oauth.v2.access", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: body.toString(),
    });
    const raw = (await tokenResp.json().catch(() => ({}))) as unknown;
    const data = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};

    if (!tokenResp.ok || data.ok !== true) {
      const errCode = typeof data.error === "string" ? data.error : `http_${tokenResp.status}`;
      return redirectToIntegrations({ oauth_error: `slack:${errCode}` });
    }

    // Require the individual user's OAuth token (`authed_user.access_token`) so Slack queries
    // respect THIS user's channel/DM/file permissions instead of a shared bot token.
    const authedUser =
      data.authed_user && typeof data.authed_user === "object"
        ? (data.authed_user as Record<string, unknown>)
        : {};
    const userAccessToken =
      typeof authedUser.access_token === "string" ? authedUser.access_token : "";
    if (!userAccessToken) {
      return redirectToIntegrations({ oauth_error: "slack:missing_user_token" });
    }

    let encryptedAccessToken: string;
    let encryptedRefreshToken: string | undefined;
    try {
      encryptedAccessToken = await encryptSecret(userAccessToken);
      if (typeof authedUser.refresh_token === "string" && authedUser.refresh_token.length > 0) {
        encryptedRefreshToken = await encryptSecret(authedUser.refresh_token);
      }
    } catch {
      return redirectToIntegrations({ oauth_error: "slack:missing_encryption_key" });
    }

    const team =
      data.team && typeof data.team === "object" ? (data.team as Record<string, unknown>) : {};
    const teamId = typeof team.id === "string" ? team.id : undefined;
    const teamName = typeof team.name === "string" ? team.name : "Slack Workspace";
    const slackUserId = typeof authedUser.id === "string" ? authedUser.id : undefined;
    const scopes =
      typeof authedUser.scope === "string"
        ? authedUser.scope
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean)
        : undefined;

    await ctx.runMutation(internal.integrations.upsertUserConnection, {
      userId: stateRecord.userId,
      organizationId: stateRecord.organizationId,
      provider: "slack",
      accountId: slackUserId,
      accountName: slackUserId ? `${slackUserId} (${teamName})` : teamName,
      workspaceId: teamId,
      encryptedAccessToken,
      encryptedRefreshToken,
      scopes,
    });
    await ctx.scheduler.runAfter(0, internal.integrations.syncProviderInternal, {
      organizationId: stateRecord.organizationId,
      userId: stateRecord.userId,
      provider: "slack",
    });

    return redirectToIntegrations({ connected: "slack" });
  }),
});

http.route({
  path: "/integrations/github/callback",
  method: "GET",
  handler: httpAction(async (ctx, request) => {
    const url = new URL(request.url);
    const oauthError = url.searchParams.get("error");
    if (oauthError) {
      return redirectToIntegrations({ oauth_error: `github:${oauthError}` });
    }

    const code = url.searchParams.get("code");
    const state = url.searchParams.get("state");
    if (!code || !state) {
      return redirectToIntegrations({ oauth_error: "github:missing_code_or_state" });
    }

    const stateRecord: { organizationId: string; userId: string } | null = await ctx.runMutation(
      internal.integrations.consumeOAuthState,
      { state, provider: "github" },
    );
    if (!stateRecord) {
      return redirectToIntegrations({ oauth_error: "github:invalid_or_expired_state" });
    }

    const clientId = process.env.GITHUB_CLIENT_ID;
    const clientSecret = process.env.GITHUB_CLIENT_SECRET;
    if (!clientId || !clientSecret) {
      return redirectToIntegrations({ oauth_error: "github:missing_env_credentials" });
    }

    const redirectUri = `${getConvexSiteBaseUrl()}/integrations/github/callback`;
    const tokenResp = await fetch("https://github.com/login/oauth/access_token", {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        client_id: clientId,
        client_secret: clientSecret,
        code,
        redirect_uri: redirectUri,
      }),
    });
    const raw = (await tokenResp.json().catch(() => ({}))) as unknown;
    const data = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};

    if (!tokenResp.ok || typeof data.access_token !== "string") {
      const errCode = typeof data.error === "string" ? data.error : `http_${tokenResp.status}`;
      return redirectToIntegrations({ oauth_error: `github:${errCode}` });
    }

    let encryptedAccessToken: string;
    let encryptedRefreshToken: string | undefined;
    try {
      encryptedAccessToken = await encryptSecret(data.access_token);
      if (typeof data.refresh_token === "string" && data.refresh_token.length > 0) {
        encryptedRefreshToken = await encryptSecret(data.refresh_token);
      }
    } catch {
      return redirectToIntegrations({ oauth_error: "github:missing_encryption_key" });
    }

    const userResp = await fetch("https://api.github.com/user", {
      headers: {
        Authorization: `Bearer ${data.access_token}`,
        Accept: "application/vnd.github+json",
        "User-Agent": "CompanyBrain-OS",
      },
    });
    const userRaw = (await userResp.json().catch(() => ({}))) as unknown;
    const userData =
      userRaw && typeof userRaw === "object" ? (userRaw as Record<string, unknown>) : {};

    const accountId =
      typeof userData.id === "number" || typeof userData.id === "string"
        ? String(userData.id)
        : undefined;
    const accountName =
      typeof userData.login === "string" ? `github.com/${userData.login}` : undefined;
    const scopes =
      typeof data.scope === "string"
        ? data.scope
            .split(/[,\s]+/)
            .map((s) => s.trim())
            .filter(Boolean)
        : undefined;

    await ctx.runMutation(internal.integrations.upsertUserConnection, {
      userId: stateRecord.userId,
      organizationId: stateRecord.organizationId,
      provider: "github",
      accountId,
      accountName,
      encryptedAccessToken,
      encryptedRefreshToken,
      scopes,
    });
    await ctx.scheduler.runAfter(0, internal.integrations.syncProviderInternal, {
      organizationId: stateRecord.organizationId,
      userId: stateRecord.userId,
      provider: "github",
    });

    return redirectToIntegrations({ connected: "github" });
  }),
});

/**
 * Authenticated MCP retrieval bridge called by the Cloudflare Worker.
 * The Worker forwards the verified OAuth 2.1 Bearer JWT so Convex enforces
 * `ctx.auth.getUserIdentity()` directly without shared secrets.
 */
http.route({
  path: "/mcp/find-decision",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const user = await getOptionalIdentity(ctx);
    if (!user) {
      return Response.json({ error: "Unauthorized" }, { status: 401 });
    }

    const raw = (await request.json().catch(() => null)) as unknown;
    if (!raw || typeof raw !== "object") {
      return Response.json({ error: "Invalid JSON payload" }, { status: 400 });
    }
    const body = raw as Record<string, unknown>;
    const topic = typeof body.topic === "string" ? body.topic.trim() : "";
    if (!topic || topic.length > 300) {
      return Response.json(
        { error: "Field 'topic' must be a non-empty string (<= 300 chars)." },
        { status: 400 },
      );
    }
    const topK =
      typeof body.topK === "number" && Number.isInteger(body.topK)
        ? Math.max(1, Math.min(body.topK, 12))
        : undefined;
    const organizationId =
      typeof body.organizationId === "string" && body.organizationId.trim()
        ? body.organizationId.trim()
        : undefined;
    const repo =
      typeof body.repo === "string" && body.repo.trim() ? body.repo.trim() : undefined;
    if (repo && !/^[^/\s]+\/[^/\s]+$/.test(repo)) {
      return Response.json(
        { error: "Field 'repo' must match 'owner/repo'." },
        { status: 400 },
      );
    }

    const result = await ctx.runAction(internal.retrieval.findDecision, {
      userId: user.userId,
      organizationId,
      topic,
      repo,
      topK,
    });

    return Response.json(
      {
        topic: result.topic,
        summary: result.summary,
        confidence: result.confidence,
        decisions: result.decisions,
        connectedSources: result.connectedSources,
        warnings: result.warnings,
      },
      { status: 200 },
    );
  }),
});

http.route({
  path: "/mcp/explain-why",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const user = await getOptionalIdentity(ctx);
    if (!user) {
      return Response.json({ error: "Unauthorized" }, { status: 401 });
    }

    const raw = (await request.json().catch(() => null)) as unknown;
    if (!raw || typeof raw !== "object") {
      return Response.json({ error: "Invalid JSON payload" }, { status: 400 });
    }
    const body = raw as Record<string, unknown>;
    const repo = typeof body.repo === "string" ? body.repo.trim() : "";
    const file = typeof body.file === "string" ? body.file.trim() : "";
    const line = typeof body.line === "number" ? body.line : NaN;

    if (!/^[^/\s]+\/[^/\s]+$/.test(repo)) {
      return Response.json({ error: "Field 'repo' must match 'owner/repo'." }, { status: 400 });
    }
    if (!file || file.length > 500) {
      return Response.json(
        { error: "Field 'file' must be a non-empty string (<= 500 chars)." },
        { status: 400 },
      );
    }
    if (!Number.isInteger(line) || line < 1) {
      return Response.json({ error: "Field 'line' must be a positive integer." }, { status: 400 });
    }
    const organizationId =
      typeof body.organizationId === "string" && body.organizationId.trim()
        ? body.organizationId.trim()
        : undefined;

    const result = await ctx.runAction(internal.retrieval.explainWhy, {
      userId: user.userId,
      organizationId,
      repo,
      file,
      line,
    });

    return Response.json(result, { status: 200 });
  }),
});

for (const provider of ["slack", "github", "jira", "notion", "teams", "gmail"]) {
  http.route({
    path: `/webhooks/${provider}`,
    method: "POST",
    handler: httpAction(async (ctx, request) => {
      const raw = (await request.json().catch(() => null)) as unknown;
      if (!raw || typeof raw !== "object") {
        return new Response(JSON.stringify({ error: "Invalid JSON payload" }), {
          status: 400,
          headers: { "Content-Type": "application/json" },
        });
      }
      const payload = raw as Record<string, unknown>;

      // Handle Slack Event Subscriptions URL verification handshake
      if (
        provider === "slack" &&
        payload.type === "url_verification" &&
        typeof payload.challenge === "string"
      ) {
        return new Response(JSON.stringify({ challenge: payload.challenge }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }

      // Slack runs in live-only mode by default so message content is not stored or
      // retained after channel access is revoked. Set ENABLE_SLACK_WEBHOOK_STORAGE=true
      // only for explicit compliance-approved ingestion.
      if (provider === "slack" && process.env.ENABLE_SLACK_WEBHOOK_STORAGE !== "true") {
        return new Response(JSON.stringify({ ok: true, skipped: "slack_live_only_mode" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }

      const orgId = request.headers.get("x-organization-id") ?? "org-default";
      const slackEvent =
        provider === "slack" && payload.event && typeof payload.event === "object"
          ? (payload.event as Record<string, unknown>)
          : null;

      const externalId =
        request.headers.get("x-github-delivery") ??
        (typeof payload.event_id === "string" ? payload.event_id : undefined) ??
        (typeof payload.id === "string" ? payload.id : undefined);

      const idempotencyKey = externalId ? `${provider}:${externalId}` : `${provider}:${Date.now()}`;
      const res = await ctx.runMutation(api.ingestion.ingestCanonicalEvent, {
        organizationId: orgId,
        provider,
        eventType: String(slackEvent?.type ?? payload.type ?? payload.webhookEvent ?? "event.received"),
        externalEventId: externalId,
        idempotencyKey,
        actorId: String(slackEvent?.user ?? payload.user ?? "webhook"),
        actorName: String(payload.author ?? slackEvent?.user ?? provider),
        title: String(payload.title ?? payload.subject ?? `${provider} event`),
        content: String(slackEvent?.text ?? payload.text ?? payload.body ?? JSON.stringify(payload)),
        payloadJson: JSON.stringify(payload),
        correlationId: `corr-${provider}-${Date.now()}`,
      });

      if (res.isNew) {
        await ctx.runMutation(internal.integrations.recordWebhookEvent, {
          organizationId: orgId,
          provider,
        });
      }

      return new Response(JSON.stringify(res), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }),
  });
}

export default http;
