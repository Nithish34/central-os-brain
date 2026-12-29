import { v } from "convex/values";
import { internalMutation, mutation, query } from "./_generated/server";
import { requireIdentity } from "./lib/identity";

export const listSessions = query({
  args: { organizationId: v.string() },
  handler: async (ctx, args) => {
    const user = await requireIdentity(ctx);
    return await ctx.db
      .query("chatSessions")
      .withIndex("by_org_user", (q) =>
        q.eq("organizationId", args.organizationId).eq("userId", user.userId),
      )
      .order("desc")
      .take(50);
  },
});

export const getSessionMessages = query({
  args: { sessionId: v.id("chatSessions") },
  handler: async (ctx, args) => {
    const user = await requireIdentity(ctx);
    const session = await ctx.db.get(args.sessionId);
    if (!session || session.userId !== user.userId) {
      return [];
    }
    return await ctx.db
      .query("chatMessages")
      .withIndex("by_session", (q) => q.eq("sessionId", args.sessionId))
      .take(200);
  },
});

export const createSession = mutation({
  args: { organizationId: v.string(), title: v.optional(v.string()) },
  handler: async (ctx, args) => {
    const user = await requireIdentity(ctx);
    return await ctx.db.insert("chatSessions", {
      organizationId: args.organizationId,
      userId: user.userId,
      title: args.title ?? "New Conversation",
      updatedAt: Date.now(),
    });
  },
});

export const deleteSession = mutation({
  args: { sessionId: v.id("chatSessions") },
  handler: async (ctx, args) => {
    const user = await requireIdentity(ctx);
    const session = await ctx.db.get(args.sessionId);
    if (!session || session.userId !== user.userId) {
      throw new Error("Session not found or access denied.");
    }
    const msgs = await ctx.db
      .query("chatMessages")
      .withIndex("by_session", (q) => q.eq("sessionId", args.sessionId))
      .take(500);
    for (const m of msgs) {
      await ctx.db.delete(m._id);
    }
    await ctx.db.delete(args.sessionId);
  },
});

export const verifySessionOwner = query({
  args: { sessionId: v.id("chatSessions") },
  returns: v.boolean(),
  handler: async (ctx, args) => {
    const user = await requireIdentity(ctx);
    const session = await ctx.db.get(args.sessionId);
    return Boolean(session && session.userId === user.userId);
  },
});

export const appendExchange = internalMutation({
  args: {
    sessionId: v.id("chatSessions"),
    userMessage: v.string(),
    assistantMessage: v.string(),
    citationsJson: v.string(),
  },
  handler: async (ctx, args) => {
    const now = Date.now();
    await ctx.db.insert("chatMessages", {
      sessionId: args.sessionId,
      role: "user",
      content: args.userMessage,
      createdAt: now,
    });
    await ctx.db.insert("chatMessages", {
      sessionId: args.sessionId,
      role: "assistant",
      content: args.assistantMessage,
      citationsJson: args.citationsJson,
      createdAt: now + 1,
    });
    await ctx.db.patch(args.sessionId, { updatedAt: now + 1 });
  },
});
