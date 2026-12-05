from datetime import datetime, timezone
from typing import Any, Dict, Optional
import httpx
from sqlalchemy.orm import Session

from app.core.config import settings
from app.events.ingestion import EventIngestionService
from app.integrations.connectors.base_rest import OAuthRestConnector
from app.models.integration import IntegrationAccount


class NotionConnector(OAuthRestConnector):
    provider = "notion"
    display_name = "Notion"
    auth_base_url = "https://api.notion.com/v1/oauth/authorize"
    token_url = "https://api.notion.com/v1/oauth/token"
    default_scopes = []

    def _get_client_creds(self):
        return settings.NOTION_CLIENT_ID, settings.NOTION_CLIENT_SECRET

    async def initial_sync(self, organization_id: str, db: Session) -> Dict[str, Any]:
        return await self.incremental_sync(organization_id, db)

    async def incremental_sync(
        self,
        organization_id: str,
        db: Session,
        since: Optional[datetime] = None,
    ) -> Dict[str, Any]:
        integration = db.query(IntegrationAccount).filter(
            IntegrationAccount.organization_id == organization_id,
            IntegrationAccount.provider == self.provider,
        ).first()
        if not integration or not integration.encrypted_access_token:
            return {"status": "skipped", "reason": "not_connected", "synced_count": 0}

        token = await self.refresh_token_if_needed(integration, db)
        synced = 0
        if settings.ENVIRONMENT != "test" and not token.startswith("notion-mock-"):
            try:
                async with httpx.AsyncClient(timeout=15.0) as client:
                    resp = await client.post(
                        "https://api.notion.com/v1/search",
                        headers={
                            "Authorization": f"Bearer {token}",
                            "Notion-Version": "2022-06-28",
                            "Content-Type": "application/json",
                        },
                        json={"page_size": 15},
                    )
                    if resp.status_code == 200:
                        for page in resp.json().get("results", []):
                            page_id = page.get("id", "notion-page")
                            props = page.get("properties", {})
                            title = f"Notion {page.get('object', 'page')} {page_id[:8]}"
                            for prop in props.values():
                                if isinstance(prop, dict) and prop.get("type") == "title":
                                    items = prop.get("title", [])
                                    if items:
                                        title = "".join(t.get("plain_text", "") for t in items)
                                        break
                            EventIngestionService.normalize_and_ingest(
                                db=db,
                                provider="notion",
                                payload={
                                    "page": {
                                        "id": page_id,
                                        "title": title,
                                        "content": title,
                                        "url": page.get("url"),
                                    },
                                    "type": "page.synced",
                                },
                                organization_id=organization_id,
                            )
                            synced += 1
            except Exception as exc:
                integration.sync_status_message = f"Notion sync error: {exc}"
                db.commit()
                return {"status": "error", "error": str(exc), "synced_count": synced}

        integration.last_sync_at = datetime.now(timezone.utc)
        integration.sync_status_message = f"Synced {synced} Notion pages."
        db.commit()
        return {"status": "success", "synced_count": synced}
