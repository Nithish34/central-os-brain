import { v } from "convex/values";
import { query } from "./_generated/server";

export const listAuditLogs = query({
  args: { organizationId: v.string() },
  handler: async (ctx, args) => {
    return await ctx.db
      .query("auditLogs")
      .withIndex("by_org", (q) => q.eq("organizationId", args.organizationId))
      .collect();
  },
});

export const listIntegrations = query({
  args: { organizationId: v.string() },
  handler: async (ctx, args) => {
    return await ctx.db
      .query("integrations")
      .withIndex("by_org_provider", (q) => q.eq("organizationId", args.organizationId))
      .collect();
  },
});

export const listByConflict = query({
  args: { conflictId: v.id("conflicts") },
  handler: async (ctx, args) => {
    return await ctx.db
      .query("workflowActions")
      .withIndex("by_conflict", (q) => q.eq("conflictId", args.conflictId))
      .collect();
  },
});
