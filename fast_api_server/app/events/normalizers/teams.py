from datetime import datetime, timezone
from typing import Dict, Any, Optional
from app.events.schemas import CanonicalEvent, ActorInfo, SourceInfo
from app.events.factory import create_canonical_event
from app.events.types import EventType
from app.events.normalizers.base import BaseEventNormalizer


class TeamsEventNormalizer(BaseEventNormalizer):
    provider: str = "teams"

    def normalize(
        self,
        payload: Dict[str, Any],
        organization_id: str,
        headers: Optional[Dict[str, str]] = None,
        correlation_id: Optional[str] = None,
    ) -> CanonicalEvent:
        values = payload.get("value")
        item = values[0] if isinstance(values, list) and values else payload
        resource_data = item.get("resourceData", {}) if isinstance(item.get("resourceData"), dict) else {}

        from_info = item.get("from", {}) if isinstance(item.get("from"), dict) else {}
        actor_id = from_info.get("id") or resource_data.get("userId") or "teams-user"
        actor_name = from_info.get("name") or actor_id

        text = item.get("text") or resource_data.get("body") or item.get("body") or ""
        channel_id = item.get("channelId") or resource_data.get("channelId") or "general"
        team_id = item.get("teamId") or resource_data.get("teamId")
        external_id = str(item.get("id") or payload.get("id") or f"teams_{channel_id}")

        return create_canonical_event(
            organization_id=organization_id,
            provider="teams",
            event_type=EventType.MESSAGE_CREATED.value,
            actor=ActorInfo(id=actor_id, display_name=actor_name),
            source=SourceInfo(
                provider="teams",
                workspace_id=team_id,
                channel_id=channel_id,
            ),
            occurred_at=datetime.now(timezone.utc),
            payload={
                "title": f"Teams message in {item.get('channelName', channel_id)}",
                "text": str(text),
                "channel_id": channel_id,
                "raw": payload,
            },
            external_event_id=external_id,
            correlation_id=correlation_id,
        )


teams_normalizer = TeamsEventNormalizer()
