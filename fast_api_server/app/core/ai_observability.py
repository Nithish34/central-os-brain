"""Shared, non-blocking context and capture helpers for AI Observability."""

from contextlib import contextmanager
from contextvars import ContextVar
from dataclasses import dataclass
from typing import Any, Iterator, Optional, Sequence
import uuid

from posthog import Posthog


@dataclass(frozen=True)
class AIObservabilityContext:
    """The trace metadata shared by all Gemini calls made for one unit of work."""

    client: Optional[Posthog]
    trace_id: str
    session_id: Optional[str]
    distinct_id: Optional[str]


_context: ContextVar[Optional[AIObservabilityContext]] = ContextVar(
    "posthog_ai_observability_context", default=None
)


@contextmanager
def ai_observability_context(
    client: Optional[Posthog],
    *,
    session_id: Optional[str],
    distinct_id: Optional[str] = None,
) -> Iterator[None]:
    """Scope one AI trace to a chat turn or an independently processed worker event."""
    token = _context.set(
        AIObservabilityContext(
            client=client,
            trace_id=str(uuid.uuid4()),
            session_id=session_id,
            distinct_id=distinct_id,
        )
    )
    try:
        yield
    finally:
        _context.reset(token)


def capture_generation(
    *,
    model: str,
    input_messages: Sequence[dict[str, Any]],
    output_text: Optional[str],
    latency: float,
    http_status: Optional[int] = None,
    input_tokens: Optional[int] = None,
    output_tokens: Optional[int] = None,
    error: Optional[str] = None,
    temperature: Optional[float] = None,
    max_tokens: Optional[int] = None,
) -> None:
    """Capture one native Gemini generation without affecting the model request."""
    context = _context.get()
    if context is None or context.client is None:
        return

    properties: dict[str, Any] = {
        "$ai_trace_id": context.trace_id,
        "$ai_session_id": context.session_id,
        "$ai_model": model,
        "$ai_provider": "gemini",
        "$ai_input": list(input_messages),
        "$ai_latency": latency,
    }
    if output_text is not None:
        properties["$ai_output_choices"] = [{"role": "assistant", "content": output_text}]
    if http_status is not None:
        properties["$ai_http_status"] = http_status
    if input_tokens is not None:
        properties["$ai_input_tokens"] = input_tokens
    if output_tokens is not None:
        properties["$ai_output_tokens"] = output_tokens
    if error is not None:
        properties["$ai_is_error"] = True
        properties["$ai_error"] = error
    if temperature is not None:
        properties["$ai_temperature"] = temperature
    if max_tokens is not None:
        properties["$ai_max_tokens"] = max_tokens

    context.client.capture_ai(
        event="$ai_generation",
        distinct_id=context.distinct_id,
        properties=properties,
    )


def capture_embedding(
    *,
    model: str,
    input_value: Any,
    latency: float,
    http_status: Optional[int] = None,
    input_tokens: Optional[int] = None,
    error: Optional[str] = None,
) -> None:
    """Capture one native Gemini embedding request without affecting indexing or retrieval."""
    context = _context.get()
    if context is None or context.client is None:
        return

    properties: dict[str, Any] = {
        "$ai_trace_id": context.trace_id,
        "$ai_session_id": context.session_id,
        "$ai_model": model,
        "$ai_provider": "gemini",
        "$ai_input": input_value,
        "$ai_latency": latency,
    }
    if http_status is not None:
        properties["$ai_http_status"] = http_status
    if input_tokens is not None:
        properties["$ai_input_tokens"] = input_tokens
    if error is not None:
        properties["$ai_is_error"] = True
        properties["$ai_error"] = error

    context.client.capture_ai(
        event="$ai_embedding",
        distinct_id=context.distinct_id,
        properties=properties,
    )
