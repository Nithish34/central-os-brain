import { v } from "convex/values";
import { action } from "./_generated/server";
import { internal } from "./_generated/api";
import type { LoadedChunk } from "./rag";
import { generateChatCompletionGemini } from "./lib/gemini";
import { captureServerEvent } from "./lib/posthog";
import { requireIdentity } from "./lib/identity";
import { findDecisionForUser, explainWhyForUser } from "./retrieval";

function parseExplainWhyIntent(
  message: string,
): { repo: string; file: string; line: number } | null {
  const match = message.match(
    /\bwhy\b.{0,40}\b([a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+)\s+([^\s:]+)(?::|\s+line\s+)(\d+)\b/i,
  );
  if (!match) return null;
  const line = Number(match[3]);
  if (!Number.isInteger(line) || line < 1) return null;
  return { repo: match[1], file: match[2], line };
}

export const sendMessage = action({
  args: {
    organizationId: v.string(),
    message: v.string(),
    sessionId: v.optional(v.id("chatSessions")),
  },
  handler: async (ctx, args): Promise<{ answer: string; citations: LoadedChunk[] }> => {
    const user = await requireIdentity(ctx);

    const explainIntent = parseExplainWhyIntent(args.message);
    if (explainIntent) {
      const explain = await explainWhyForUser(ctx, {
        userId: user.userId,
        organizationId: args.organizationId,
        ...explainIntent,
      });

      const citations: LoadedChunk[] = explain.sources.map((s, idx) => ({
        chunkId: `explain-${idx}`,
        documentId: s.url ?? `explain-${idx}`,
        documentTitle: s.title,
        documentSource: s.provider,
        owner: s.author ?? s.provider,
        content: s.snippet,
      }));

      if (args.sessionId) {
        await ctx.runMutation(internal.chatSessions.appendExchange, {
          sessionId: args.sessionId,
          userMessage: args.message,
          assistantMessage: explain.why,
          citationsJson: JSON.stringify(citations),
        });
      }

      await captureServerEvent(user.userId, "chat_query", {
        organization_id: args.organizationId,
        citation_count: citations.length,
        intent: "explain_why",
      });

      return { answer: explain.why, citations };
    }

    // Reuse the exact same retrieval pipeline as the MCP `find_decision` tool.
    // Skip duplicate LLM summary generation here because chat synthesizes below.
    const decision = await findDecisionForUser(ctx, {
      userId: user.userId,
      organizationId: args.organizationId,
      topic: args.message,
      topK: 6,
      sessionId: args.sessionId,
      skipSummary: true,
    });

    const citations = decision.citations;
    const grounding = decision.grounding;

    const connectedSummary =
      grounding.connectedIntegrations.length > 0
        ? grounding.connectedIntegrations
            .map(
              (i) =>
                `- ${i.provider}: status=${i.status}, account=${i.accountName ?? "unknown"}, synced_items=${i.eventsIngested}, last_sync=${i.lastSyncAt ?? "never"}`,
            )
            .join("\n")
        : "(No integrations connected yet for this user.)";

    const summaryText =
      grounding.summaryDocs.length > 0
        ? grounding.summaryDocs
            .map((d) => `### [${d.source}] ${d.title}\n${d.content}`)
            .join("\n\n")
        : "";

    const chunkText =
      citations.length > 0
        ? citations
            .map((c) => `- [${c.documentSource}] ${c.documentTitle}: ${c.content}`)
            .join("\n")
        : "";

    const decisionText =
      decision.decisions.length > 0
        ? decision.decisions
            .map(
              (d) =>
                `- [${d.status}] ${d.title}: ${d.rationale}${d.oldClaim ? ` (old: "${d.oldClaim}" -> new: "${d.newClaim ?? ""}")` : ""}`,
            )
            .join("\n")
        : "";

    const hasIndexedData =
      grounding.summaryDocs.length > 0 || citations.length > 0 || decision.decisions.length > 0;
    const hasConnectedTools = decision.connectedSources.slack || decision.connectedSources.github;

    let answer: string;
    if (!hasIndexedData && !hasConnectedTools) {
      answer =
        "No connected workspace data is indexed for your account yet. Go to **Connections**, click **Connect Slack** or **Connect GitHub**, and click **Sync Now** so I can answer from your own access-scoped data.";
    } else if (!hasIndexedData && hasConnectedTools) {
      const names = grounding.connectedIntegrations
        .filter((i) => i.status === "connected")
        .map((i) => `${i.provider}${i.accountName ? ` (${i.accountName})` : ""}`)
        .join(", ");
      answer = `Your connected integration(s) are live (${names}), but nothing matched your question yet. Go to **Connections** and click **Sync Now** on GitHub/Slack to refresh your index, then ask again.`;
    } else {
      const historyBlock =
        grounding.recentHistory.length > 0
          ? grounding.recentHistory
              .map(
                (m) =>
                  `${m.role === "assistant" ? "Assistant" : "User"}: ${m.content.slice(0, 400)}`,
              )
              .join("\n")
          : "";

      const systemPrompt = [
        "You are C-Brain, a strictly private, user-permission-scoped enterprise knowledge copilot.",
        "CRITICAL RULES:",
        "1. ONLY answer using the Connected Integrations Status, Organization Summaries, Retrieved Decisions, and Indexed Documents provided below.",
        "2. NEVER use general world knowledge, public web facts, or training-data statistics.",
        "3. Interpret 'github', 'repos', 'slack', 'channels', and 'messages' strictly as THIS user's own connected accounts listed below.",
        "4. If the exact fact requested is missing from the provided context, say clearly that it is not yet indexed or accessible to this user and suggest Connections -> Sync Now.",
        "5. Do NOT tell the user to connect an integration that is already listed as status=connected below.",
        "",
        `Connected Integrations Status:\n${connectedSummary}`,
        `Total Indexed Documents (User-Scoped): ${grounding.totalDocuments}`,
        summaryText ? `\nOrganization Summaries (Authoritative Counts & Lists):\n${summaryText}` : "",
        decisionText ? `\nMatched Decisions & Evidence:\n${decisionText}` : "",
        chunkText ? `\nRetrieved Indexed Document Chunks:\n${chunkText}` : "",
        historyBlock ? `\nRecent Conversation:\n${historyBlock}` : "",
      ]
        .filter(Boolean)
        .join("\n");

      answer =
        (await generateChatCompletionGemini(systemPrompt, args.message, {
          distinctId: user.userId,
          sessionId: args.sessionId,
          spanName: "convex_chat_completion",
        })) ??
        (summaryText
          ? `Based on your connected workspace records:\n\n${summaryText}`
          : chunkText
            ? `Based on C-Brain records:\n${chunkText}`
            : decision.summary);
    }

    if (args.sessionId) {
      await ctx.runMutation(internal.chatSessions.appendExchange, {
        sessionId: args.sessionId,
        userMessage: args.message,
        assistantMessage: answer,
        citationsJson: JSON.stringify(citations),
      });
    }

    await captureServerEvent(user.userId, "chat_query", {
      organization_id: args.organizationId,
      citation_count: citations.length,
      intent: "find_decision",
    });

    return { answer, citations };
  },
});
