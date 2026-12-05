import { v } from "convex/values";
import { internalAction, internalMutation, mutation } from "./_generated/server";
import { internal } from "./_generated/api";
import { embedTextGemini } from "./lib/gemini";
import { uploadDocumentArtifact } from "./lib/supabaseStorage";
import { captureServerEvent } from "./lib/posthog";

export const ingestCanonicalEvent = mutation({
  args: {
    organizationId: v.string(),
    provider: v.string(),
    eventType: v.string(),
    externalEventId: v.optional(v.string()),
    idempotencyKey: v.string(),
    actorId: v.string(),
    actorName: v.string(),
    title: v.string(),
    content: v.string(),
    payloadJson: v.string(),
    correlationId: v.string(),
  },
  handler: async (ctx, args) => {
    const existing = await ctx.db
      .query("canonicalEvents")
      .withIndex("by_org_idempotency", (q) =>
        q.eq("organizationId", args.organizationId).eq("idempotencyKey", args.idempotencyKey),
      )
      .first();

    if (existing) {
      return { isNew: false, canonicalEventId: existing._id };
    }

    const now = Date.now();
    const canonicalId = await ctx.db.insert("canonicalEvents", {
      organizationId: args.organizationId,
      provider: args.provider,
      eventType: args.eventType,
      externalEventId: args.externalEventId,
      idempotencyKey: args.idempotencyKey,
      actorId: args.actorId,
      actorName: args.actorName,
      payloadJson: args.payloadJson,
      correlationId: args.correlationId,
      occurredAt: now,
    });

    const companyEventId = await ctx.db.insert("companyEvents", {
      organizationId: args.organizationId,
      providerEventId: canonicalId,
      source: args.provider,
      type: args.eventType,
      title: args.title,
      content: args.content,
      author: args.actorName,
      owner: "Platform Engineering",
      authorityScore: 0.9,
      freshnessScore: 1.0,
      pipelineStage: "ingested",
      occurredAt: now,
    });

    await ctx.scheduler.runAfter(0, internal.ingestion.processEventKnowledge, {
      organizationId: args.organizationId,
      companyEventId,
      provider: args.provider,
      title: args.title,
      content: args.content,
      author: args.actorName,
    });

    return { isNew: true, canonicalEventId: canonicalId, companyEventId };
  },
});

export const persistIndexedDocument = internalMutation({
  args: {
    organizationId: v.string(),
    source: v.string(),
    title: v.string(),
    content: v.string(),
    storagePath: v.optional(v.string()),
    author: v.string(),
    chunks: v.array(
      v.object({
        chunkIndex: v.number(),
        content: v.string(),
        embedding: v.array(v.float64()),
      }),
    ),
  },
  handler: async (ctx, args) => {
    const docId = await ctx.db.insert("documents", {
      organizationId: args.organizationId,
      source: args.source,
      type: "event_document",
      title: args.title,
      content: args.content,
      storagePath: args.storagePath,
      author: args.author,
      owner: "Platform",
      authorityScore: 0.9,
      freshnessScore: 1.0,
      status: "healthy",
      tags: [args.source],
      chunkCount: args.chunks.length,
      updatedAt: Date.now(),
    });

    for (const chk of args.chunks) {
      await ctx.db.insert("documentChunks", {
        organizationId: args.organizationId,
        documentId: docId,
        chunkIndex: chk.chunkIndex,
        content: chk.content,
        embedding: chk.embedding,
        tokenCount: chk.content.split(/\s+/).length,
      });
    }
    return docId;
  },
});

export const processEventKnowledge = internalAction({
  args: {
    organizationId: v.string(),
    companyEventId: v.id("companyEvents"),
    provider: v.string(),
    title: v.string(),
    content: v.string(),
    author: v.string(),
  },
  handler: async (ctx, args) => {
    const chunkSize = 500;
    const rawChunks: string[] = [];
    for (let i = 0; i < Math.max(args.content.length, 1); i += chunkSize) {
      rawChunks.push(args.content.slice(i, i + chunkSize));
    }

    const chunksWithEmbeddings = await Promise.all(
      rawChunks.map(async (chunkText, idx) => ({
        chunkIndex: idx,
        content: chunkText,
        embedding: await embedTextGemini(`${args.title}\n${chunkText}`, 768),
      })),
    );

    const storagePath = await uploadDocumentArtifact(
      "documents",
      `${args.organizationId}/${args.companyEventId}.md`,
      `# ${args.title}\n\n${args.content}`,
    );

    await ctx.runMutation(internal.ingestion.persistIndexedDocument, {
      organizationId: args.organizationId,
      source: args.provider,
      title: args.title,
      content: args.content,
      storagePath: storagePath ?? undefined,
      author: args.author,
      chunks: chunksWithEmbeddings,
    });

    await captureServerEvent(args.organizationId, "event_indexed", {
      provider: args.provider,
      chunks: chunksWithEmbeddings.length,
      stored_in_supabase: Boolean(storagePath),
    });
  },
});
