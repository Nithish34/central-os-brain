from datetime import datetime, timezone
from typing import Any, Dict, Optional
import httpx
from sqlalchemy.orm import Session

from app.core.config import settings
from app.events.ingestion import EventIngestionService
from app.integrations.connectors.base_rest import OAuthRestConnector
from app.models.integration import IntegrationAccount


class TeamsConnector(OAuthRestConnector):
    provider = "teams"
    display_name = "Microsoft Teams"
    auth_base_url = f"https://login.microsoftonline.com/{settings.MICROSOFT_TENANT_ID}/oauth2/v2.0/authorize"
    token_url = f"https://login.microsoftonline.com/{settings.MICROSOFT_TENANT_ID}/oauth2/v2.0/token"
    default_scopes = ["ChannelMessage.Read.All", "Team.ReadBasic.All", "offline_access"]

    def _get_client_creds(self):
        return settings.MICROSOFT_CLIENT_ID, settings.MICROSOFT_CLIENT_SECRET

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
        if settings.ENVIRONMENT != "test" and not token.startswith("teams-mock-"):
            try:
                async with httpx.AsyncClient(timeout=15.0) as client:
                    resp = await client.get(
                        "https://graph.microsoft.com/v1.0/me/joinedTeams",
                        headers={"Authorization": f"Bearer {token}"},
                    )
                    if resp.status_code == 200:
                        for team in resp.json().get("value", [])[:10]:
                            EventIngestionService.normalize_and_ingest(
                                db=db,
                                provider="teams",
                                payload={
                                    "id": f"team-{team.get('id')}",
                                    "teamId": team.get("id"),
                                    "channelName": team.get("displayName", "Teams"),
                                    "text": team.get("description") or f"Synced Teams workspace: {team.get('displayName')}",
                                },
                                organization_id=organization_id,
                            )
                            synced += 1
            except Exception as exc:
                integration.sync_status_message = f"Teams sync error: {exc}"
                db.commit()
                return {"status": "error", "error": str(exc), "synced_count": synced}

        integration.last_sync_at = datetime.now(timezone.utc)
        integration.sync_status_message = f"Synced {synced} Teams items."
        db.commit()
        return {"status": "success", "synced_count": synced}
