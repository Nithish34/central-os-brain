import { v } from "convex/values";
import { mutation } from "./_generated/server";

export const seedDemoData = mutation({
  args: { organizationId: v.string() },
  handler: async (ctx, args) => {
    const existing = await ctx.db
      .query("conflicts")
      .withIndex("by_org_status", (q) => q.eq("organizationId", args.organizationId))
      .first();
    if (existing) {
      return { seeded: false, reason: "already_seeded" };
    }

    const now = Date.now();
    const docId = await ctx.db.insert("documents", {
      organizationId: args.organizationId,
      source: "Notion",
      type: "official_document",
      title: "Payment Service Architecture",
      content: "The Payment Service authenticates internal service calls using signed JWT tokens.",
      author: "Arun Kumar",
      owner: "Platform Engineering",
      authorityScore: 0.86,
      freshnessScore: 0.55,
      status: "stale",
      tags: ["payments", "authentication", "jwt"],
      chunkCount: 1,
      updatedAt: now,
    });

    const evtSlack = await ctx.db.insert("companyEvents", {
      organizationId: args.organizationId,
      source: "Slack",
      type: "engineering_decision",
      title: "Engineering huddle: OAuth2 migration confirmed",
      content: "All Payment Service internal calls move from JWT to OAuth2 client credentials.",
      author: "Priya Raman",
      owner: "Platform Engineering",
      authorityScore: 0.92,
      freshnessScore: 0.98,
      pipelineStage: "processed",
      occurredAt: now,
    });

    const evtGh = await ctx.db.insert("companyEvents", {
      organizationId: args.organizationId,
      source: "GitHub",
      type: "pull_request",
      title: "PR #482: Add OAuth2 middleware to payment-service",
      content: "Merged OAuth2 client credential validation middleware for payment-service.",
      author: "Sanjay P",
      owner: "Platform Engineering",
      authorityScore: 0.94,
      freshnessScore: 0.99,
      pipelineStage: "processed",
      occurredAt: now,
    });

    await ctx.db.insert("conflicts", {
      organizationId: args.organizationId,
      dedupHash: `${args.organizationId}:demo-auth-method`,
      title: "Payment authentication method mismatch",
      description: "Official architecture doc still specifies JWT while Slack & GitHub moved to OAuth2.",
      severity: "critical",
      status: "open",
      documentId: docId,
      evidenceEventIds: [evtSlack, evtGh],
      oldClaim: "Payment Service authenticates internal service calls using signed JWT tokens.",
      newClaim: "Payment Service internal calls now use OAuth2 client credentials.",
      recommendedUpdate: "Update Payment Service Architecture to require OAuth2 client credentials for internal calls.",
      businessImpact: "Engineers may build against deprecated JWT authentication.",
      owner: "Platform Engineering",
      contradictionScore: 0.94,
      riskLevel: "HIGH",
      updatedAt: now,
    });

    return { seeded: true };
  },
});
