import { v } from "convex/values";
import { action, internalQuery } from "./_generated/server";
import { internal } from "./_generated/api";
import type { LoadedChunk } from "./rag";
import { embedTextGemini, generateChatCompletionGemini } from "./lib/gemini";
import { captureServerEvent } from "./lib/posthog";

interface OrgGroundingContext {
  connectedIntegrations: Array<{
    provider: string;
    status: string;
    accountName: string | null;
    eventsIngested: number;
    lastSyncAt: string | null;
  }>;
  summaryDocs: Array<{
    documentId: string;
    source: string;
    title: string;
    content: string;
  }>;
  totalDocuments: number;
  recentHistory: Array<{
    role: string;
    content: string;
  }>;
}

export const getOrgGroundingContext = internalQuery({
  args: {
    organizationId: v.string(),
    sessionId: v.optional(v.id("chatSessions")),
  },
  handler: async (ctx, args): Promise<OrgGroundingContext> => {
    const [integrations, docs, historyDesc] = await Promise.all([
      ctx.db
        .query("integrations")
        .withIndex("by_org_provider", (q) => q.eq("organizationId", args.organizationId))
        .take(20),
      ctx.db
        .query("documents")
        .withIndex("by_org", (q) => q.eq("organizationId", args.organizationId))
        .take(60),
      args.sessionId
        ? ctx.db
            .query("chatMessages")
            .withIndex("by_session", (q) => q.eq("sessionId", args.sessionId!))
            .order("desc")
            .take(8)
        : Promise.resolve([]),
    ]);

    const connectedIntegrations = integrations.map((i) => ({
      provider: i.provider,
      status: i.status,
      accountName: i.accountName ?? null,
      eventsIngested: i.eventsIngested ?? 0,
      lastSyncAt: i.lastSyncAt ? new Date(i.lastSyncAt).toISOString() : null,
    }));

    const summaryDocs = docs
      .filter((d) => d.type === "integration_summary" || d.type === "slack_file")
      .slice(0, 12)
      .map((d) => ({
        documentId: d._id,
        source: d.source,
        title: d.title,
        content: d.content,
      }));

    return {
      connectedIntegrations,
      summaryDocs,
      totalDocuments: docs.length,
      recentHistory: historyDesc.reverse().map((m) => ({ role: m.role, content: m.content })),
    };
  },
});

export const sendMessage = action({
  args: {
    organizationId: v.string(),
    userId: v.string(),
    message: v.string(),
    sessionId: v.optional(v.id("chatSessions")),
  },
  handler: async (ctx, args): Promise<{ answer: string; citations: LoadedChunk[] }> => {
    const grounding: OrgGroundingContext = await ctx.runQuery(
      internal.chat.getOrgGroundingContext,
      {
        organizationId: args.organizationId,
        sessionId: args.sessionId,
      },
    );

    const queryVec = await embedTextGemini(args.message, 768);
    const hits = await ctx.vectorSearch("documentChunks", "by_embedding", {
      vector: queryVec,
      limit: 6,
      filter: (q) => q.eq("organizationId", args.organizationId),
    });

    const vectorCitations: LoadedChunk[] = await ctx.runQuery(internal.rag.loadChunksByIds, {
      chunkIds: hits.map((h) => h._id),
    });

    // Always include live integration summary docs as grounding citations when present
    const citations: LoadedChunk[] = [...vectorCitations];
    const seenDocIds = new Set(citations.map((c) => c.documentId));
    for (const s of grounding.summaryDocs) {
      if (!seenDocIds.has(s.documentId)) {
        citations.unshift({
          chunkId: s.documentId,
          documentId: s.documentId,
          documentTitle: s.title,
          documentSource: s.source,
          owner: s.source,
          content: s.content.slice(0, 600),
        });
        seenDocIds.add(s.documentId);
      }
    }

    const connectedSummary =
      grounding.connectedIntegrations.length > 0
        ? grounding.connectedIntegrations
            .map(
              (i) =>
                `- ${i.provider}: status=${i.status}, account=${i.accountName ?? "unknown"}, synced_items=${i.eventsIngested}, last_sync=${i.lastSyncAt ?? "never"}`,
            )
            .join("\n")
        : "(No integrations connected yet.)";

    const summaryText =
      grounding.summaryDocs.length > 0
        ? grounding.summaryDocs.map((d) => `### [${d.source}] ${d.title}\n${d.content}`).join("\n\n")
        : "";

    const chunkText =
      vectorCitations.length > 0
        ? vectorCitations
            .map((c) => `- [${c.documentSource}] ${c.documentTitle}: ${c.content}`)
            .join("\n")
        : "";

    const hasIndexedData = grounding.summaryDocs.length > 0 || vectorCitations.length > 0;
    const hasConnectedTools = grounding.connectedIntegrations.some((i) => i.status === "connected");

    let answer: string;
    if (!hasIndexedData && !hasConnectedTools) {
      answer =
        "No connected workspace data is indexed yet. Go to **Connections**, connect GitHub or Slack, and click **Sync Now** so I can answer from your own organization's data (I do not answer from the public web).";
    } else if (!hasIndexedData && hasConnectedTools) {
      const names = grounding.connectedIntegrations
        .filter((i) => i.status === "connected")
        .map((i) => `${i.provider}${i.accountName ? ` (${i.accountName})` : ""}`)
        .join(", ");
      answer = `Your connected integration(s) are live (${names}), but no repositories or messages have been indexed yet. Go to **Connections** and click **Sync Now** on GitHub/Slack to ingest your data, then ask again.`;
    } else {
      const historyBlock =
        grounding.recentHistory.length > 0
          ? grounding.recentHistory
              .map((m) => `${m.role === "assistant" ? "Assistant" : "User"}: ${m.content.slice(0, 400)}`)
              .join("\n")
          : "";

      const systemPrompt = [
        "You are C-Brain, a strictly private, organization-grounded enterprise knowledge copilot.",
        "CRITICAL RULES:",
        "1. ONLY answer using the Connected Integrations Status, Organization Summaries, and Indexed Documents provided below.",
        "2. NEVER use general world knowledge, public web facts, or training-data statistics (for example, NEVER say how many total repositories exist on GitHub globally).",
        "3. When the user asks about 'github', 'repos', 'slack', 'channels', or 'messages', always interpret that as the user's OWN connected account listed below.",
        "4. If the exact fact requested is missing from the provided context, say clearly that it is not yet indexed in their connected workspace and suggest clicking Connections -> Sync Now.",
        "5. Do NOT tell the user to connect an integration that is already listed as status=connected below.",
        "",
        `Connected Integrations Status:\n${connectedSummary}`,
        `Total Indexed Documents: ${grounding.totalDocuments}`,
        summaryText ? `\nOrganization Summaries (Authoritative Counts & Lists):\n${summaryText}` : "",
        chunkText ? `\nRetrieved Indexed Document Chunks:\n${chunkText}` : "",
        historyBlock ? `\nRecent Conversation:\n${historyBlock}` : "",
      ]
        .filter(Boolean)
        .join("\n");

      answer =
        (await generateChatCompletionGemini(systemPrompt, args.message, {
          distinctId: args.userId,
          sessionId: args.sessionId,
          spanName: "convex_chat_completion",
        })) ??
        (summaryText
          ? `Based on your connected workspace records:\n\n${summaryText}`
          : `Based on C-Brain records:\n${chunkText}`);
    }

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
