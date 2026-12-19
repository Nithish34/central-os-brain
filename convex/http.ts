import { httpRouter } from "convex/server";
import { httpAction } from "./_generated/server";
import { api, internal } from "./_generated/api";
import { authComponent, createAuth } from "./auth";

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

    const stateRecord: { organizationId: string } | null = await ctx.runMutation(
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

    if (!tokenResp.ok || data.ok !== true || typeof data.access_token !== "string") {
      const errCode = typeof data.error === "string" ? data.error : `http_${tokenResp.status}`;
      return redirectToIntegrations({ oauth_error: `slack:${errCode}` });
    }

    const team = data.team && typeof data.team === "object" ? (data.team as Record<string, unknown>) : {};
    await ctx.runMutation(internal.integrations.upsertConnection, {
      organizationId: stateRecord.organizationId,
      provider: "slack",
      accountId: typeof team.id === "string" ? team.id : undefined,
      accountName: typeof team.name === "string" ? team.name : undefined,
      accessToken: data.access_token,
    });
    await ctx.scheduler.runAfter(0, internal.integrations.syncProviderInternal, {
      organizationId: stateRecord.organizationId,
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

    const stateRecord: { organizationId: string } | null = await ctx.runMutation(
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

    const userResp = await fetch("https://api.github.com/user", {
      headers: {
        Authorization: `Bearer ${data.access_token}`,
        Accept: "application/vnd.github+json",
        "User-Agent": "CompanyBrain-OS",
      },
    });
    const userRaw = (await userResp.json().catch(() => ({}))) as unknown;
    const userData = userRaw && typeof userRaw === "object" ? (userRaw as Record<string, unknown>) : {};

    const accountId =
      typeof userData.id === "number" || typeof userData.id === "string"
        ? String(userData.id)
        : undefined;
    const accountName =
      typeof userData.login === "string" ? `github.com/${userData.login}` : undefined;

    await ctx.runMutation(internal.integrations.upsertConnection, {
      organizationId: stateRecord.organizationId,
      provider: "github",
      accountId,
      accountName,
      accessToken: data.access_token,
    });
    await ctx.scheduler.runAfter(0, internal.integrations.syncProviderInternal, {
      organizationId: stateRecord.organizationId,
      provider: "github",
    });

    return redirectToIntegrations({ connected: "github" });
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
