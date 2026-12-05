from datetime import datetime, timezone
from typing import Any, Dict, Optional
import httpx
from sqlalchemy.orm import Session

from app.core.config import settings
from app.events.ingestion import EventIngestionService
from app.integrations.connectors.base_rest import OAuthRestConnector
from app.models.integration import IntegrationAccount


class GmailConnector(OAuthRestConnector):
    provider = "gmail"
    display_name = "Gmail"
    auth_base_url = "https://accounts.google.com/o/oauth2/v2/auth"
    token_url = "https://oauth2.googleapis.com/token"
    default_scopes = ["https://www.googleapis.com/auth/gmail.readonly"]

    def _get_client_creds(self):
        return settings.GOOGLE_CLIENT_ID, settings.GOOGLE_CLIENT_SECRET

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
        if settings.ENVIRONMENT != "test" and not token.startswith("gmail-mock-"):
            try:
                async with httpx.AsyncClient(timeout=15.0) as client:
                    resp = await client.get(
                        "https://gmail.googleapis.com/gmail/v1/users/me/messages",
                        headers={"Authorization": f"Bearer {token}"},
                        params={"maxResults": 10},
                    )
                    if resp.status_code == 200:
                        for msg in resp.json().get("messages", []):
                            msg_id = msg.get("id")
                            detail = await client.get(
                                f"https://gmail.googleapis.com/gmail/v1/users/me/messages/{msg_id}",
                                headers={"Authorization": f"Bearer {token}"},
                                params={"format": "metadata", "metadataHeaders": ["Subject", "From"]},
                            )
                            if detail.status_code == 200:
                                data = detail.json()
                                headers_list = data.get("payload", {}).get("headers", [])
                                subj = next((h["value"] for h in headers_list if h["name"] == "Subject"), "Email")
                                sender = next((h["value"] for h in headers_list if h["name"] == "From"), "unknown")
                                EventIngestionService.normalize_and_ingest(
                                    db=db,
                                    provider="gmail",
                                    payload={
                                        "emailId": msg_id,
                                        "subject": subj,
                                        "from": sender,
                                        "snippet": data.get("snippet", ""),
                                    },
                                    organization_id=organization_id,
                                )
                                synced += 1
            except Exception as exc:
                integration.sync_status_message = f"Gmail sync error: {exc}"
                db.commit()
                return {"status": "error", "error": str(exc), "synced_count": synced}

        integration.last_sync_at = datetime.now(timezone.utc)
        integration.sync_status_message = f"Synced {synced} Gmail messages."
        db.commit()
        return {"status": "success", "synced_count": synced}
