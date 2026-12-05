import { v } from "convex/values";
import { action, internalQuery } from "./_generated/server";
import { internal } from "./_generated/api";
import { embedTextGemini } from "./lib/gemini";

export interface LoadedChunk {
  chunkId: string;
  documentId: string;
  documentTitle: string;
  documentSource: string;
  owner: string;
  content: string;
}

export const loadChunksByIds = internalQuery({
  args: { chunkIds: v.array(v.id("documentChunks")) },
  handler: async (ctx, args): Promise<LoadedChunk[]> => {
    const results: LoadedChunk[] = [];
    for (const id of args.chunkIds) {
      const chunk = await ctx.db.get(id);
      if (!chunk) continue;
      const doc = await ctx.db.get(chunk.documentId);
      results.push({
        chunkId: chunk._id,
        documentId: chunk.documentId,
        documentTitle: doc?.title ?? "Untitled",
        documentSource: doc?.source ?? "unknown",
        owner: doc?.owner ?? "Platform",
        content: chunk.content,
      });
    }
    return results;
  },
});

export const searchChunks = action({
  args: {
    organizationId: v.string(),
    query: v.string(),
    topK: v.optional(v.number()),
  },
  handler: async (ctx, args): Promise<Array<LoadedChunk & { score: number }>> => {
    const queryVector = await embedTextGemini(args.query, 768);
    const hits = await ctx.vectorSearch("documentChunks", "by_embedding", {
      vector: queryVector,
      limit: args.topK ?? 5,
      filter: (q) => q.eq("organizationId", args.organizationId),
    });

    const chunkIds = hits.map((h) => h._id);
    const loaded: LoadedChunk[] = await ctx.runQuery(internal.rag.loadChunksByIds, { chunkIds });
    const scoreMap = new Map<string, number>(hits.map((h) => [h._id, h._score]));

    return loaded.map((item) => ({
      ...item,
      score: scoreMap.get(item.chunkId) ?? 0,
    }));
  },
});
