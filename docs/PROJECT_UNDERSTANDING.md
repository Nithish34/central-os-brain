# Project Understanding: C-Brain (`central-os-brain`)

## Overview
**C-Brain** (historically referenced in code/docs as *Company Brain OS* and *Axiom OS*) is a multi-tenant, self-healing enterprise knowledge and action platform. It continuously ingests operational activity from workplace tools (Slack, GitHub, Microsoft Teams, Gmail, Jira, Notion), compares it against official documentation to detect contradictions with evidence, routes proposed fixes through a human-in-the-loop approval and policy gate, and executes remediation actions (GitHub PRs, Jira tickets, Slack notifications, document updates, and immutable audit logs).

**Who it's for:** Engineering, platform, security, and operations teams that suffer from documentation drift when decisions happen in chat, PRs, tickets, and email faster than docs are updated.

---

## Tech Stack
- **Backend**: Python 3.14 (`.venv`), FastAPI (`>=0.110.0`), Uvicorn, Pydantic v2 (`>=2.6.0`), Pydantic Settings (`>=2.2.0`), SQLAlchemy 2 (`>=2.0.28`), `httpx`, `pyjwt`, `cryptography` (Fernet), `argon2-cffi`, `slack-sdk`, `neo4j` (`>=5.18.0`), `numpy` (`>=1.26.0`), `pytest` (`>=8.0.0`).
- **Database & Vector Store**: PostgreSQL (Supabase in `.env`) with `pgvector` (`vector(768)` + HNSW cosine index), plus SQLite (`StaticPool`) for isolated tests and local fallback.
- **Event Bus & Caching**: Redis (`redis>=5.0.0`) for L2 cache, rate limiting, webhook dedup, and Redis Streams (`company_brain:events` + DLQ), with `InMemoryStream` and L1 LRU cache fallbacks.
- **AI / Embeddings / Graph**:
  - LLM Chat: Gemini model cascade (`gemini-3.1-flash-lite-preview` → `gemini-2.5-flash` → `gemini-2.0-flash`) with built-in NLP fallback.
  - Embeddings: Gemini `gemini-embedding-001` (768 dims) with deterministic normalized hash fallback.
  - Knowledge Graph: Neo4j 5.x driver (`KnowledgeGraphService`) with SQL fallback.
- **Frontend**: React 19, TypeScript 5, Vite 6 (`frontend/package.json`), Lucide icons, hash-based SPA routing.
- **Deployment Configs Present**: `Procfile`, `fly.toml`, `railway.json`, `render.yaml`, `DEPLOYMENT.md`.

---

## Architecture
C-Brain is organized into 6 conceptual layers (Layers 0–5) plus a React SPA dashboard:

1. **Dashboard (`frontend/src/`)**: Hash-routed React SPA (`App.tsx`) communicating via `services/api.ts` (`/api/v1/...`).
2. **Layer 5 — Auth, RBAC & Integrations (`app/auth/`, `app/rbac/`, `app/integrations/`)**: Multi-tenant organizations, JWT + cookie auth, Google OAuth, role hierarchy (`owner` → `admin` → `manager` → `employee` → `agent`), encrypted integration tokens, and OAuth/webhook connectors (`SlackConnector`, `GitHubConnector`, `TeamsConnector`, `GmailConnector`, `JiraConnector`, `NotionConnector`).
3. **Layer 4 — Ingestion (`app/ingestion/`, `app/api/slack_router.py`, `app/api/github_router.py`)**: Inbound webhooks and OAuth pollers normalized into `CanonicalEvent`.
4. **Layer 3 — Event Pipeline (`app/events/`, `app/workers/`, `app/services/layer3_pipeline/`)**: Transactional Outbox (`CanonicalEventModel` + `EventOutbox`) → `OutboxPublisher` (`FOR UPDATE SKIP LOCKED` on Postgres) → `RedisEventBus` → `WorkerRunner` (`KnowledgeWorker`, `WorkflowWorker`, `AuditWorker`) + `SlackPollerWorker` + `worker_main.py`.
5. **Layer 1 — Data Foundation (`app/models/`, `app/services/layer1_data/`)**: Multi-tenant relational models, `EmbeddingService`, `VectorStoreService` (`pgvector` HNSW / JSON fallback), and `KnowledgeGraphService` (Neo4j / SQL fallback).
6. **Layer 2 — Intelligence Core (`app/services/layer2_intelligence/`)**: `RAGEngineService`, 4-stage `ConflictDetectorService`, `NLPChatEngine`, `MultiAgentService`, and `MemoryStoreService`.
7. **Layer 0 — Execution (`app/services/layer0_execution/`)**: `PolicyEngineService` (5-rule risk gate), `ActionExecutorService` (atomic approval, document update, workflow & audit creation), `GitHubRemediationService` (branch + SHA drift check + PR), `JiraActionService`, and `SlackNotificationService`.

---

## Directory Guide
| Path | Purpose |
| :--- | :--- |
| `fast_api_server/app/main.py` | FastAPI app initialization, lifespan auto-seeding, security/caching middleware, static SPA serving |
| `fast_api_server/app/api/v1/router.py` | Mounts all v1 endpoints across Layers 0–5 and cross-cutting routes |
| `fast_api_server/app/core/` | `config.py`, `database.py`, `redis.py`, `caching.py`, `security.py`, `middleware.py` |
| `fast_api_server/app/models/` | SQLAlchemy ORM models (`Organization`, `User`, `Document`, `DocumentChunk`, `CompanyEvent`, `Conflict`, `ConflictEvidence`, `CanonicalEventModel`, `EventOutbox`, `EventProcessingState`, `EventDeadLetter`, `WorkflowAction`, `AuditLog`, `AgentProfile`, `IntegrationAccount`, `SlackConnection`, `GitHubConnection`, `ChatSessionModel`) |
| `fast_api_server/app/events/` | Canonical event schemas, factory, `EventIngestionService`, `NormalizerRegistry`, `OutboxPublisher`, `RedisEventBus`, `EventProcessingManager`, `RetryService`, `DeadLetterService`, `EventReplayService` |
| `fast_api_server/app/workers/` | `BaseWorker`, `KnowledgeWorker`, `WorkflowWorker`, `AuditWorker`, `SlackPollerWorker`, `WorkerRunner` |
| `fast_api_server/worker_main.py` | Standalone always-on worker & Slack poller daemon |
| `fast_api_server/migrations/` | Alembic migrations (`001_core_schema.py` through `006_pgvector_embeddings.py`) |
| `fast_api_server/tests/` | 27 pytest modules (136 tests) with isolated SQLite + Redis fallback in `conftest.py` |
| `frontend/src/` | React SPA (`App.tsx`, `services/api.ts`, `types/index.ts`, `components/views/`, `components/landing/`, `components/auth/`, `components/chat/`, `components/settings/`, `components/layout/`, `components/ui/`) |
| `data/` | Baseline demo JSON fixtures (`agents.json`, `conflicts.json`, `documents.json`, `events.json`) |
| `docs/` | `ARCHITECTURE.md`, `CHATBOT_ARCHITECTURE.md`, `PITCH.md`, `PROTOTYPE_ROADMAP.md`, `PROJECT_UNDERSTANDING.md` |
| `scripts/` | Deployment (`deploy.sh`, `deploy.ps1`) and verification/seed scripts |

---

## Key Flows

### 1. Event Ingestion → Outbox → Workers
1. Inbound activity arrives via `integrations/router.py`, `ingestion/router.py`, `slack_router.py`, `github_router.py`, or `SlackPollerWorker`.
2. Provider normalizers (`NormalizerRegistry`) convert payloads into `CanonicalEvent` with deterministic `idempotency_key`.
3. `EventIngestionService.ingest_event` atomically commits `CanonicalEventModel` + `EventOutbox(status="PENDING")`.
4. `OutboxPublisher` claims pending rows and publishes to `RedisEventBus`.
5. `WorkerRunner` dispatches to `KnowledgeWorker` (chunks, `EmbeddingService`, `VectorStoreService`, `KnowledgeGraphService`), `WorkflowWorker` (retries + critical conflict detection), and `AuditWorker` (immutable `AuditLog`).

### 2. Conflict Detection & Human-Gated Execution
1. `ConflictDetectorService` runs 4 stages: (1) cross-source candidate retrieval pre-filtered via `VectorStoreService.similarity_search(..., top_k=5)`, (2) NLI/LLM or heuristic contradiction arbitration, (3) SHA-256 `dedup_hash` deduplication with savepoint `IntegrityError` handling, and (4) Layer 0 remediation prep.
2. Reviewers inspect conflicts in `ConflictInboxView` (`#inbox`) and run `GET /api/v1/conflicts/{id}/risk-check` (`PolicyEngineService`).
3. `MANAGER`+ approval (`POST /api/v1/conflicts/{id}/approve`) triggers `ActionExecutorService.apply_approval`, atomically updating `Conflict`, `Document`, `WorkflowAction`s (GitHub PR, Jira issue, Slack notification, with `EventOutbox` retries if live calls fail), and `AuditLog`, then invalidating tenant/intelligence caches.

### 3. Grounded Chat
- `NLPChatEngine` (`POST /api/v1/chat`) detects conversational greetings vs. substantive queries, executes pre-LLM approval/rejection intents if requested, retrieves grounded context via `RAGEngineService.hybrid_search` + live DB state, and synthesizes answers using Gemini (or deterministic fallback).

---

## Core Concepts & Glossary
- **CanonicalEvent / CanonicalEventModel**: Provider-agnostic normalized event envelope with `idempotency_key`, `correlation_id`, and `organization_id`.
- **EventOutbox**: Transactional outbox table guaranteeing at-least-once publishing from PostgreSQL to Redis Streams.
- **EventProcessingState / EventDeadLetter**: Per-consumer-group idempotency tracking (`LIVE` / `REPLAY`) and poison-pill DLQ storage.
- **CompanyEvent**: Processed operational event stored for conflict detection, RAG, and timeline views.
- **Conflict / ConflictEvidence**: Detected contradiction between an official `Document` and newer `CompanyEvent`s, with `dedup_hash`, `recommended_update`, `recommended_diff`, and `approval_matrix`.
- **Layer 0–5**: Architectural layering from Layer 0 (Execution) up to Layer 5 (Auth, RBAC, Integrations).

---

## How to Run, Test, and Build
- **Backend API**: `cd fast_api_server && ../.venv/bin/python -m uvicorn app.main:app --host 0.0.0.0 --port 8000`
- **Background Worker**: `python -m fast_api_server.worker_main`
- **Frontend Dev**: `cd frontend && npm run dev`
- **Frontend Build**: `cd frontend && npm run build`
- **Backend Tests**: `cd fast_api_server && ../.venv/bin/pytest -q` (136 passed)

---

## Confirmed by User
- **Finalized Brand Name**: **C-Brain** (replacing historical references to *Company Brain OS* and *Axiom OS*).
- **Target Production Stack**:
  - **Frontend**: Cloudflare Pages (`frontend/` React + Vite static build)
  - **Backend**: Convex (planned migration target from current Python/FastAPI backend)
  - **Storage & Database**: Supabase (PostgreSQL + `pgvector` + object storage)
  - **Authentication**: BetterAuth (finalized; replacing `fast_api_server/app/auth/` on Convex)
  - **Monitoring & Analytics**: PostHog

---

## Still Unclear (Pending User Confirmation on Suggested Changes)
1. **Deployment Target & Neo4j**: Multiple platform configs exist (`fly.toml`, `railway.json`, `render.yaml`, `Procfile`). Suggested: standardize on **Fly.io** (`fly.toml` with `app` + `worker` processes) + Supabase Postgres (`pgvector`) + Redis, and either configure AuraDB (`NEO4J_URI`) or keep the SQL fallback.
2. **S3 / MinIO Telemetry Stub**: `fast_api_server/app/api/v1/endpoints/data_foundation.py` returns a static `"s3_minio"` block without an S3 client. Suggested: remove the stubbed `s3_minio` block from `/data-foundation` until object storage is actually implemented.
3. **Brand Name Cleanup**: Codebase still contains `Company Brain OS` (FastAPI title, `README.md`, `docs/`) and `Axiom` (`axiom_logo.jpg`, `axiom/fix-docs-*` branch prefix, UI copy). Suggested: rename user-facing titles/strings/branch prefixes to **C-Brain**.
4. **Unused Legacy Files**: `frontend/legacy/` and `fast_api_server/app/integrations/connectors/stubs.py` are no longer imported. Suggested: delete both after confirming no external scripts depend on them.
5. **Local Demo/Test Artifacts**: Root untracked files (`run_flow.py`, `final_slack_workspace.png`, `ngrok`, `company_brain.db`). Suggested: add them to `.gitignore` and remove `run_flow.py` (which contains personal credentials) from the workspace.

---

## Skipped Files
- `node_modules/`, `.git/`, `frontend/dist/`, `.venv/`, `__pycache__/`, `.pytest_cache/`, `*.pyc`, `*.db`, `*.png`, `*.jpg`, `frontend/package-lock.json`, `frontend/tsconfig.tsbuildinfo`, `ngrok` (dependencies, build artifacts, binaries, and media).
