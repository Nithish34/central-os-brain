import { v } from "convex/values";
import { internalAction, mutation } from "./_generated/server";
import { internal } from "./_generated/api";
import { captureServerEvent } from "./lib/posthog";
import { uploadDocumentArtifact } from "./lib/supabaseStorage";

export const approveConflict = mutation({
  args: {
    conflictId: v.id("conflicts"),
    actor: v.string(),
    reason: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const conflict = await ctx.db.get(args.conflictId);
    if (!conflict) throw new Error("Conflict not found");
    if (conflict.status === "approved") {
      return { status: "already_approved", conflictId: conflict._id };
    }

    const now = Date.now();
    await ctx.db.patch(conflict._id, {
      status: "approved",
      resolvedBy: args.actor,
      resolvedAt: now,
      updatedAt: now,
    });

    if (conflict.documentId) {
      await ctx.db.patch(conflict.documentId, {
        content: conflict.recommendedUpdate,
        freshnessScore: 0.98,
        status: "healthy",
        updatedAt: now,
      });
    }

    await ctx.db.insert("auditLogs", {
      organizationId: conflict.organizationId,
      target: conflict._id,
      actor: args.actor,
      action: "approved",
      title: conflict.title,
      reason: args.reason,
      riskLevel: conflict.riskLevel,
      createdAt: now,
    });

    await ctx.scheduler.runAfter(0, internal.execution.dispatchExternalWorkflows, {
      conflictId: conflict._id,
      organizationId: conflict.organizationId,
      title: conflict.title,
      owner: conflict.owner,
      recommendedUpdate: conflict.recommendedUpdate,
      actor: args.actor,
    });

    return { status: "approved", conflictId: conflict._id };
  },
});

export const recordWorkflowAction = mutation({
  args: {
    organizationId: v.string(),
    conflictId: v.id("conflicts"),
    tool: v.string(),
    title: v.string(),
    description: v.string(),
    externalUrl: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    return await ctx.db.insert("workflowActions", {
      ...args,
      status: "completed",
      createdAt: Date.now(),
    });
  },
});

export const dispatchExternalWorkflows = internalAction({
  args: {
    conflictId: v.id("conflicts"),
    organizationId: v.string(),
    title: v.string(),
    owner: v.string(),
    recommendedUpdate: v.string(),
    actor: v.string(),
  },
  handler: async (ctx, args) => {
    const auditPath = await uploadDocumentArtifact(
      "audit-exports",
      `${args.organizationId}/approval-${args.conflictId}.json`,
      JSON.stringify({ ...args, approvedAt: new Date().toISOString() }, null, 2),
      "application/json",
    );

    await captureServerEvent(args.actor, "conflict_approved", {
      organization_id: args.organizationId,
      conflict_id: args.conflictId,
      title: args.title,
      audit_export_path: auditPath,
      source: "convex_server",
    });
  },
});

export const rejectConflict = mutation({
  args: {
    conflictId: v.id("conflicts"),
    actor: v.string(),
    reason: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const conflict = await ctx.db.get(args.conflictId);
    if (!conflict) throw new Error("Conflict not found");
    const now = Date.now();
    await ctx.db.patch(conflict._id, {
      status: "rejected",
      resolvedBy: args.actor,
      resolvedAt: now,
      updatedAt: now,
    });
    await ctx.db.insert("auditLogs", {
      organizationId: conflict.organizationId,
      target: conflict._id,
      actor: args.actor,
      action: "rejected",
      title: conflict.title,
      reason: args.reason,
      riskLevel: conflict.riskLevel,
      createdAt: now,
    });
    return { status: "rejected", conflictId: conflict._id };
  },
});
