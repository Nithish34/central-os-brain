import { v } from "convex/values";
import { query } from "./_generated/server";
import { getOptionalIdentity } from "./lib/identity";

export const getDashboardSnapshot = query({
  args: { organizationId: v.string() },
  handler: async (ctx, args) => {
    const user = await getOptionalIdentity(ctx);

    const [allDocuments, events, conflicts, auditLogs, userIntegrations] = await Promise.all([
      ctx.db
        .query("documents")
        .withIndex("by_org", (q) => q.eq("organizationId", args.organizationId))
        .take(200),
      ctx.db
        .query("companyEvents")
        .withIndex("by_org", (q) => q.eq("organizationId", args.organizationId))
        .take(200),
      ctx.db
        .query("conflicts")
        .withIndex("by_org_status", (q) => q.eq("organizationId", args.organizationId))
        .take(100),
      ctx.db
        .query("auditLogs")
        .withIndex("by_org", (q) => q.eq("organizationId", args.organizationId))
        .take(100),
      user
        ? ctx.db
            .query("userIntegrations")
            .withIndex("by_user_provider", (q) => q.eq("userId", user.userId))
            .take(10)
        : Promise.resolve([]),
    ]);

    // Never expose another user's private synced docs or legacy stored Slack copies.
    const documents = allDocuments.filter((d) => {
      if (
        d.source.toLowerCase() === "slack" ||
        d.type === "slack_channel" ||
        d.type === "slack_file" ||
        Boolean(d.externalId?.startsWith("slack:"))
      ) {
        return false;
      }
      if (d.visibilityScope === "private_user" || Boolean(d.ownerUserId)) {
        return user !== null && d.ownerUserId === user.userId;
      }
      return true;
    });

    const docMap = new Map(documents.map((d) => [d._id, d]));
    const evtMap = new Map(events.map((e) => [e._id, e]));

    const workflows = [];
    for (const c of conflicts) {
      const wfs = await ctx.db
        .query("workflowActions")
        .withIndex("by_conflict", (q) => q.eq("conflictId", c._id))
        .take(20);
      workflows.push(...wfs);
    }

    const openConflicts = conflicts.filter((c) => c.status === "open").length;
    const healthyDocs = documents.filter((d) => d.status === "healthy").length;
    const staleDocs = documents.filter((d) => d.status !== "healthy").length;
    const score = documents.length > 0 ? Math.round((healthyDocs / documents.length) * 100) : 100;

    return {
      knowledgeHealth: {
        score,
        total_documents: documents.length,
        healthy_documents: healthyDocs,
        stale_documents: staleDocs,
        open_conflicts: openConflicts,
        resolved_conflicts: conflicts.length - openConflicts,
        total_events: events.length,
        last_updated: new Date().toISOString(),
      },
      conflicts: conflicts.map((c) => {
        const doc = c.documentId ? docMap.get(c.documentId) : undefined;
        const evs = c.evidenceEventIds.map((id) => evtMap.get(id)).filter(Boolean);
        return {
          id: c._id,
          title: c.title,
          description: c.description,
          severity: c.severity,
          domain: "Engineering",
          document_id: c.documentId ?? "",
          evidence_ids: c.evidenceEventIds,
          old_claim: c.oldClaim,
          new_claim: c.newClaim,
          recommended_update: c.recommendedUpdate,
          business_impact: c.businessImpact,
          owner: c.owner,
          status: c.status,
          detected_by: "agent-engineering",
          contradiction_score: c.contradictionScore,
          freshness_delta: 0.4,
          authority_delta: 0.1,
          graph_hops: 1,
          risk_level: c.riskLevel,
          confidence: Math.round(c.contradictionScore * 100),
          approval_matrix: {
            required_approver: c.owner,
            escalation_path: "Engineering Manager",
            requires_legal: false,
          },
          document: doc
            ? {
                id: doc._id,
                source: doc.source,
                type: doc.type,
                title: doc.title,
                content: doc.content,
                author: doc.author,
                owner: doc.owner,
                timestamp: new Date(doc.updatedAt).toISOString(),
                authority_score: doc.authorityScore,
                freshness_score: doc.freshnessScore,
                tags: doc.tags,
                status: doc.status,
              }
            : null,
          evidence: evs.map((e) => ({
            id: e!._id,
            source: e!.source,
            type: e!.type,
            title: e!.title,
            content: e!.content,
            author: e!.author,
            owner: e!.owner,
            timestamp: new Date(e!.occurredAt).toISOString(),
            authority_score: e!.authorityScore,
            freshness_score: e!.freshnessScore,
            tags: [],
          })),
        };
      }),
      workflows: workflows.map((w) => ({
        id: w._id,
        conflict_id: w.conflictId,
        layer: "Layer 0 — Execution",
        tool: w.tool,
        title: w.title,
        description: w.description,
        status: w.status,
        created_at: new Date(w.createdAt).toISOString(),
      })),
      auditLogs: auditLogs.map((a) => ({
        id: a._id,
        conflict_id: a.target,
        actor: a.actor,
        action: a.action,
        title: a.title,
        reason: a.reason ?? "",
        timestamp: new Date(a.createdAt).toISOString(),
        evidence_count: 1,
        detected_by: "agent-engineering",
        risk_level: a.riskLevel,
        layer: "Layer 0 — Execution",
      })),
      integrations: userIntegrations.map((i) => ({
        id: i._id,
        provider: i.provider,
        name:
          i.provider === "slack"
            ? "Slack Enterprise"
            : i.provider === "github"
              ? "GitHub Enterprise"
              : String(i.provider).toUpperCase(),
        status: i.status,
        account_id: i.accountId ?? null,
        account_name: i.accountName ?? null,
        events_ingested: i.eventsIngested ?? 0,
        last_sync_at: i.lastSyncAt ? new Date(i.lastSyncAt).toISOString() : null,
      })),
      memory: {
        short_term: [...events]
          .sort((a, b) => b.occurredAt - a.occurredAt)
          .slice(0, 10)
          .map((e) => ({
            id: e._id,
            source: e.source,
            title: e.title,
            content: e.content,
            owner: e.owner,
            timestamp: new Date(e.occurredAt).toISOString(),
          })),
        long_term: [...documents]
          .sort((a, b) => b.updatedAt - a.updatedAt)
          .map((d) => ({
            id: d._id,
            source: d.source,
            title: d.title,
            content: d.content,
            owner: d.owner,
            status: d.status,
            timestamp: new Date(d.updatedAt).toISOString(),
          })),
        company_context_keys: [],
      },
    };
  },
});

export const getRiskCheck = query({
  args: { conflictId: v.id("conflicts") },
  handler: async (ctx, args) => {
    const conflict = await ctx.db.get(args.conflictId);
    if (!conflict) return null;
    const doc = conflict.documentId ? await ctx.db.get(conflict.documentId) : null;
    const rules = [
      { rule: "Minimum evidence sources", passed: conflict.evidenceEventIds.length >= 1 },
      { rule: "Evidence authority threshold", passed: conflict.contradictionScore >= 0.8 },
      { rule: "Document is stale", passed: doc ? doc.status !== "healthy" : true },
      { rule: "Conflict has owner", passed: Boolean(conflict.owner) },
      { rule: "Recommended update exists", passed: Boolean(conflict.recommendedUpdate) },
    ];
    return {
      conflict_id: conflict._id,
      risk_level: conflict.riskLevel,
      approved_to_proceed: rules.every((r) => r.passed),
      rules,
      required_approver: conflict.owner,
      escalation_path: "Engineering Manager",
      requires_legal: false,
      checked_at: new Date().toISOString(),
    };
  },
});
