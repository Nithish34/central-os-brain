import { v } from "convex/values";
import { mutation, query } from "./_generated/server";

export const listByOrg = query({
  args: {
    organizationId: v.string(),
    status: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    if (args.status) {
      return await ctx.db
        .query("conflicts")
        .withIndex("by_org_status", (q) =>
          q.eq("organizationId", args.organizationId).eq("status", args.status!),
        )
        .collect();
    }
    return await ctx.db
      .query("conflicts")
      .withIndex("by_org_status", (q) => q.eq("organizationId", args.organizationId))
      .collect();
  },
});

export const upsertConflict = mutation({
  args: {
    organizationId: v.string(),
    dedupHash: v.string(),
    title: v.string(),
    description: v.string(),
    severity: v.string(),
    documentId: v.optional(v.id("documents")),
    evidenceEventIds: v.array(v.id("companyEvents")),
    oldClaim: v.string(),
    newClaim: v.string(),
    recommendedUpdate: v.string(),
    businessImpact: v.string(),
    owner: v.string(),
    contradictionScore: v.number(),
    riskLevel: v.string(),
  },
  handler: async (ctx, args) => {
    const existing = await ctx.db
      .query("conflicts")
      .withIndex("by_org_dedup", (q) =>
        q.eq("organizationId", args.organizationId).eq("dedupHash", args.dedupHash),
      )
      .first();

    if (existing) {
      return existing._id;
    }

    return await ctx.db.insert("conflicts", {
      ...args,
      status: "open",
      updatedAt: Date.now(),
    });
  },
});
