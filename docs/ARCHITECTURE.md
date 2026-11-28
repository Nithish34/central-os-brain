# Company Brain OS Architecture

Company Brain OS (`central-os-brain`) is a multi-tenant enterprise intelligence platform built with **FastAPI**, **SQLAlchemy** (PostgreSQL / SQLite), **Redis Streams** (with in-memory fallback), and a **React + TypeScript** SPA dashboard.

## System Architecture Diagram

```mermaid
flowchart TD
    Sources(("Company Sources\nSlack | GitHub | Teams | Gmail | Jira | Notion"))

    subgraph Dashboard["Dashboard (React + TypeScript SPA)"]
        App["React App\n[frontend/src/App.tsx]"]
        ApiClient["Typed API Client\n[frontend/src/services/api.ts]"]
        Landing["Landing & Auth\n[LandingPage.tsx, AuthPage.tsx, AuthModal.tsx]"]
        Ask["Ask Command Center & Chat\n[CommandCenterView.tsx, FloatingChatWidget.tsx]"]
        Inbox["Conflict Inbox & Reviewed\n[ConflictInboxView.tsx, ReviewedConflictsView.tsx]"]
        Explore["Explore & Integrations\n[ExploreView.tsx, IntegrationsView.tsx]"]
        Settings["Settings, Profile & Toasts\n[SettingsView.tsx, ToastContainer.tsx]"]
        App --> ApiClient
        App --> Landing
        App --> Ask
        App --> Inbox
        App --> Explore
        App --> Settings
    end

    subgraph Ingestion["Ingestion & Integrations (Layers 4–5)"]
        IntegrationsRouter["Connector & OAuth Router\n[app/integrations/router.py]"]
        WebhookRouter["Direct Webhook Router\n[app/ingestion/router.py -> normalizer.py]"]
        SlackGitHubRouters["Slack & GitHub Routers / Poller\n[slack_router.py, github_router.py, slack_poller_worker.py]"]
        NormalizerReg["Provider Normalizers\n[app/events/normalizers/registry.py]"]
        IngestionSvc["Canonical Event Ingestion\n[app/events/ingestion.py]"]
        OutboxPub["Outbox Publisher\n[app/events/outbox_publisher.py]"]
        EventBus["Redis Streams Event Bus\n[app/events/bus.py]"]
        Workers["Background Workers\n[app/workers/runner.py: Knowledge, Workflow, Audit]"]
        GitHubSvc["GitHub Service & Remediation\n[app/services/github_service.py]"]

        IntegrationsRouter --> IngestionSvc
        WebhookRouter --> IngestionSvc
        SlackGitHubRouters --> IngestionSvc
        IngestionSvc --> NormalizerReg
        IngestionSvc --> OutboxPub
        OutboxPub --> EventBus
        EventBus --> Workers
    end

    subgraph Platform["Platform & Persistence (Core & Layer 1)"]
        FastAPI["FastAPI App & Middleware\n[app/main.py, core/middleware.py]"]
        RouterV1["API v1 Router\n[app/api/v1/router.py]"]
        CoreInfra["DB, Redis, Caching, Security, Config\n[core/database.py, redis.py, caching.py, security.py, config.py]"]
        OrgModels["Tenants, Users & Connections\n[organization.py, user.py, integration.py, slack_connection.py, github_connection.py]"]
        EventModels["Event Platform Tables\n[canonical_event.py, event_outbox.py, event_processing.py, event_dead_letter.py]"]
        DomainModels["Domain Tables\n[event.py, document.py, conflict.py, workflow.py, audit.py, agent.py, chat_session.py]"]

        FastAPI --> RouterV1
        FastAPI --> CoreInfra
    end

    subgraph Intelligence["Knowledge & Intelligence (Layer 2)"]
        RAG["Grounded RAG Engine\n[rag_engine.py]"]
        Detector["4-Stage Conflict Detector\n[conflict_detector.py]"]
        Chat["Contextual NLP Chat Engine\n[nlp_chat_engine.py]"]
        Agents["Multi-Agent & Memory\n[multi_agent.py, memory_store.py]"]

        RAG --> Chat
    end

    subgraph Execution["Review & Execution (Layer 0)"]
        ConflictAPI["Human Conflict Review API\n[app/api/v1/endpoints/conflicts.py]"]
        Policy["Risk & Policy Engine\n[policy_engine.py]"]
        Executor["Approved Action Executor\n[action_executor.py]"]

        ConflictAPI --> Policy
        ConflictAPI --> Executor
        Executor --> Policy
    end

    External(("External Providers & Models\nGemini LLM | GitHub API | Slack API"))

    Sources -->|Webhooks & OAuth polling| IntegrationsRouter
    Sources -->|Direct webhooks| WebhookRouter
    Sources -->|Slack / GitHub events| SlackGitHubRouters

    ApiClient -->|HTTPS /api/v1| FastAPI
    RouterV1 --> IntegrationsRouter
    RouterV1 --> WebhookRouter
    RouterV1 --> ConflictAPI
    RouterV1 --> Chat

    IngestionSvc -->|Atomic commit| EventModels
    Workers -->|Upsert events & chunks| DomainModels
    DomainModels --> RAG
    DomainModels --> Detector
    Detector -->|Record contradictions| DomainModels

    Chat -->|Optional LLM synthesis| External
    Chat -->|Pre-LLM tool execution| Executor
    Executor -->|Remediation PR| GitHubSvc
    GitHubSvc -->|GitHub API| External
    Executor -->|Record workflows & audit| DomainModels
```

## Layer Breakdown

1. **Dashboard (`frontend/src/`)**: Hash-routed React SPA (`App.tsx`) communicating via `services/api.ts` with `CommandCenterView`, `ConflictInboxView`, `ReviewedConflictsView`, `ExploreView`, `IntegrationsView`, `SettingsView`, `HelpView`, `ProfileView`, `AuthPage`/`AuthModal`, and `FloatingChatWidget`.
2. **Ingestion & Integrations (`app/integrations/`, `app/ingestion/`, `app/events/`, `app/workers/`)**:
   - All inbound events (via `integrations/router.py`, `ingestion/router.py`, `slack_router.py`, `github_router.py`, or `SlackPollerWorker`) normalize into `CanonicalEvent` and pass through `EventIngestionService` for idempotent persistence (`CanonicalEventModel` + `EventOutbox`).
   - `OutboxPublisher` publishes pending outbox rows to `RedisEventBus` (`app/events/bus.py`, with `InMemoryStream` fallback), and `WorkerRunner` dispatches to `KnowledgeWorker`, `WorkflowWorker`, and `AuditWorker`.
   - `EventBusService` (`app/services/layer3_pipeline/event_bus.py`) exposes live pipeline telemetry from `EventOutbox`, `EventProcessingState`, and `RedisEventBus`.
3. **Platform & Persistence (`app/core/`, `app/models/`, `app/main.py`)**:
   - Security and performance middleware stack (`ServerTimingMiddleware`, `ETagMiddleware`, `CacheControlMiddleware`, `GZipMiddleware`, `SecurityHeadersMiddleware`, `CSRFMiddleware`, `RateLimitMiddleware`, `CORSMiddleware`).
   - Multi-tenant scoped models for organizations, users, integrations, event outbox/processing/DLQ, documents/chunks, conflicts, workflows, audit logs, agents, and chat sessions.
4. **Knowledge & Intelligence (`app/services/layer2_intelligence/`)**:
   - `ConflictDetectorService` runs a 4-stage cross-source contradiction pipeline.
   - `RAGEngineService` grounds answers in documents and events.
   - `NLPChatEngine` combines RAG grounding, pre-LLM autonomous tool execution (approve/reject actions), and a Gemini model cascade.
5. **Review & Execution (`app/api/v1/endpoints/conflicts.py`, `app/services/layer0_execution/`)**:
   - `PolicyEngineService` evaluates risk rules before approval.
   - `ActionExecutorService` orchestrates remediation workflows, triggers `GitHubRemediationService.create_remediation_pr_sync`, and records `WorkflowAction` and `AuditLog` entries.
