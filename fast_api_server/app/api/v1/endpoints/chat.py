from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.responses import StreamingResponse
from sqlalchemy.orm import Session
from pydantic import BaseModel
from datetime import datetime, timedelta, timezone
from typing import List, Optional
from collections import OrderedDict
import json
import uuid

from app.core.config import settings
from app.core.database import get_db
from app.core.ai_observability import ai_observability_context
from app.models.organization import Organization
from app.models.user import User
from app.auth.dependencies import get_optional_current_user
from app.models.chat_session import ChatSessionModel, ChatMessageModel
from app.services.layer2_intelligence.nlp_chat_engine import NLPChatEngine, GREETING_PATTERNS

router = APIRouter()

# ─── Database-Backed Write-Through Session Store ────────────────────────────
MAX_SESSIONS     = 200
SESSION_TTL_HRS  = 24
MAX_MSG_PER_SESS = 500

_sessions: OrderedDict = OrderedDict()


def _purge_expired():
    """Remove sessions idle for more than SESSION_TTL_HRS from memory cache."""
    cutoff = datetime.now(timezone.utc) - timedelta(hours=SESSION_TTL_HRS)
    expired = [k for k, v in _sessions.items() if v.get("last_active") and v["last_active"] < cutoff]
    for k in expired:
        del _sessions[k]


def _resolve_org_id(db: Session, current_user: Optional[User] = None) -> str:
    """Resolves the organization ID from user, or falls back to first active org."""
    if current_user and current_user.organization_id:
        return str(current_user.organization_id)
    org = db.query(Organization).filter(Organization.deactivated_at.is_(None)).first()
    if org:
        return str(org.id)
    return "org-default"


def _maybe_update_session_title(db: Session, session_id: str, sess: dict, message: str):
    """
    Auto-generates a meaningful session title from the first substantive user query
    (skips generic greetings like 'hi' or 'hello' so the sidebar stays clean).
    """
    current_title = sess.get("title")
    if current_title not in (None, "New Conversation", "", "hi", "hello", "hey"):
        return
    clean_msg = message.strip().replace("\n", " ")
    if clean_msg.lower().strip("?!., ") in GREETING_PATTERNS or len(clean_msg) <= 3:
        return
    new_title = (clean_msg[:42] + "…") if len(clean_msg) > 44 else clean_msg
    sess["title"] = new_title
    db_s = db.query(ChatSessionModel).filter(ChatSessionModel.id == session_id).first()
    if db_s:
        setattr(db_s, "title", new_title)


def _get_or_create_session(
    db: Session,
    session_id: Optional[str],
    org_id: Optional[str] = None,
    title: Optional[str] = None
) -> tuple[str, dict]:
    """
    Return (session_id, session_dict).
    Checks in-memory LRU cache -> Checks database -> Creates new DB record if unknown.
    """
    _purge_expired()
    now = datetime.now(timezone.utc)
    resolved_org_id = org_id or _resolve_org_id(db)

    if session_id and session_id in _sessions:
        sess = _sessions[session_id]
        sess["last_active"] = now
        if title:
            sess["title"] = title
        _sessions.move_to_end(session_id)
        return session_id, sess

    if session_id:
        db_sess = db.query(ChatSessionModel).filter(
            ChatSessionModel.id == session_id,
            ChatSessionModel.organization_id == resolved_org_id
        ).first()
        if not db_sess:
            db_sess = db.query(ChatSessionModel).filter(ChatSessionModel.id == session_id).first()

        if db_sess:
            db_messages = db.query(ChatMessageModel).filter(
                ChatMessageModel.session_id == session_id
            ).order_by(ChatMessageModel.timestamp.asc()).all()
            history = [
                {
                    "id": m.id,
                    "role": m.role,
                    "text": m.text,
                    "timestamp": m.timestamp.isoformat() if isinstance(m.timestamp, datetime) else str(m.timestamp),
                    "engine": m.engine,
                    "sources": m.sources,
                }
                for m in db_messages
            ]
            sess = {
                "title": str(db_sess.title or "New Conversation"),
                "history": history,
                "created_at": db_sess.created_at,
                "last_active": now,
                "organization_id": db_sess.organization_id,
            }
            setattr(db_sess, "last_active", now)
            if title:
                setattr(db_sess, "title", title)
                sess["title"] = title
            db.commit()
            _sessions[session_id] = sess
            return session_id, sess

    if len(_sessions) >= MAX_SESSIONS:
        _sessions.popitem(last=False)

    new_id = str(uuid.uuid4())
    new_title = title or "New Conversation"
    db_new_sess = ChatSessionModel(
        id=new_id,
        organization_id=resolved_org_id,
        title=new_title,
        created_at=now,
        last_active=now,
        message_count=0
    )
    db.add(db_new_sess)
    db.commit()

    sess = {
        "title": new_title,
        "history": [],
        "created_at": now,
        "last_active": now,
        "organization_id": resolved_org_id,
    }
    _sessions[new_id] = sess
    return new_id, sess


class CreateSessionRequest(BaseModel):
    title: Optional[str] = "New Conversation"


class RenameSessionRequest(BaseModel):
    title: str


class ChatMessage(BaseModel):
    role: str
    text: str


class ChatRequest(BaseModel):
    message: str
    session_id: Optional[str] = None
    provider: Optional[str] = "auto"
    model: Optional[str] = None
    api_key: Optional[str] = None
    history: Optional[List[ChatMessage]] = []


@router.post("", summary="Chat with the Company Brain OS Intelligence Assistant")
async def chat(
    req: ChatRequest,
    request: Request,
    db: Session = Depends(get_db),
    current_user: Optional[User] = Depends(get_optional_current_user),
):
    """
    Stateful AI chat with deep NLP, Conflict-Aware RAG, and LLM reasoning.
    """
    org_id = _resolve_org_id(db, current_user)
    session_id, sess = _get_or_create_session(db, req.session_id, org_id=org_id)
    history = sess["history"]

    _maybe_update_session_title(db, session_id, sess, req.message)

    # Snapshot prior history BEFORE appending current user message to avoid duplicate prompt injection
    prior_history = list(history)

    now = datetime.now(timezone.utc)
    now_iso = now.isoformat()

    user_msg_entry = {
        "role": "user",
        "text": req.message,
        "timestamp": now_iso
    }
    history.append(user_msg_entry)

    db_user_msg = ChatMessageModel(
        id=str(uuid.uuid4()),
        organization_id=org_id,
        session_id=session_id,
        role="user",
        text=req.message,
        timestamp=now
    )
    db.add(db_user_msg)

    posthog_client = getattr(request.app.state, "posthog", None)
    with ai_observability_context(
        posthog_client,
        session_id=session_id,
        distinct_id=str(current_user.id) if current_user else None,
    ):
        reply, engine_used, citations = await NLPChatEngine.chat(
            message=req.message,
            db=db,
            history=prior_history,
            provider=req.provider,
            api_key=req.api_key,
            model=req.model,
            org_id=org_id,
        )

    bot_now = datetime.now(timezone.utc)
    bot_now_iso = bot_now.isoformat()

    bot_msg_entry = {
        "role": "bot",
        "text": reply,
        "timestamp": bot_now_iso,
        "engine": engine_used,
        "sources": citations
    }
    history.append(bot_msg_entry)

    db_bot_msg = ChatMessageModel(
        id=str(uuid.uuid4()),
        organization_id=org_id,
        session_id=session_id,
        role="bot",
        text=reply,
        timestamp=bot_now,
        engine=engine_used,
    )
    db_bot_msg.sources = citations
    db.add(db_bot_msg)

    db_s = db.query(ChatSessionModel).filter(ChatSessionModel.id == session_id).first()
    if db_s:
        setattr(db_s, "message_count", len(history))
        setattr(db_s, "last_active", bot_now)
    db.commit()

    if len(history) > MAX_MSG_PER_SESS:
        sess["history"] = history[-MAX_MSG_PER_SESS:]

    if posthog_client:
        posthog_client.capture(
            "chat_message_completed",
            properties={
                "engine": engine_used,
                "input_length": len(req.message),
                "response_length": len(reply),
                "source_count": len(citations),
                "streamed": False,
            },
        )

    posthog_log_logger = getattr(request.app.state, "posthog_log_logger", None)
    if posthog_log_logger is not None:
        posthog_log_logger.info(
            "chat_completion_served",
            extra={"component": "chat", "engine": engine_used, "streamed": False},
        )

    return {
        "reply": reply,
        "engine_used": engine_used,
        "engine": engine_used,
        "session_id": session_id,
        "title": sess.get("title", "New Conversation"),
        "message_count": len(sess["history"]),
        "timestamp": bot_now_iso,
        "sources": citations
    }


@router.post("/stream", summary="Real-Time Server-Sent Events (SSE) chat streaming")
async def chat_stream_endpoint(
    req: ChatRequest,
    request: Request,
    db: Session = Depends(get_db),
    current_user: Optional[User] = Depends(get_optional_current_user),
):
    """
    Real-Time SSE Streaming Chat Endpoint.
    """
    org_id = _resolve_org_id(db, current_user)
    session_id, sess = _get_or_create_session(db, req.session_id, org_id=org_id)
    history = sess["history"]

    _maybe_update_session_title(db, session_id, sess, req.message)
    prior_history = list(history)

    now = datetime.now(timezone.utc)
    user_msg_entry = {"role": "user", "text": req.message, "timestamp": now.isoformat()}
    history.append(user_msg_entry)

    db_user_msg = ChatMessageModel(
        id=str(uuid.uuid4()),
        organization_id=org_id,
        session_id=session_id,
        role="user",
        text=req.message,
        timestamp=now
    )
    db.add(db_user_msg)
    db.commit()
    posthog_client = getattr(request.app.state, "posthog", None)

    async def sse_event_generator():
        accumulated_text = ""
        engine_used = "cognitive-nlp-engine"
        sources = []

        try:
            with ai_observability_context(
                posthog_client,
                session_id=session_id,
                distinct_id=str(current_user.id) if current_user else None,
            ):
                async for raw_json_str in NLPChatEngine.chat_stream(
                    message=req.message,
                    db=db,
                    history=prior_history,
                    provider=req.provider,
                    api_key=req.api_key,
                    model=req.model,
                    org_id=org_id,
                ):
                    payload = json.loads(raw_json_str)
                    if not payload.get("done"):
                        accumulated_text += payload.get("chunk", "")
                        yield f"data: {raw_json_str}\n\n"
                    else:
                        engine_used = payload.get("engine", "cognitive-nlp-engine")
                        sources = payload.get("sources", [])
                        accumulated_text = payload.get("full_text", accumulated_text)

                        bot_now = datetime.now(timezone.utc)
                        bot_msg_entry = {
                            "role": "bot",
                            "text": accumulated_text,
                            "timestamp": bot_now.isoformat(),
                            "engine": engine_used,
                            "sources": sources
                        }
                        history.append(bot_msg_entry)

                        db_bot_msg = ChatMessageModel(
                            id=str(uuid.uuid4()),
                            organization_id=org_id,
                            session_id=session_id,
                            role="bot",
                            text=accumulated_text,
                            timestamp=bot_now,
                            engine=engine_used
                        )
                        db_bot_msg.sources = sources
                        db.add(db_bot_msg)

                        db_s = db.query(ChatSessionModel).filter(ChatSessionModel.id == session_id).first()
                        if db_s:
                            setattr(db_s, "message_count", len(history))
                            setattr(db_s, "last_active", bot_now)
                        db.commit()

                        if posthog_client:
                            posthog_client.capture(
                                "chat_message_completed",
                                properties={
                                    "engine": engine_used,
                                    "input_length": len(req.message),
                                    "response_length": len(accumulated_text),
                                    "source_count": len(sources),
                                    "streamed": True,
                                },
                            )

                        completion_payload = {
                            "done": True,
                            "session_id": session_id,
                            "title": sess.get("title", "New Conversation"),
                            "engine": engine_used,
                            "sources": sources,
                            "full_text": accumulated_text,
                            "timestamp": bot_now.isoformat()
                        }
                        yield f"data: {json.dumps(completion_payload)}\n\n"

        except Exception as e:
            err_payload = {"done": True, "error": str(e), "chunk": f"\n⚠️ Error: {str(e)}"}
            yield f"data: {json.dumps(err_payload)}\n\n"

    return StreamingResponse(sse_event_generator(), media_type="text/event-stream")


@router.get("/models", summary="List supported NLP & LLM intelligence engines")
def get_supported_models():
    """Returns available LLM providers and currently active configuration status."""
    active_model = settings.LLM_MODEL or "gemini-3.1-flash-lite-preview"
    return {
        "active_default": active_model if settings.GEMINI_API_KEY else "cognitive-nlp-engine",
        "has_gemini_key": bool(settings.GEMINI_API_KEY),
        "models": [
            {
                "id": "gemini-3.1-flash-lite-preview",
                "name": "Google Gemini 3.1 Flash Lite (Active)",
                "provider": "gemini",
                "status": "ready" if settings.GEMINI_API_KEY else "needs_key",
                "description": "High-efficiency real-time multimodal reasoning with enterprise state grounding."
            },
            {
                "id": "gemini-2.5-flash",
                "name": "Google Gemini 2.5 Flash",
                "provider": "gemini",
                "status": "ready" if settings.GEMINI_API_KEY else "needs_key",
                "description": "Balanced low-latency enterprise reasoning and tool orchestration."
            },
            {
                "id": "cognitive",
                "name": "Universal Zero-Key Offline Reasoner (Built-in Fallback)",
                "provider": "builtin",
                "status": "ready",
                "description": "Full semantic parsing, causal analysis, comparisons, and action orchestration without external APIs."
            }
        ]
    }


@router.post("/sessions/new", summary="Create a new conversation session")
def create_new_session(
    request: Request,
    req: Optional[CreateSessionRequest] = None,
    db: Session = Depends(get_db),
    current_user: Optional[User] = Depends(get_optional_current_user),
):
    org_id = _resolve_org_id(db, current_user)
    title = req.title if req and req.title else "New Conversation"
    session_id, sess = _get_or_create_session(db, None, org_id=org_id, title=title)
    posthog_client = getattr(request.app.state, "posthog", None)
    if posthog_client:
        posthog_client.capture("chat_session_created")
    return {
        "session_id": session_id,
        "title": sess["title"],
        "message_count": len(sess["history"]),
        "created_at": sess["created_at"].isoformat() if isinstance(sess["created_at"], datetime) else str(sess["created_at"]),
        "last_active": sess["last_active"].isoformat() if isinstance(sess["last_active"], datetime) else str(sess["last_active"]),
        "history": sess["history"]
    }


@router.get("/sessions", summary="List all saved conversation sessions")
def list_sessions(
    db: Session = Depends(get_db),
    current_user: Optional[User] = Depends(get_optional_current_user),
):
    _purge_expired()
    org_id = _resolve_org_id(db, current_user)

    db_sessions = db.query(ChatSessionModel).filter(
        ChatSessionModel.organization_id == org_id,
        ChatSessionModel.is_archived == False
    ).order_by(ChatSessionModel.last_active.desc()).all()

    sessions_list = []
    for s in db_sessions:
        last_msg = db.query(ChatMessageModel).filter(ChatMessageModel.session_id == s.id).order_by(ChatMessageModel.timestamp.desc()).first()
        raw_text = str(last_msg.text) if last_msg and last_msg.text else ""
        preview_text = (raw_text[:75] + "…") if len(raw_text) > 75 else raw_text

        sessions_list.append({
            "session_id": s.id,
            "title": s.title,
            "message_count": s.message_count,
            "preview": preview_text,
            "created_at": s.created_at.isoformat() if isinstance(s.created_at, datetime) else str(s.created_at),
            "last_active": s.last_active.isoformat() if isinstance(s.last_active, datetime) else str(s.last_active),
        })

    return {
        "total": len(sessions_list),
        "sessions": sessions_list
    }


@router.get("/session/{session_id}", summary="Get full conversation history for a session")
def get_session(
    session_id: str,
    db: Session = Depends(get_db),
    current_user: Optional[User] = Depends(get_optional_current_user),
):
    org_id = _resolve_org_id(db, current_user)
    session_id, sess = _get_or_create_session(db, session_id, org_id=org_id)
    return {
        "session_id": session_id,
        "title": sess.get("title", "New Conversation"),
        "message_count": len(sess["history"]),
        "created_at": sess["created_at"].isoformat() if isinstance(sess["created_at"], datetime) else str(sess["created_at"]),
        "last_active": sess["last_active"].isoformat() if isinstance(sess["last_active"], datetime) else str(sess["last_active"]),
        "history": sess["history"]
    }


@router.patch("/session/{session_id}", summary="Rename a chat session")
def rename_session(session_id: str, req: RenameSessionRequest, db: Session = Depends(get_db)):
    db_s = db.query(ChatSessionModel).filter(ChatSessionModel.id == session_id).first()
    if not db_s:
        raise HTTPException(status_code=404, detail="Session not found.")

    clean_title = req.title.strip()
    setattr(db_s, "title", clean_title)
    db.commit()

    if session_id in _sessions:
        _sessions[session_id]["title"] = clean_title

    return {"ok": True, "session_id": session_id, "title": clean_title}


@router.delete("/session/{session_id}", summary="Delete a chat session entirely")
def delete_session(session_id: str, db: Session = Depends(get_db)):
    deleted = False
    db_s = db.query(ChatSessionModel).filter(ChatSessionModel.id == session_id).first()
    if db_s:
        db.delete(db_s)
        db.commit()
        deleted = True

    if session_id in _sessions:
        del _sessions[session_id]
        deleted = True

    return {"ok": deleted, "session_id": session_id, "deleted": deleted}