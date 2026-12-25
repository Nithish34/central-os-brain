import logging
import uuid
from typing import Any, Dict, List, Optional

from posthog import Posthog

from app.core.config import settings

logger = logging.getLogger(__name__)

_client: Optional[Posthog] = None
_initialized: bool = False


def get_posthog_client() -> Optional[Posthog]:
    """Return a lazily initialized singleton PostHog client, or None if unconfigured."""
    global _client, _initialized
    if _initialized:
        return _client

    _initialized = True
    token = settings.POSTHOG_PROJECT_TOKEN
    if not token:
        if settings.ENVIRONMENT != "production":
            logger.warning(
                "POSTHOG_PROJECT_TOKEN is not configured; PostHog events will be skipped."
            )
        _client = None
        return None

    host = (settings.POSTHOG_HOST or "https://us.i.posthog.com").rstrip("/")
    _client = Posthog(
        token,
        host=host,
        privacy_mode=settings.POSTHOG_PRIVACY_MODE,
    )
    return _client


def capture_ai_generation(
    *,
    trace_id: str,
    model: str,
    provider: str = "gemini",
    latency_s: Optional[float] = None,
    http_status: Optional[int] = None,
    session_id: Optional[str] = None,
    distinct_id: Optional[str] = None,
    ai_input: Optional[List[Dict[str, Any]]] = None,
    ai_output_choices: Optional[List[Dict[str, Any]]] = None,
    input_tokens: Optional[int] = None,
    output_tokens: Optional[int] = None,
    temperature: Optional[float] = None,
    max_tokens: Optional[int] = None,
    stop_reason: Optional[str] = None,
    span_name: Optional[str] = None,
    extra_properties: Optional[Dict[str, Any]] = None,
) -> None:
    """Emit a `$ai_generation` event via PostHog AI Observability.

    When `settings.POSTHOG_PRIVACY_MODE` is True, prompt and completion contents
    (`$ai_input` and `$ai_output_choices`) are explicitly omitted so sensitive
    enterprise data is never sent to PostHog.
    """
    client = get_posthog_client()
    if client is None:
        return

    properties: Dict[str, Any] = {
        "$ai_trace_id": trace_id,
        "$ai_model": model,
        "$ai_provider": provider,
    }
    if session_id:
        properties["$ai_session_id"] = session_id
    if latency_s is not None:
        properties["$ai_latency"] = latency_s
    if http_status is not None:
        properties["$ai_http_status"] = http_status
    if input_tokens is not None:
        properties["$ai_input_tokens"] = input_tokens
    if output_tokens is not None:
        properties["$ai_output_tokens"] = output_tokens
    if temperature is not None:
        properties["$ai_temperature"] = temperature
    if max_tokens is not None:
        properties["$ai_max_tokens"] = max_tokens
    if stop_reason is not None:
        properties["$ai_stop_reason"] = stop_reason
    if span_name:
        properties["$ai_span_name"] = span_name

    # Manual capture sends supplied properties directly, so strip content explicitly in privacy mode.
    if not settings.POSTHOG_PRIVACY_MODE:
        if ai_input is not None:
            properties["$ai_input"] = ai_input
        if ai_output_choices is not None:
            properties["$ai_output_choices"] = ai_output_choices

    if extra_properties:
        properties.update(extra_properties)

    capture_kwargs: Dict[str, Any] = {
        "event": "$ai_generation",
        "properties": properties,
    }
    if distinct_id:
        capture_kwargs["distinct_id"] = distinct_id
    else:
        capture_kwargs["distinct_id"] = f"anon-{uuid.uuid4()}"

    try:
        client.capture_ai(**capture_kwargs)
    except Exception:
        logger.exception("Failed to capture PostHog $ai_generation event")


def shutdown_posthog() -> None:
    """Flush and cleanly shut down the PostHog background queue on app exit."""
    global _client, _initialized
    if _client is None:
        return
    try:
        _client.shutdown()
    except Exception:
        logger.exception("Failed to shut down PostHog client cleanly")
    finally:
        _client = None
        _initialized = False
