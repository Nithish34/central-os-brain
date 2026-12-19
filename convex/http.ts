import { httpRouter } from "convex/server";
import { httpAction } from "./_generated/server";
import { api } from "./_generated/api";
import { authComponent, createAuth } from "./auth";

const http = httpRouter();

authComponent.registerRoutes(http, createAuth, { cors: true });

for (const provider of ["slack", "github", "jira", "notion", "teams", "gmail"]) {
  http.route({
    path: `/webhooks/${provider}`,
    method: "POST",
    handler: httpAction(async (ctx, request) => {
      const payload = (await request.json().catch(() => ({}))) as Record<string, unknown>;
      const orgId = request.headers.get("x-organization-id") ?? "org-default";
      const externalId =
        request.headers.get("x-github-delivery") ??
        (typeof payload.event_id === "string" ? payload.event_id : undefined) ??
        (typeof payload.id === "string" ? payload.id : undefined);

      const idempotencyKey = externalId ? `${provider}:${externalId}` : `${provider}:${Date.now()}`;
      const res = await ctx.runMutation(api.ingestion.ingestCanonicalEvent, {
        organizationId: orgId,
        provider,
        eventType: String(payload.type ?? payload.webhookEvent ?? "event.received"),
        externalEventId: externalId,
        idempotencyKey,
        actorId: String(payload.user ?? "webhook"),
        actorName: String(payload.author ?? provider),
        title: String(payload.title ?? payload.subject ?? `${provider} event`),
        content: String(payload.text ?? payload.body ?? JSON.stringify(payload)),
        payloadJson: JSON.stringify(payload),
        correlationId: `corr-${provider}-${Date.now()}`,
      });

      return new Response(JSON.stringify(res), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }),
  });
}

export default http;
