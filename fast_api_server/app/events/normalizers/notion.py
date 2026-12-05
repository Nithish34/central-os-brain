from datetime import datetime, timezone
from typing import Dict, Any, Optional
from app.events.schemas import CanonicalEvent, ActorInfo, SourceInfo
from app.events.factory import create_canonical_event
from app.events.normalizers.base import BaseEventNormalizer


class NotionEventNormalizer(BaseEventNormalizer):
    provider: str = "notion"

    def normalize(
        self,
        payload: Dict[str, Any],
        organization_id: str,
        headers: Optional[Dict[str, str]] = None,
        correlation_id: Optional[str] = None,
    ) -> CanonicalEvent:
        page = payload.get("page", {}) if isinstance(payload.get("page"), dict) else payload
        page_id = str(page.get("id") or payload.get("entity", {}).get("id") or "notion-page")
        title = page.get("title") or payload.get("title") or f"Notion Page {page_id[:8]}"
        content = page.get("content") or payload.get("content") or payload.get("text") or title
        editor = page.get("last_edited_by") or {}
        editor_id = editor.get("id", "notion-editor") if isinstance(editor, dict) else str(editor)
        editor_name = editor.get("name", editor_id) if isinstance(editor, dict) else str(editor)
        event_type = payload.get("type") or "page.updated"

        return create_canonical_event(
            organization_id=organization_id,
            provider="notion",
            event_type=event_type,
            actor=ActorInfo(id=editor_id, display_name=editor_name),
            source=SourceInfo(
                provider="notion",
                workspace_id=payload.get("workspace_id") or "Notion",
                resource_url=page.get("url"),
            ),
            occurred_at=datetime.now(timezone.utc),
            payload={
                "title": str(title),
                "text": str(content),
                "page_id": page_id,
                "raw": payload,
            },
            external_event_id=f"{page_id}:{event_type}",
            correlation_id=correlation_id,
        )


notion_normalizer = NotionEventNormalizer()
