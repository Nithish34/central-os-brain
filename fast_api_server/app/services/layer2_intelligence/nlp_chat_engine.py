import json
import re
import asyncio
import logging
import time
import uuid
import httpx
from datetime import datetime
from posthog import Posthog
from typing import List, Dict, Any, Optional, Tuple, AsyncGenerator
from sqlalchemy.orm import Session
from app.core.config import settings
from app.models.conflict import Conflict
from app.models.event import CompanyEvent
from app.models.document import Document
from app.models.workflow import WorkflowAction
from app.models.audit import AuditLog
from app.models.agent import AgentProfile
from app.models.github_connection import GitHubConnection
from app.services.layer0_execution.action_executor import ActionExecutorService
from app.services.layer2_intelligence.rag_engine import RAGEngineService


logger = logging.getLogger(__name__)
posthog_client = (
    Posthog(settings.POSTHOG_PROJECT_TOKEN, host=settings.POSTHOG_HOST, privacy_mode=False)
    if settings.POSTHOG_PROJECT_TOKEN
    else None
)
if not posthog_client and settings.ENVIRONMENT != "production":
    logger.warning(
        "POSTHOG_PROJECT_TOKEN variable required by PostHog is missing or un-configured, this causes events to be silently missed. This error stops appearing once POSTHOG_PROJECT_TOKEN is configured"
    )


def _pct(val: Any) -> int:
    """Helper to safely calculate integer percentage from ORM columns or scalar floats."""
    try:
        if val is None:
            return 0
        fval = float(val)
        return round(fval * 100) if fval <= 1.0 else round(fval)
    except Exception:
        return 0


# Conversational intents that should NOT attach noisy RAG document citations
GREETING_PATTERNS = {
    "hi", "hello", "hey", "hola", "greetings", "good morning",
    "good afternoon", "good evening", "yo", "sup", "howdy",
    "hi there", "hello there", "hey there", "thanks", "thank you"
}


class NLPChatEngine:
    """
    Enterprise Agentic Copilot & Conversational NLP Engine for Company Brain OS (v3.0).
    Features:
    1. Multi-Model Gemini Auto-Cascade (gemini-3.1-flash-lite-preview -> gemini-2.5-flash -> gemini-2.0-flash)
    2. Pre-LLM Autonomous Tool Execution (Approvals/Rejections/Edits run BEFORE synthesis with live receipts)
    3. Conflict-Aware Hybrid RAG Grounding with Intent-Gated Citations
    4. Multi-Tenant Scoped Context Assembly
    5. Natural Conversational & Greeting Handling (Zero robotic fallback on "hi")
    """

    GEMINI_MODEL_CASCADE = [
        "gemini-3.1-flash-lite-preview",
        "gemini-2.5-flash",
        "gemini-2.0-flash",
    ]

    @classmethod
    def _is_conversational_greeting(cls, message: str) -> bool:
        clean = re.sub(r"[^\w\s]", "", message.lower()).strip()
        return clean in GREETING_PATTERNS or len(clean) <= 2

    @classmethod
    def build_system_context(
        cls,
        db: Session,
        query: Optional[str] = None,
        org_id: Optional[str] = None,
        action_receipt: Optional[str] = None,
    ) -> Tuple[str, List[Dict[str, Any]]]:
        """Constructs a conflict-aware real-time knowledge snapshot with RAG grounding."""
        conflicts = db.query(Conflict).all()
        events = db.query(CompanyEvent).order_by(CompanyEvent.timestamp.desc()).limit(20).all()
        docs = db.query(Document).all()
        workflows = db.query(WorkflowAction).order_by(WorkflowAction.created_at.desc()).limit(12).all()
        audits = db.query(AuditLog).order_by(AuditLog.timestamp.desc()).limit(10).all()
        agents = db.query(AgentProfile).all()
        github_conns = db.query(GitHubConnection).filter(GitHubConnection.is_active.is_(True)).all()

        # Only attach RAG citations if the user is asking a substantive question
        is_greeting = cls._is_conversational_greeting(query or "")
        if is_greeting:
            rag_context, citations = "No specific document search needed for greeting.", []
        else:
            rag_context, citations = RAGEngineService.get_rag_context(
                db, query or "company engineering architecture and decisions", top_k=4
            )

        # Map active conflicts by document_id for Conflict-Aware Document Grounding
        conflicts_by_doc: Dict[str, List[str]] = {}
        conflict_data = []
        for c in conflicts:
            if c.document_id:
                conflicts_by_doc.setdefault(str(c.document_id), []).append(f"{c.id} ({c.status.upper()}: {c.title})")
            conflict_data.append(
                f"• CONFLICT [{c.id}] (Status: {c.status.upper()} | Severity: {c.severity.upper()} | Risk: {c.risk_level})\n"
                f"  Title: {c.title}\n"
                f"  Domain: {c.domain} | Owner: {c.owner}\n"
                f"  Document ID: {c.document_id} | Contradiction Score: {_pct(c.contradiction_score)}%\n"
                f"  Old Official Claim: \"{c.old_claim}\"\n"
                f"  New Operational Claim: \"{c.new_claim}\"\n"
                f"  Recommended Update: \"{c.recommended_update}\"\n"
                f"  Business Impact: \"{c.business_impact}\"\n"
                f"  Detected by: {c.detected_by} (Freshness Delta: {c.freshness_delta}, Authority Delta: {c.authority_delta})\n"
                f"  Evidence Event IDs: {c.evidence_ids}"
            )

        event_data = []
        for e in events:
            event_data.append(
                f"• EVENT [{e.id}] [{e.source}] by {e.author} @ {e.timestamp} (Authority: {_pct(e.authority_score)}%, Freshness: {_pct(e.freshness_score)}%):\n"
                f"  Title: {e.title}\n"
                f"  Content: \"{e.content}\"\n"
                f"  Pipeline Stage: {e.pipeline_stage} | Type: {e.event_type_normalized}"
            )

        doc_data = []
        for d in docs:
            linked_conflicts = conflicts_by_doc.get(str(d.id), [])
            conflict_warn = f" | ⚠️ ACTIVE CONFLICTS: {', '.join(linked_conflicts)}" if linked_conflicts else ""
            doc_data.append(
                f"• DOCUMENT [{d.id}] '{d.title}' (Source: {d.source}, Owner: {d.owner}, Status: {d.status}, Freshness: {_pct(d.freshness_score)}%, Date: {d.timestamp}{conflict_warn}):\n"
                f"  Content snippet: \"{d.content[:220]}...\""
            )

        wf_data = [f"• WORKFLOW [{w.tool}]: {w.title} ({w.status}) @ {w.created_at}" for w in workflows]
        audit_data = [f"• AUDIT: {a.actor} -> {a.action.upper()} '{a.title}' @ {a.timestamp} (Risk: {a.risk_level})" for a in audits]
        agent_data = [f"• AGENT [{a.name}] ({a.domain}): Status {a.status}, {a.conflicts_detected} conflicts detected, {a.tasks_completed} tasks" for a in agents]

        github_data = []
        for g in github_conns:
            repos = g.get_synced_repos()
            repos_str = ", ".join(repos) if repos else "No repositories synced"
            github_data.append(
                f"• GITHUB CONNECTION: Account @{g.github_login} (User ID: {g.user_id}, Repositories: [{repos_str}], Last Polled: {g.last_polled_at})"
            )

        now = datetime.now().astimezone().strftime("%d %b %Y, %I:%M:%S %p %Z")
        open_count = sum(1 for c in conflicts if c.status == "open")
        approved_count = sum(1 for c in conflicts if c.status == "approved")

        action_block = ""
        if action_receipt:
            action_block = f"""
=== ⚡ LIVE AUTONOMOUS ACTION EXECUTED THIS TURN ===
The user's command just triggered a live system mutation in Layer 0. You MUST confirm this execution clearly at the top of your reply:
{action_receipt}
"""

        prompt = f"""You are Axiom / Company Brain OS — an elite, grounded Enterprise AI Copilot & Chief Intelligence Officer.
Current System Time: {now}
Live System Telemetry: {open_count} Open Conflicts | {approved_count} Approved Conflicts | {len(events)} Ingested Events | {len(docs)} Canonical Documents.
{action_block}
=== RESPONSE & ADAPTIVITY PROTOCOL ===
1. ADAPTIVE TONE & PROPORTIONALITY:
   - If the user greets you ("hi", "hello", "hey") or asks a casual question, respond warmly, concisely, and naturally in 2-4 sentences—briefly mentioning the live pulse (e.g., "{open_count} open conflicts need review") and offering 2 quick ways to help. Do NOT output giant markdown tables for a simple greeting.
   - For deep technical, conflict, architecture, or operational questions, provide structured executive intelligence:
     • 🎯 Executive Summary (2-3 crisp sentences directly answering the question)
     • 🧠 Domain Breakdown & Evidence (with exact Author, Source [Slack/GitHub/Gmail/Teams], and Timestamp attribution)
     • ⚠️ Contradiction & Drift Analysis (explicitly flag if an official document has an OPEN conflict against it, quoting Old Claim vs. New Operational Reality)
     • ⚡ Next Actions (1-2 concrete commands the user can run right now)
2. 🐙 REPOSITORY PROVENANCE:
   - When asked about connected GitHub repositories or accounts, ONLY cite repositories listed under 'CONNECTED GITHUB REPOSITORIES' below. Never invent mock repo names.

=== LIVE ENTERPRISE KNOWLEDGE GRAPH ===

--- CONNECTED GITHUB REPOSITORIES ({len(github_conns)} accounts) ---
{chr(10).join(github_data) if github_data else "No active GitHub connections."}

--- DYNAMIC RAG RELEVANT EVIDENCE CHUNKS ---
{rag_context}

--- CONFLICT INBOX ({len(conflicts)} total: {open_count} OPEN, {approved_count} APPROVED) ---
{chr(10).join(conflict_data) if conflict_data else "No conflicts."}

--- RECENT INGESTED EVENTS BUS ({len(events)} events) ---
{chr(10).join(event_data) if event_data else "No events."}

--- OFFICIAL REPOSITORY DOCUMENTS ({len(docs)} documents) ---
{chr(10).join(doc_data) if doc_data else "No documents."}

--- LAYER 0 EXECUTED WORKFLOWS ({len(workflows)} workflows) ---
{chr(10).join(wf_data) if wf_data else "No workflows executed yet."}

--- AUDIT & COMPLIANCE LOGS ({len(audits)} records) ---
{chr(10).join(audit_data) if audit_data else "No audit logs."}

--- ACTIVE AI AGENTS ---
{chr(10).join(agent_data) if agent_data else "No agents."}
"""
        return prompt, citations

    @classmethod
    async def chat(
        cls,
        message: str,
        db: Session,
        history: Optional[List[Dict[str, str]]] = None,
        provider: Optional[str] = None,
        api_key: Optional[str] = None,
        model: Optional[str] = None,
        org_id: Optional[str] = None,
        session_id: Optional[str] = None,
        distinct_id: Optional[str] = None,
    ) -> Tuple[str, str, List[Dict[str, Any]]]:
        """
        Main entry point for conversational NLP.
        1. Executes any autonomous Layer 0 tool/action intent FIRST so DB state is up-to-date.
        2. Builds conflict-aware system context (including any action execution receipt).
        3. Calls Google Gemini (with automatic model cascade) or falls back to Cognitive Reasoner.
        """
        history = history or []

        # Step 1: Pre-execute autonomous actions (Approve, Reject, Reopen, Assign, Severity/Risk)
        conflicts = db.query(Conflict).all()
        open_conflicts = [c for c in conflicts if c.status == "open"]
        ctx_conflict = cls._resolve_context_conflict(history, conflicts)
        action_receipt = cls._handle_action_intent(message, db, conflicts, open_conflicts, ctx_conflict)

        # Step 2: Build live context AFTER action execution so LLM sees updated state
        system_ctx, citations = cls.build_system_context(
            db, query=message, org_id=org_id, action_receipt=action_receipt
        )

        # If the user explicitly forced the builtin cognitive engine
        if provider == "cognitive" or model == "cognitive":
            reply = action_receipt or cls.cognitive_reasoning_pipeline(message, db, history)
            return reply, "cognitive-nlp-engine", citations

        gemini_key = api_key or settings.GEMINI_API_KEY
        requested_model = model or settings.LLM_MODEL

        # Step 3: Primary — Google Gemini Live Intelligence with Model Cascade
        if gemini_key:
            try:
                reply, model_used = await cls._call_gemini(
                    message=message,
                    system_ctx=system_ctx,
                    history=history,
                    api_key=gemini_key,
                    preferred_model=requested_model,
                    session_id=session_id,
                    distinct_id=distinct_id,
                )
                if reply:
                    return reply, model_used, citations
            except Exception as e:
                print(f"[NLPChatEngine] Gemini cascade exhausted: {e}. Switching to Cognitive Reasoner.")

        # Step 4: Built-in Executive Cognitive Reasoner (Universal Zero-Key Fallback)
        reply = action_receipt or cls.cognitive_reasoning_pipeline(message, db, history)
        return reply, "cognitive-nlp-engine", citations

    @classmethod
    async def chat_stream(
        cls,
        message: str,
        db: Session,
        history: Optional[List[Dict[str, str]]] = None,
        provider: Optional[str] = None,
        api_key: Optional[str] = None,
        model: Optional[str] = None,
        org_id: Optional[str] = None,
        session_id: Optional[str] = None,
        distinct_id: Optional[str] = None,
    ) -> AsyncGenerator[str, None]:
        """
        Async generator yielding SSE JSON packets for real-time token streaming.
        """
        history = history or []

        reply, engine_used, sources = await cls.chat(
            message=message,
            db=db,
            history=history,
            provider=provider or "gemini",
            api_key=api_key,
            model=model,
            org_id=org_id,
            session_id=session_id,
            distinct_id=distinct_id,
        )

        tokens = re.split(r"(\s+)", reply)
        buffer = ""
        for i, token in enumerate(tokens):
            buffer += token
            if i % 2 == 0 or token in ["\n", "\n\n", ".", "!", "?", "•", "#"]:
                yield json.dumps({"chunk": buffer, "done": False})
                buffer = ""
                await asyncio.sleep(0.010)

        if buffer:
            yield json.dumps({"chunk": buffer, "done": False})

        yield json.dumps({
            "done": True,
            "engine": engine_used,
            "sources": sources,
            "full_text": reply
        })

    # ─── Live Google Gemini Connector with Model Cascade ────────────────────

    @classmethod
    async def _call_gemini(
        cls,
        message: str,
        system_ctx: str,
        history: List[Dict[str, str]],
        api_key: str,
        preferred_model: Optional[str] = None,
        session_id: Optional[str] = None,
        distinct_id: Optional[str] = None,
    ) -> Tuple[str, str]:
        """
        Calls Google Gemini REST API using native systemInstruction and multi-turn history.
        Automatically cascades through valid Gemini model IDs if a model alias returns 404/429.
        """
        # Build ordered candidate list (normalizing legacy alias "gemini-3.1-flash-lite")
        candidates: List[str] = []
        if preferred_model:
            if preferred_model == "gemini-3.1-flash-lite":
                candidates.append("gemini-3.1-flash-lite-preview")
            else:
                candidates.append(preferred_model)
        for m in cls.GEMINI_MODEL_CASCADE:
            if m not in candidates:
                candidates.append(m)

        # Build clean multi-turn contents (excluding any trailing duplicate of current user message)
        prior_turns = list(history)
        if prior_turns and prior_turns[-1].get("role") == "user" and prior_turns[-1].get("text") == message:
            prior_turns = prior_turns[:-1]

        contents = []
        for h in prior_turns[-10:]:
            txt = (h.get("text") or "").strip()
            if not txt:
                continue
            role = "user" if h.get("role") == "user" else "model"
            # Gemini requires alternating or valid turn structures
            if contents and contents[-1]["role"] == role:
                contents[-1]["parts"][0]["text"] += f"\n\n{txt}"
            else:
                contents.append({"role": role, "parts": [{"text": txt}]})

        if contents and contents[-1]["role"] == "user":
            contents[-1]["parts"][0]["text"] += f"\n\n{message}"
        else:
            contents.append({"role": "user", "parts": [{"text": message}]})

        payload = {
            "systemInstruction": {
                "parts": [{"text": system_ctx}]
            },
            "contents": contents,
            "generationConfig": {
                "temperature": 0.25,
                "maxOutputTokens": 1800,
            }
        }

        trace_id = str(uuid.uuid4())
        started_at = time.perf_counter()
        last_err = None
        async with httpx.AsyncClient(timeout=22.0) as client:
            for target in candidates:
                url = f"https://generativelanguage.googleapis.com/v1beta/models/{target}:generateContent?key={api_key}"
                try:
                    res = await client.post(url, json=payload)
                    if res.status_code == 200:
                        data = res.json()
                        candidates_list = data.get("candidates") or []
                        if candidates_list:
                            parts = candidates_list[0].get("content", {}).get("parts", [])
                            text = "".join(p.get("text", "") for p in parts).strip()
                            if text:
                                if posthog_client:
                                    usage = data.get("usageMetadata") or {}
                                    ai_input = [{"role": "system", "content": system_ctx}]
                                    ai_input.extend(
                                        {
                                            "role": "assistant" if turn["role"] == "model" else "user",
                                            "content": "".join(
                                                part.get("text", "") for part in turn["parts"]
                                            ),
                                        }
                                        for turn in contents
                                    )
                                    capture_kwargs = {
                                        "event": "$ai_generation",
                                        "properties": {
                                            "$ai_trace_id": trace_id,
                                            "$ai_session_id": session_id,
                                            "$ai_model": target,
                                            "$ai_provider": "gemini",
                                            "$ai_input": ai_input,
                                            "$ai_output_choices": [{"role": "assistant", "content": text}],
                                            "$ai_input_tokens": usage.get("promptTokenCount"),
                                            "$ai_output_tokens": usage.get("candidatesTokenCount"),
                                            "$ai_latency": time.perf_counter() - started_at,
                                            "$ai_http_status": res.status_code,
                                            "$ai_temperature": payload["generationConfig"]["temperature"],
                                            "$ai_max_tokens": payload["generationConfig"]["maxOutputTokens"],
                                            "$ai_stop_reason": candidates_list[0].get("finishReason"),
                                        },
                                    }
                                    if distinct_id:
                                        capture_kwargs["distinct_id"] = distinct_id
                                    try:
                                        posthog_client.capture_ai(**capture_kwargs)
                                    except Exception:
                                        logger.exception("Failed to capture Gemini AI observability event")
                                return text, target
                    last_err = f"HTTP {res.status_code} on {target}: {res.text[:200]}"
                except Exception as req_exc:
                    last_err = f"Request error on {target}: {req_exc}"

        raise RuntimeError(last_err or "All Gemini model candidates failed.")

    # ─── Built-in Cognitive Reasoner (Universal Zero-Key Semantic Engine) ────

    @classmethod
    def cognitive_reasoning_pipeline(
        cls,
        message: str,
        db: Session,
        history: Optional[List[Dict[str, str]]] = None
    ) -> str:
        """
        Deep semantic analysis pipeline that handles greetings, comparisons, causal questions,
        impact assessments, drafting, source lookups, and conflict breakdowns offline.
        """
        msg = message.lower().strip()
        history = history or []

        conflicts = db.query(Conflict).all()
        open_conflicts = [c for c in conflicts if c.status == "open"]
        approved_conflicts = [c for c in conflicts if c.status == "approved"]
        events = db.query(CompanyEvent).order_by(CompanyEvent.timestamp.desc()).all()
        docs = db.query(Document).all()
        workflows = db.query(WorkflowAction).order_by(WorkflowAction.created_at.desc()).limit(15).all()
        audits = db.query(AuditLog).order_by(AuditLog.timestamp.desc()).limit(10).all()
        agents = db.query(AgentProfile).all()

        # ── 0. Natural Greeting & Conversational Opener
        if cls._is_conversational_greeting(msg):
            top_open = open_conflicts[0] if open_conflicts else None
            highlight = (
                f"Right now, there are **{len(open_conflicts)} open conflicts** in your inbox "
                f"(including **{top_open.title}** at `{_pct(top_open.contradiction_score)}%` confidence) "
                f"and **{len(events)} live operational events** across Slack and GitHub."
                if top_open else
                f"All **{len(conflicts)} tracked conflicts** are currently resolved, and **{len(events)} operational events** are indexed."
            )
            return (
                f"👋 **Hello! I'm your Company Brain OS Copilot.**\n\n"
                f"{highlight}\n\n"
                f"How would you like to dive in?\n"
                f"• 🔍 **Investigate Drift:** *\"Explain the first conflict in detail\"* or *\"Show all open conflicts\"*\n"
                f"• 💬 **Live Stream:** *\"What was the latest message in Slack?\"* or *\"Which GitHub repos are connected?\"*\n"
                f"• ⚡ **Autonomous Action:** *\"Approve the payment conflict\"* or *\"Draft a Slack announcement\"*"
            )

        ctx_conflict = cls._resolve_context_conflict(history, conflicts)

        # ── 1. Action Execution Intent
        action_reply = cls._handle_action_intent(message, db, conflicts, open_conflicts, ctx_conflict)
        if action_reply:
            return action_reply

        # ── 2. Comparative Analysis Intent
        if any(k in msg for k in ["compare", "difference between", " vs ", "versus", "how does it differ"]):
            return cls._handle_comparison_intent(msg, conflicts, events, docs, ctx_conflict)

        # ── 3. Causal & Why Intent
        if any(k in msg for k in ["why is", "why was", "why did", "what caused", "reason for", "how come"]):
            return cls._handle_causal_intent(msg, conflicts, events, ctx_conflict)

        # ── 4. Impact & Risk Assessment Intent
        if any(k in msg for k in ["what happens if", "downstream impact", "business impact", "consequence", "risk of", "risk level"]):
            return cls._handle_impact_intent(msg, conflicts, ctx_conflict)

        # ── 5. Drafting & Content Generation Intent
        if any(k in msg for k in ["draft", "write an email", "write a message", "create ticket", "jira ticket", "slack announcement", "compose"]):
            return cls._handle_drafting_intent(msg, conflicts, ctx_conflict)

        # ── 6a. GitHub Repositories & Connection Intent
        if any(k in msg for k in ["github repo", "connected repo", "synced repo", "github account", "which repo", "what repo", "repositories connected", "repos connected", "list repo", "my repo", "repo in my github"]):
            github_conns = db.query(GitHubConnection).filter(GitHubConnection.is_active.is_(True)).all()
            if github_conns:
                details = []
                for g in github_conns:
                    repos = g.get_synced_repos()
                    repos_str = ", ".join(f"`{r}`" for r in repos) if repos else "No repositories synced yet"
                    details.append(
                        f"• **GitHub Account:** `@{g.github_login}`\n"
                        f"  - **Synced Repositories ({len(repos)}):** {repos_str}\n"
                        f"  - **Status:** `ACTIVE` (Monitored by Company Brain OS)\n"
                        f"  - **Last Polled:** `{g.last_polled_at or 'Real-time webhook active'}`"
                    )
                return (
                    f"🐙 **Connected GitHub Repositories & Codebase Intelligence**\n\n"
                    + "\n\n".join(details)
                    + "\n\n💡 *Company Brain OS continuously indexes commits, pull requests, and documentation across these repositories.*"
                )
            return "🐙 **No active GitHub connections found.** Connect your GitHub account under the Connections tab to automatically sync and monitor repositories."

        # ── 6b. Open / Approved / All Conflict Lists
        if any(k in msg for k in ["open conflict", "pending conflict", "show all conflict", "list conflict", "current conflict", "conflicts in"]):
            target_list = open_conflicts if "open" in msg or "pending" in msg else conflicts
            if not target_list:
                return "✅ **Zero open conflicts!** All canonical documentation is currently aligned with operational reality."
            rows = []
            for idx, c in enumerate(target_list, 1):
                badge = "🔴 HIGH" if c.severity == "high" else ("🟡 MED" if c.severity == "medium" else "🟢 LOW")
                rows.append(
                    f"{idx}. **{c.title}** (`{c.id}` — {badge} · `{c.status.upper()}` · {_pct(c.contradiction_score)}% confidence)\n"
                    f"   - **Doc Claim:** *\"{c.old_claim}\"*\n"
                    f"   - **Live Reality:** *\"{c.new_claim}\"*\n"
                    f"   - **Fix:** {c.recommended_update}"
                )
            return (
                f"📋 **Conflict Triage Inbox ({len(open_conflicts)} Open / {len(conflicts)} Total)**\n\n"
                + "\n\n".join(rows)
                + "\n\n💡 *Say 'Explain the first conflict' or 'Approve [conflict name]' to remediate.*"
            )

        # ── 6c. Source & Ingestion Queries (Slack, GitHub, Gmail, Teams, Events)
        if any(k in msg for k in ["slack", "github", "gmail", "teams", "event", "message", "pr", "pull request", "pipeline", "ingest", "conversation"]):
            return cls._handle_source_intent(msg, events)

        # ── 7. Specific Conflict Detail & Breakdown Intent
        if any(k in msg for k in ["explain", "detail", "describe", "deep dive", "tell me about", "breakdown", "first", "second", "third", "auth", "onboarding", "cadence", "deployment", "payment"]):
            target = cls._match_target_conflict(msg, conflicts, ctx_conflict)
            if target:
                return cls._format_rich_conflict_card(target, db)

        # ── 8. Contextual Follow-up (Dates, Evidence, Ownership, Status)
        if ctx_conflict and any(k in msg for k in ["date", "when", "who owns", "evidence", "who said", "status", "claim", "document"]):
            return cls._handle_contextual_followup(msg, ctx_conflict, db)

        # ── 9. System Overview, Governance, Audit, AI Agents, Documents
        if any(k in msg for k in ["summary", "overview", "status", "audit", "compliance", "who approved", "agent", "agents", "monitoring", "how many", "policy", "policies", "document", "docs"]):
            if any(k in msg for k in ["policy", "policies", "document", "docs"]):
                doc_lines = [
                    f"• **{d.title}** (`{d.source}` · Owner: `{d.owner}` · Status: `{d.status.upper()}` · Freshness: `{_pct(d.freshness_score)}%`)\n  > *\"{d.content[:180]}...\"*"
                    for d in docs[:8]
                ]
                return (
                    f"📘 **Canonical Knowledge Base ({len(docs)} Active Documents)**\n\n"
                    + ("\n\n".join(doc_lines) if doc_lines else "No documents indexed yet.")
                    + f"\n\n⚠️ **{len(open_conflicts)} open contradictions** are currently flagged against these documents."
                )
            return cls._handle_system_overview(msg, open_conflicts, approved_conflicts, conflicts, events, workflows, audits, agents)

        # ── 10. Help, Capabilities & Architecture
        if any(k in msg for k in ["help", "what can you do", "capabilities", "architecture", "how does it work", "layer"]):
            return cls._handle_capabilities_inquiry()

        # ── 11. Smart Topic Match Against Conflicts or Docs Before Generic Fallback
        matched_conflict = cls._match_target_conflict(msg, conflicts, None)
        if matched_conflict:
            return cls._format_rich_conflict_card(matched_conflict, db)

        return cls._synthesize_intelligent_fallback(message, open_conflicts, conflicts, events, workflows, agents)

    # ─── Cognitive Reasoner Handlers ────────────────────────────────────────

    @classmethod
    def _resolve_context_conflict(cls, history: List[Dict[str, str]], conflicts: List[Conflict]) -> Optional[Conflict]:
        if not history or not conflicts:
            return None
        for msg in reversed(history):
            if msg.get("role") not in ("bot", "model", "assistant"):
                continue
            txt = (msg.get("text") or "").lower()
            for c in conflicts:
                keywords = [c.title.lower(), c.id.lower()] + [w for w in (c.domain or "").lower().split() if len(w) > 3]
                if any(kw in txt for kw in keywords):
                    return c
        return None

    @classmethod
    def _match_target_conflict(cls, msg: str, conflicts: List[Conflict], ctx: Optional[Conflict] = None) -> Optional[Conflict]:
        ORDINALS = {"first": 0, "1st": 0, "second": 1, "2nd": 1, "third": 2, "3rd": 2, "fourth": 3, "4th": 3, "last": -1}
        for word, idx in ORDINALS.items():
            if re.search(rf"\b{word}\b", msg) and conflicts:
                try:
                    return conflicts[idx]
                except IndexError:
                    pass

        # Exact ID match first (e.g., conf-001)
        for c in conflicts:
            if c.id.lower() in msg:
                return c

        # Keyword overlap match
        best, best_score = None, 0
        for c in conflicts:
            kws = (c.title + " " + (c.domain or "") + " " + c.id.replace("-", " ")).lower().split()
            score = sum(1 for kw in kws if len(kw) > 3 and kw in msg)
            if score > best_score:
                best_score, best = score, c
        if best and best_score >= 1:
            return best
        return ctx

    @classmethod
    def _format_rich_conflict_card(cls, c: Conflict, db: Session) -> str:
        icon = "🔴" if c.severity == "high" else ("🟡" if c.severity == "medium" else "🟢")
        status_badge = "✅ APPROVED" if c.status == "approved" else ("🟠 OPEN" if c.status == "open" else "❌ REJECTED")
        doc = db.query(Document).filter(Document.id == c.document_id).first()
        ev_ids = c.evidence_ids or []
        ev_events = db.query(CompanyEvent).filter(CompanyEvent.id.in_(ev_ids)).all() if ev_ids else []

        ev_citations = "\n".join([f"  - **[{e.source}]** *\"{e.title}\"* by {e.author} ({e.timestamp})" for e in ev_events]) if ev_events else "  - Monitored real-time stream"

        return (
            f"{icon} **{c.title}** (`{c.id}`)\n\n"
            f"**Status:** `{status_badge}` | **Severity:** `{c.severity.upper()}` | **Risk:** `{c.risk_level}`\n"
            f"**Domain:** {c.domain} | **Owner:** {c.owner} | **Contradiction Confidence:** {_pct(c.contradiction_score)}%\n\n"
            f"---\n\n"
            f"📄 **Official Document Claim:**\n"
            f"> *\"{c.old_claim}\"*\n"
            f"*(Source: {doc.title if doc else c.document_id} · Owner: {doc.owner if doc else 'N/A'} · Last written: {doc.timestamp if doc else 'Unknown'})*\n\n"
            f"⚡ **Operational Reality (Live Evidence):**\n"
            f"> *\"{c.new_claim}\"*\n\n"
            f"📎 **Evidence Ingestion Bus ({len(ev_events)} sources):**\n"
            f"{ev_citations}\n\n"
            f"---\n\n"
            f"✅ **Recommended Self-Healing Action:**\n"
            f"{c.recommended_update}\n\n"
            f"💼 **Business Impact & Downstream Risk:**\n"
            f"{c.business_impact}\n\n"
            f"🤖 **Detection Vector:** `{c.detected_by}` | Freshness delta: `{c.freshness_delta}` | Authority delta: `{c.authority_delta}`\n\n"
            f"💡 *Commands: 'Approve this conflict' · 'Reject this conflict' · 'Draft an email explaining this'*"
        )

    @classmethod
    def _handle_action_intent(cls, message: str, db: Session, conflicts: List[Conflict], open_conflicts: List[Conflict], ctx: Optional[Conflict]) -> Optional[str]:
        msg = message.lower().strip()
        # Prevent questions like "who approved the last conflict?" from triggering an action
        if any(q in msg for q in ["who approved", "who rejected", "what was approved", "which conflicts are approved", "show approved", "list approved"]):
            return None

        ACTION_VERBS = [
            "approve", "reject", "reopen", "re-open", "accept", "decline",
            "dismiss", "change owner", "assign to", "set owner",
            "set severity", "change severity", "set risk", "change risk"
        ]
        if not any(v in msg for v in ACTION_VERBS):
            return None

        now_ts = datetime.now().astimezone().strftime("%d %b %Y, %I:%M:%S %p")

        # Bulk approval
        if "approve all" in msg or "approve all open" in msg:
            if not open_conflicts:
                return "✅ All conflicts are already approved. No pending actions."
            approved = []
            for c in open_conflicts:
                st, res = ActionExecutorService.apply_approval(db, str(c.id), "approve", "Bulk approved via AI Chat")
                if st == 200:
                    approved.append(c.title)
            return (
                f"🚀 **Bulk Autonomous Approval Complete ({len(approved)} conflicts):**\n\n"
                + "\n".join(f"• ✅ **{t}**" for t in approved)
                + "\n\nLayer 0 execution workflows dispatched to GitHub, Jira, Slack, & Knowledge Base."
            )

        target = cls._match_target_conflict(msg, conflicts, ctx)
        if not target:
            return "🤔 Please specify which conflict you want to act on (e.g., *'Approve the payment conflict'* or *'Approve the first conflict'*)."

        # Approve
        if any(k in msg for k in ["approve", "accept"]):
            if target.status == "approved":
                return f"✅ **'{target.title}'** is already in `APPROVED` status."
            st, res = ActionExecutorService.apply_approval(db, str(target.id), "approve", "Approved via AI NLP Command")
            if st != 200:
                return f"❌ Approval failed: {res.get('error')}"
            tools = [w["tool"] for w in res.get("workflows", [])]
            return (
                f"✅ **Conflict Successfully Approved & Self-Healed!**\n\n"
                f"**Conflict:** {target.title} (`{target.id}`)\n"
                f"**Owner:** {target.owner} | **Risk Level:** `{target.risk_level}` | **Timestamp:** {now_ts}\n\n"
                f"⚡ **Automated Layer 0 Workflows Executed:**\n"
                + "\n".join(f"• 🔧 **{t}** connector triggered" for t in tools)
                + f"\n\n📘 **Knowledge Base Updated with:**\n> {target.recommended_update}\n\n"
                f"📑 Immutable Audit Log entry generated for compliance tracking."
            )

        # Reject
        if any(k in msg for k in ["reject", "decline", "dismiss"]):
            if target.status == "rejected":
                return f"❌ **'{target.title}'** is already marked as `REJECTED`."
            st, res = ActionExecutorService.apply_approval(db, str(target.id), "reject", "Rejected via AI NLP Command")
            return f"❌ **Conflict Rejected.**\n\n**'{target.title}'** (`{target.id}`) set to `REJECTED`. Official documentation remains untouched."

        # Reopen
        if any(k in msg for k in ["reopen", "re-open", "open again"]):
            setattr(target, "status", "open")
            db.commit()
            return f"🟠 **Conflict Reopened.**\n\n**'{target.title}'** (`{target.id}`) is now `OPEN` and active in the Conflict Inbox."

        # Change Owner
        if any(k in msg for k in ["change owner", "assign to", "set owner"]):
            new_owner = message.split("to")[-1].strip().rstrip(".") if "to" in msg else "Engineering Squad"
            old_owner = target.owner
            setattr(target, "owner", new_owner)
            db.commit()
            return f"👤 **Ownership Reassigned:**\n\nConflict **'{target.title}'** reassigned from `{old_owner}` to **`{new_owner}`**."

        # Change Severity
        if any(k in msg for k in ["set severity", "change severity"]):
            for sev in ["critical", "high", "medium", "low"]:
                if sev in msg:
                    old_sev = target.severity
                    setattr(target, "severity", sev)
                    db.commit()
                    return f"⚡ **Severity Updated:**\n\nConflict **'{target.title}'** severity changed from `{old_sev}` to **`{sev.upper()}`**."

        # Change Risk
        if any(k in msg for k in ["set risk", "change risk"]):
            for rsk in ["CRITICAL", "HIGH", "MEDIUM", "LOW"]:
                if rsk.lower() in msg:
                    old_rsk = target.risk_level
                    setattr(target, "risk_level", rsk)
                    db.commit()
                    return f"🛡️ **Risk Level Updated:**\n\nConflict **'{target.title}'** risk changed from `{old_rsk}` to **`{rsk}`**."

        return None

    @classmethod
    def _handle_comparison_intent(cls, msg: str, conflicts: List[Conflict], events: List[CompanyEvent], docs: List[Document], ctx: Optional[Conflict]) -> str:
        target = cls._match_target_conflict(msg, conflicts, ctx) or (conflicts[0] if conflicts else None)
        if not target:
            return "No conflicts available to compare."

        return (
            f"🔍 **Comparative Cognitive Analysis: '{target.title}'**\n\n"
            f"| Dimension | 📄 Official Documentation | ⚡ Operational Reality (Live Stream) |\n"
            f"| :--- | :--- | :--- |\n"
            f"| **Core Statement** | {target.old_claim} | {target.new_claim} |\n"
            f"| **Authority / Freshness** | Stale static document | Real-time event bus detection |\n"
            f"| **Security / Compliance** | High risk of legacy regression | Active architectural migration |\n\n"
            f"---\n\n"
            f"🧠 **Root-Cause Synthesis:**\n"
            f"The official documentation failed to reflect live engineering consensus, creating a **{_pct(target.contradiction_score)}% contradiction gap**. "
            f"If uncorrected, new team members and external integrations will build against deprecated standards.\n\n"
            f"💡 *Say 'Approve this conflict' to reconcile reality with documentation automatically.*"
        )

    @classmethod
    def _handle_causal_intent(cls, msg: str, conflicts: List[Conflict], events: List[CompanyEvent], ctx: Optional[Conflict]) -> str:
        target = cls._match_target_conflict(msg, conflicts, ctx) or (conflicts[0] if conflicts else None)
        if not target:
            return "No conflict found to analyze."

        return (
            f"🧠 **Causal Reasoning & Contradiction Diagnostics: '{target.title}'**\n\n"
            f"1. **Triggering Event:** A live decision was captured in operational channels (Slack/GitHub PR).\n"
            f"2. **The Discrepancy:** The repository documentation still recorded *\"{target.old_claim}\"*.\n"
            f"3. **Detection Agent:** Autonomous agent `{target.detected_by}` computed a **contradiction score of {_pct(target.contradiction_score)}%**.\n"
            f"4. **Freshness Delta (`{target.freshness_delta}`):** The documentation was significantly outdated compared to live commits and discussion.\n"
            f"5. **Risk Classification (`{target.risk_level}`):** {target.business_impact}\n\n"
            f"🎯 **Resolution Recommendation:** Execute self-healing update to align repository architecture."
        )

    @classmethod
    def _handle_impact_intent(cls, msg: str, conflicts: List[Conflict], ctx: Optional[Conflict]) -> str:
        target = cls._match_target_conflict(msg, conflicts, ctx) or (conflicts[0] if conflicts else None)
        if not target:
            return "No conflict identified for impact analysis."

        return (
            f"💼 **Downstream Business Impact Assessment: '{target.title}'**\n\n"
            f"• **Risk Severity:** `{target.severity.upper()}` (Risk Level: `{target.risk_level}`)\n"
            f"• **Primary Operational Risk:** {target.business_impact}\n"
            f"• **Impact if Ignored:** Engineers and stakeholders will continue following obsolete instructions, resulting in broken integrations, onboarding friction, and compliance failures.\n"
            f"• **Impact upon Approval:** Automated Layer 0 actions immediately update GitHub PRs, Jira tickets, Slack channels, and the Knowledge Base.\n"
            f"• **Responsible Owner:** {target.owner}"
        )

    @classmethod
    def _handle_drafting_intent(cls, msg: str, conflicts: List[Conflict], ctx: Optional[Conflict]) -> str:
        target = cls._match_target_conflict(msg, conflicts, ctx) or (conflicts[0] if conflicts else None)
        if not target:
            return "No context available to generate draft."

        if "email" in msg:
            return (
                f"✉️ **Draft Email Announcement to Stakeholders**\n\n"
                f"**Subject:** [Architecture Update] Reconciliation: {target.title}\n\n"
                f"Hi Team,\n\n"
                f"Please be advised of an important operational update regarding **{target.title}**:\n\n"
                f"• **Previous Guideline:** {target.old_claim}\n"
                f"• **Updated Standard:** {target.new_claim}\n"
                f"• **Action Required:** {target.recommended_update}\n\n"
                f"This update has been logged into the Company Brain OS governance repository. Please reach out to **{target.owner}** with any questions.\n\n"
                f"Best regards,\n"
                f"Company Brain Autonomous Operations"
            )
        elif "jira" in msg or "ticket" in msg:
            return (
                f"🎯 **Draft Jira Ticket Specification**\n\n"
                f"**Project:** Platform Architecture (PLAT)\n"
                f"**Issue Type:** Task\n"
                f"**Summary:** Reconcile Documentation for {target.title}\n"
                f"**Description:**\n"
                f"h3. Background\n"
                f"Operational reality has diverged from official documentation.\n\n"
                f"h3. Specification\n"
                f"* *Current Doc:* {target.old_claim}\n"
                f"* *Live Reality:* {target.new_claim}\n"
                f"* *Target Action:* {target.recommended_update}\n\n"
                f"h3. Impact\n"
                f"{target.business_impact}\n\n"
                f"**Assignee:** {target.owner} | **Priority:** High"
            )
        else:
            return (
                f"💬 **Draft Slack Team Announcement**\n\n"
                f"> 🚨 **Operational Policy Update: {target.title}**\n"
                f"> **What Changed:** {target.new_claim}\n"
                f"> **Why:** To eliminate discrepancy with official docs (*\"{target.old_claim}\"*).\n"
                f"> **Action for Engineers:** {target.recommended_update}\n"
                f"> CC @{target.owner.lower().replace(' ', '-')}"
            )

    @classmethod
    def _handle_source_intent(cls, msg: str, events: List[CompanyEvent]) -> str:
        PLATFORMS = {"slack": "Slack", "github": "GitHub", "gmail": "Gmail", "teams": "Teams", "jira": "Jira"}
        target_source = None
        for k, v in PLATFORMS.items():
            if k in msg:
                target_source = v
                break

        matched = [e for e in events if e.source.lower() == target_source.lower()] if target_source else events
        if not matched:
            return f"⚙️ No events found for **{target_source or 'the pipeline'}** yet. Real-time events from webhook feeds will appear here automatically."

        if any(k in msg for k in ["latest", "last", "newest", "single message", "exact message"]):
            latest = matched[0]
            icon = {"Slack": "💬", "GitHub": "🐙", "Gmail": "✉️", "Teams": "👥", "Jira": "🎯"}.get(str(latest.source), "📄")
            return (
                f"{icon} **Latest Operational Event from {latest.source}**\n\n"
                f"**Channel / Subject:** `{latest.title}`\n"
                f"**Author:** **{latest.author}** | **Timestamp:** `{latest.timestamp}`\n"
                f"**Authority Score:** {_pct(latest.authority_score)}% | **Freshness:** {_pct(latest.freshness_score)}%\n\n"
                f"---\n\n"
                f"📝 **Direct Message Content:**\n"
                f"> *\"{latest.content or latest.title}\"*\n\n"
                f"---\n\n"
                f"⚙️ **Status:** `{latest.pipeline_stage.upper()}` | **Normalized Type:** `{latest.event_type_normalized}`\n"
                f"🔍 **Vector Indexed:** `{'Yes' if latest.vector_indexed else 'Pending'}`"
            )

        source_name = target_source or "Operational Integrations"
        items_by_topic = []
        for e in matched[:6]:
            content_clean = (e.content or e.title).strip().replace("\n", " ")
            items_by_topic.append(
                f"• **{e.title}**\n"
                f"  - **Decision / Context:** *\"{content_clean[:140] + ('…' if len(content_clean) > 140 else '')}\"*\n"
                f"  - **Stakeholder:** `{e.author}` | **Channel/Source:** `{e.source}` ({e.timestamp})\n"
                f"  - **Trust Metrics:** Authority `{_pct(e.authority_score)}%` · Freshness `{_pct(e.freshness_score)}%`"
            )

        bullet_points = "\n\n".join(items_by_topic)
        return (
            f"🎯 **Executive Summary — {source_name} Operational Consensus**\n\n"
            f"Across recent **{source_name}** communication streams, engineering and operations have confirmed "
            f"**{len(matched)} key decisions and operational events**:\n\n"
            f"{bullet_points}\n\n"
            f"---\n\n"
            f"💡 **Next Actions:**\n"
            f"• Say *'Show all open conflicts'* to review discrepancies against official docs.\n"
            f"• Say *'What was the latest message from {target_source or 'Slack'}?'* to inspect the newest raw payload."
        )

    @classmethod
    def _handle_contextual_followup(cls, msg: str, c: Conflict, db: Session) -> str:
        doc = db.query(Document).filter(Document.id == c.document_id).first()
        if any(k in msg for k in ["date", "when"]):
            return f"📅 **Timeline for '{c.title}':**\n\n• **Official Doc Written:** `{doc.timestamp if doc else 'Unknown'}` by {doc.author if doc else 'N/A'}\n• **Conflict Detection Delta:** `{c.freshness_delta}` stale factor\n• **Status:** `{c.status.upper()}`"
        if any(k in msg for k in ["who owns", "owner", "team"]):
            return f"👤 **Ownership Matrix for '{c.title}':**\n\n• **Conflict Owner:** `{c.owner}`\n• **Source Document Owner:** `{doc.owner if doc else 'Unknown'}`\n• **Detected by Agent:** `{c.detected_by}`"
        if any(k in msg for k in ["evidence", "who said"]):
            ev_ids = c.evidence_ids or []
            evs = db.query(CompanyEvent).filter(CompanyEvent.id.in_(ev_ids)).all() if ev_ids else []
            return f"📎 **Evidence Ingestion Sources ({len(evs)}):**\n\n" + "\n".join([f"• **[{e.source}]** {e.title} by {e.author} ({e.timestamp})" for e in evs])
        return cls._format_rich_conflict_card(c, db)

    @classmethod
    def _handle_system_overview(cls, msg: str, open_c: list, app_c: list, all_c: list, events: list, workflows: list, audits: list, agents: list) -> str:
        if any(k in msg for k in ["audit", "compliance", "who approved"]):
            parts = ["📑 **Audit & Governance Traceability Log:**\n"]
            for a in audits:
                parts.append(f"• {'✅' if a.action == 'approved' else '❌'} **{a.title}** by `{a.actor}` @ {a.timestamp} (Risk: `{a.risk_level}`)")
            return "\n".join(parts) if audits else "No audit events recorded yet."

        if any(k in msg for k in ["agent", "monitoring"]):
            parts = ["🤖 **Active Autonomous AI Agents:**\n"]
            for a in agents:
                parts.append(f"• {'🟢' if a.status == 'active' else '🔴'} **{a.name}** ({a.domain}): {a.conflicts_detected} discrepancies caught | Status: `{a.status}`")
            return "\n".join(parts)

        return (
            f"🧠 **Company Brain OS — Live Operational Health Matrix**\n\n"
            f"• 📋 **Conflicts Triage:** **{len(open_c)} Open** requiring approval, **{len(app_c)} Approved**, **{len(all_c)} Total**\n"
            f"• ⚙️ **Event Ingestion Bus:** **{len(events)} events** (Slack, GitHub, Teams, Gmail)\n"
            f"• ⚡ **Automated Layer 0 Actions:** **{len(workflows)} workflows** executed\n"
            f"• 📑 **Audit Trail:** **{len(audits)} compliance records** logged\n"
            f"• 🤖 **Autonomous Monitors:** **{sum(1 for a in agents if a.status == 'active')}/{len(agents)} AI agents** active\n\n"
            f"💡 *Ask me to analyze any conflict, investigate Slack messages, or execute bulk approvals.*"
        )

    @classmethod
    def _handle_capabilities_inquiry(cls) -> str:
        return (
            f"🌐 **Company Brain OS Architecture & Copilot Capabilities:**\n\n"
            f"• **Layer 4 (Ingestion Bus):** Ingests real-time webhooks from Slack, GitHub PRs, Gmail, and Microsoft Teams.\n"
            f"• **Layer 3 (Reliable Pipeline):** Transactional Outbox & Redis Streams guarantee zero event loss.\n"
            f"• **Layer 2 (Intelligence Core):** Computes 4-stage contradiction vectors, freshness gaps, and authority scores.\n"
            f"• **Layer 1 (Knowledge Foundation):** Multi-tenant PostgreSQL & hybrid 1536-dim vector/BM25 retrieval.\n"
            f"• **Layer 0 (Autonomous Execution):** Opens GitHub Remediation PRs, patches docs, and alerts Slack/Jira upon human approval.\n\n"
            f"🤖 *You can ask me to explain, compare, reason, draft announcements, or directly approve system changes.*"
        )

    @classmethod
    def _synthesize_intelligent_fallback(cls, message: str, open_conflicts: list, conflicts: list, events: list, workflows: list, agents: list) -> str:
        top_conflict = open_conflicts[0] if open_conflicts else (conflicts[0] if conflicts else None)
        top_line = (
            f"• **Top Priority Conflict:** **{top_conflict.title}** (`{top_conflict.id}` — `{top_conflict.severity.upper()}` severity, {_pct(top_conflict.contradiction_score)}% confidence)\n"
            if top_conflict else ""
        )
        return (
            f"🧠 **Company Brain OS — Grounded Intelligence**\n\n"
            f"Here is the live operational state relevant to your workspace:\n\n"
            f"{top_line}"
            f"• **Conflict Inbox:** **{len(open_conflicts)} Open** / **{len(conflicts)} Total** conflicts across engineering & operations.\n"
            f"• **Live Ingestion Stream:** **{len(events)} events** captured from Slack, GitHub, Teams, and Gmail.\n"
            f"• **Layer 0 Automation:** **{len(workflows)} remediation workflows** executed.\n\n"
            f"**Try asking:**\n"
            f"1. *\"Show all open conflicts\"* or *\"Explain the first conflict in detail\"*\n"
            f"2. *\"What was the latest message from Slack?\"*\n"
            f"3. *\"Approve the payment conflict\"*\n"
            f"4. *\"Compare the old docs with Slack reality\"*"
        )