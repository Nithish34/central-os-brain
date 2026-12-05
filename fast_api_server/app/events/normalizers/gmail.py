from datetime import datetime, timezone
from typing import Dict, Any, Optional
from app.events.schemas import CanonicalEvent, ActorInfo, SourceInfo
from app.events.factory import create_canonical_event
from app.events.normalizers.base import BaseEventNormalizer


class GmailEventNormalizer(BaseEventNormalizer):
    provider: str = "gmail"

    def normalize(
        self,
        payload: Dict[str, Any],
        organization_id: str,
        headers: Optional[Dict[str, str]] = None,
        correlation_id: Optional[str] = None,
    ) -> CanonicalEvent:
        subject = payload.get("subject") or "Gmail Notification"
        body = payload.get("body") or payload.get("text") or payload.get("snippet") or ""
        sender = payload.get("from") or payload.get("sender") or "gmail-user@companybrain.local"
        email_id = str(payload.get("emailId") or payload.get("messageId") or payload.get("id") or "gmail-msg")

        return create_canonical_event(
            organization_id=organization_id,
            provider="gmail",
            event_type="email.received",
            actor=ActorInfo(id=sender, display_name=sender, email=sender if "@" in sender else None),
            source=SourceInfo(provider="gmail"),
            occurred_at=datetime.now(timezone.utc),
            payload={
                "title": f"Email: {subject}",
                "text": f"Subject: {subject}\n\n{body}",
                "subject": subject,
                "raw": payload,
            },
            external_event_id=email_id,
            correlation_id=correlation_id,
        )


gmail_normalizer = GmailEventNormalizer()
