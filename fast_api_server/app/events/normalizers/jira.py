from datetime import datetime, timezone
from typing import Dict, Any, Optional
from app.events.schemas import CanonicalEvent, ActorInfo, SourceInfo
from app.events.factory import create_canonical_event
from app.events.normalizers.base import BaseEventNormalizer


class JiraEventNormalizer(BaseEventNormalizer):
    provider: str = "jira"

    def normalize(
        self,
        payload: Dict[str, Any],
        organization_id: str,
        headers: Optional[Dict[str, str]] = None,
        correlation_id: Optional[str] = None,
    ) -> CanonicalEvent:
        issue = payload.get("issue", {}) if isinstance(payload.get("issue"), dict) else {}
        fields = issue.get("fields", {}) if isinstance(issue.get("fields"), dict) else {}
        user = payload.get("user", {}) if isinstance(payload.get("user"), dict) else {}

        issue_key = issue.get("key") or payload.get("issue_key") or "JIRA-1"
        summary = fields.get("summary") or payload.get("summary") or payload.get("title") or f"Jira {issue_key}"
        description = fields.get("description") or payload.get("description") or payload.get("text") or ""
        if isinstance(description, dict):
            description = str(description)

        actor_name = user.get("displayName") or user.get("name") or payload.get("author") or "Jira User"
        actor_id = user.get("accountId") or actor_name
        webhook_event = payload.get("webhookEvent") or "jira:issue_updated"
        project_key = (fields.get("project") or {}).get("key") if isinstance(fields.get("project"), dict) else None

        return create_canonical_event(
            organization_id=organization_id,
            provider="jira",
            event_type=webhook_event,
            actor=ActorInfo(id=actor_id, display_name=actor_name),
            source=SourceInfo(
                provider="jira",
                workspace_id=project_key or "Jira",
                resource_url=issue.get("self"),
            ),
            occurred_at=datetime.now(timezone.utc),
            payload={
                "title": f"Jira {issue_key}: {summary}",
                "text": f"{summary}\n\n{description}".strip(),
                "issue_key": issue_key,
                "raw": payload,
            },
            external_event_id=f"{issue_key}:{webhook_event}",
            correlation_id=correlation_id,
        )


jira_normalizer = JiraEventNormalizer()
