import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";

export default defineSchema({
  documents: defineTable({
    organizationId: v.string(),
    externalId: v.optional(v.string()),
    source: v.string(),
    type: v.string(),
    title: v.string(),
    content: v.string(),
    storagePath: v.optional(v.string()),
    author: v.string(),
    owner: v.string(),
    authorityScore: v.number(),
    freshnessScore: v.number(),
    status: v.string(), // healthy | stale | review_required
    tags: v.array(v.string()),
    chunkCount: v.number(),
    updatedAt: v.number(),
  })
    .index("by_org", ["organizationId"])
    .index("by_org_status", ["organizationId", "status"])
    .index("by_org_external", ["organizationId", "externalId"]),

  documentChunks: defineTable({
    organizationId: v.string(),
    documentId: v.id("documents"),
    chunkIndex: v.number(),
    content: v.string(),
    embedding: v.array(v.float64()),
    tokenCount: v.number(),
  })
    .index("by_document", ["documentId"])
    .vectorIndex("by_embedding", {
      vectorField: "embedding",
      dimensions: 768,
      filterFields: ["organizationId"],
    }),

  canonicalEvents: defineTable({
    organizationId: v.string(),
    provider: v.string(),
    eventType: v.string(),
    externalEventId: v.optional(v.string()),
    idempotencyKey: v.string(),
    actorId: v.string(),
    actorName: v.string(),
    payloadJson: v.string(),
    correlationId: v.string(),
    occurredAt: v.number(),
  }).index("by_org_idempotency", ["organizationId", "idempotencyKey"]),

  companyEvents: defineTable({
    organizationId: v.string(),
    providerEventId: v.optional(v.string()),
    source: v.string(),
    type: v.string(),
    title: v.string(),
    content: v.string(),
    author: v.string(),
    owner: v.string(),
    authorityScore: v.number(),
    freshnessScore: v.number(),
    pipelineStage: v.string(),
    occurredAt: v.number(),
  }).index("by_org", ["organizationId"]),

  conflicts: defineTable({
    organizationId: v.string(),
    dedupHash: v.string(),
    title: v.string(),
    description: v.string(),
    severity: v.string(), // low | medium | high | critical
    status: v.string(), // open | approved | rejected
    documentId: v.optional(v.id("documents")),
    evidenceEventIds: v.array(v.id("companyEvents")),
    targetRepo: v.optional(v.string()),
    targetFilePath: v.optional(v.string()),
    recommendedDiff: v.optional(v.string()),
    oldClaim: v.string(),
    newClaim: v.string(),
    recommendedUpdate: v.string(),
    businessImpact: v.string(),
    owner: v.string(),
    contradictionScore: v.number(),
    riskLevel: v.string(),
    resolvedBy: v.optional(v.string()),
    resolvedAt: v.optional(v.number()),
    updatedAt: v.number(),
  })
    .index("by_org_status", ["organizationId", "status"])
    .index("by_org_dedup", ["organizationId", "dedupHash"]),

  workflowActions: defineTable({
    organizationId: v.string(),
    conflictId: v.id("conflicts"),
    tool: v.string(), // GitHub | Jira | Slack | Knowledge Base | Risk & Policy Engine
    title: v.string(),
    description: v.string(),
    status: v.string(),
    externalUrl: v.optional(v.string()),
    createdAt: v.number(),
  }).index("by_conflict", ["conflictId"]),

  auditLogs: defineTable({
    organizationId: v.string(),
    target: v.string(),
    actor: v.string(),
    action: v.string(),
    title: v.string(),
    reason: v.optional(v.string()),
    riskLevel: v.string(),
    storageExportPath: v.optional(v.string()),
    createdAt: v.number(),
  }).index("by_org", ["organizationId"]),

  integrations: defineTable({
    organizationId: v.string(),
    provider: v.string(), // slack | github | jira | notion | teams | gmail
    status: v.string(),
    accountId: v.optional(v.string()),
    accountName: v.optional(v.string()),
    accessToken: v.optional(v.string()),
    refreshToken: v.optional(v.string()),
    eventsIngested: v.optional(v.number()),
    lastSyncAt: v.optional(v.number()),
  }).index("by_org_provider", ["organizationId", "provider"]),

  oauthStates: defineTable({
    state: v.string(),
    provider: v.string(),
    organizationId: v.string(),
    userId: v.optional(v.string()),
    expiresAt: v.number(),
  }).index("by_state", ["state"]),

  chatSessions: defineTable({
    organizationId: v.string(),
    userId: v.string(),
    title: v.string(),
    updatedAt: v.number(),
  }).index("by_org_user", ["organizationId", "userId"]),

  chatMessages: defineTable({
    sessionId: v.id("chatSessions"),
    role: v.string(),
    content: v.string(),
    citationsJson: v.optional(v.string()),
    createdAt: v.number(),
  }).index("by_session", ["sessionId"]),
});
