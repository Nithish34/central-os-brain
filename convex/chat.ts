import { v } from "convex/values";
import { action } from "./_generated/server";
import { internal } from "./_generated/api";
import type { LoadedChunk } from "./rag";
import { embedTextGemini, generateChatCompletionGemini } from "./lib/gemini";
import { captureServerEvent } from "./lib/posthog";

export const sendMessage = action({
  args: {
    organizationId: v.string(),
    userId: v.string(),
    message: v.string(),
    sessionId: v.optional(v.id("chatSessions")),
  },
  handler: async (ctx, args): Promise<{ answer: string; citations: LoadedChunk[] }> => {
    const queryVec = await embedTextGemini(args.message, 768);
    const hits = await ctx.vectorSearch("documentChunks", "by_embedding", {
      vector: queryVec,
      limit: 4,
      filter: (q) => q.eq("organizationId", args.organizationId),
    });

    const citations: LoadedChunk[] = await ctx.runQuery(internal.rag.loadChunksByIds, {
      chunkIds: hits.map((h) => h._id),
    });

    const contextText = citations
      .map((c) => `- [${c.documentSource}] ${c.documentTitle}: ${c.content}`)
      .join("\n");

    const answer =
      (await generateChatCompletionGemini(
        `You are C-Brain, an enterprise knowledge copilot. Ground your answer in:\n${contextText}`,
        args.message,
      )) ??
      (citations.length > 0
        ? `Based on C-Brain records:\n${contextText}`
        : "No matching indexed documents found yet.");

    if (args.sessionId) {
      await ctx.runMutation(internal.chatSessions.appendExchange, {
        sessionId: args.sessionId,
        userMessage: args.message,
        assistantMessage: answer,
        citationsJson: JSON.stringify(citations),
      });
    }

    await captureServerEvent(args.userId, "chat_query", {
      organization_id: args.organizationId,
      citation_count: citations.length,
    });

    return { answer, citations };
  },
});
