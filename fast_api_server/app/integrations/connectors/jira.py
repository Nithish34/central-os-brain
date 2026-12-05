import json
from datetime import datetime, timezone
from typing import Any, Dict, Optional
import httpx
from sqlalchemy.orm import Session

from app.core.config import settings
from app.events.ingestion import EventIngestionService
from app.integrations.connectors.base_rest import OAuthRestConnector
from app.models.integration import IntegrationAccount


class JiraConnector(OAuthRestConnector):
    provider = "jira"
    display_name = "Atlassian Jira Cloud"
    auth_base_url = "https://auth.atlassian.com/authorize"
    token_url = "https://auth.atlassian.com/oauth/token"
    default_scopes = ["read:jira-work", "write:jira-work", "offline_access"]

    def _get_client_creds(self):
        return settings.JIRA_CLIENT_ID, settings.JIRA_CLIENT_SECRET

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
        base_url = (integration.account_id or settings.JIRA_BASE_URL or "").rstrip("/")

        synced = 0
        if base_url and settings.ENVIRONMENT != "test" and not token.startswith("jira-mock-"):
            try:
                async with httpx.AsyncClient(timeout=15.0) as client:
                    resp = await client.get(
                        f"{base_url}/rest/api/3/search",
                        headers={"Authorization": f"Bearer {token}", "Accept": "application/json"},
                        params={"maxResults": 15},
                    )
                    if resp.status_code == 200:
                        for issue in resp.json().get("issues", []):
                            EventIngestionService.normalize_and_ingest(
                                db=db,
                                provider="jira",
                                payload={"issue": issue, "webhookEvent": "jira:issue_synced"},
                                organization_id=organization_id,
                            )
                            synced += 1
            except Exception as exc:
                integration.sync_status_message = f"Jira sync error: {exc}"
                db.commit()
                return {"status": "error", "error": str(exc), "synced_count": synced}

        integration.last_sync_at = datetime.now(timezone.utc)
        integration.sync_status_message = f"Synced {synced} Jira issues."
        db.commit()
        return {"status": "success", "synced_count": synced}
