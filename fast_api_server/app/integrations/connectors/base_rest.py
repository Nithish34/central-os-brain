import hashlib
import hmac
import json
import logging
import uuid
from datetime import datetime, timedelta, timezone
from typing import Any, Dict, List, Optional
import httpx
from sqlalchemy.orm import Session

from app.core.config import settings
from app.core.security import encryption_manager
from app.events.ingestion import EventIngestionService
from app.integrations.base import BaseConnector
from app.models.integration import IntegrationAccount, IntegrationStatusEnum
from app.models.document import Document
from app.models.event import CompanyEvent

logger = logging.getLogger(__name__)


class OAuthRestConnector(BaseConnector):
    """
    Shared BaseConnector implementation for REST + OAuth2 SaaS providers
    (Teams, Gmail, Jira, Notion). Subclasses parameterize OAuth URLs, scopes,
    sync endpoints, and webhook verification.
    """

    provider: str = ""
    display_name: str = ""
    auth_base_url: str = ""
    token_url: str = ""
    default_scopes: List[str] = []

    def _get_client_creds(self) -> tuple[Optional[str], Optional[str]]:
        return None, None

    def get_authorization_url(self, organization_id: str, state: str, redirect_uri: str) -> str:
        client_id, _ = self._get_client_creds()
        scope_str = "%20".join(self.default_scopes)
        return (
            f"{self.auth_base_url}?"
            f"client_id={client_id or f'dev-{self.provider}-client-id'}&"
            f"response_type=code&"
            f"scope={scope_str}&"
            f"state={state}&"
            f"redirect_uri={redirect_uri}"
        )

    def _upsert_integration(
        self,
        db: Session,
        organization_id: str,
        access_token: str,
        refresh_token: Optional[str] = None,
        expires_in: Optional[int] = None,
        external_workspace_id: Optional[str] = None,
        metadata: Optional[Dict[str, Any]] = None,
        message: str = "Connected.",
    ) -> IntegrationAccount:
        integration = db.query(IntegrationAccount).filter(
            IntegrationAccount.organization_id == organization_id,
            IntegrationAccount.provider == self.provider,
        ).first()

        if not integration:
            integration = IntegrationAccount(
                id=f"int-{self.provider}-{uuid.uuid4().hex[:8]}",
                organization_id=organization_id,
                provider=self.provider,
                name=self.display_name,
            )
            db.add(integration)

        integration.encrypted_access_token = encryption_manager.encrypt(access_token)
        if refresh_token:
            integration.encrypted_refresh_token = encryption_manager.encrypt(refresh_token)
        if expires_in:
            integration.token_expires_at = datetime.now(timezone.utc) + timedelta(seconds=int(expires_in))
        if external_workspace_id:
            integration.account_id = external_workspace_id

        integration.status = IntegrationStatusEnum.CONNECTED.value
        integration.sync_status_message = message
        db.commit()
        db.refresh(integration)
        return integration

    async def handle_callback(
        self,
        code: str,
        state: str,
        organization_id: str,
        redirect_uri: str,
        db: Session,
    ) -> IntegrationAccount:
        client_id, client_secret = self._get_client_creds()
        if settings.ENVIRONMENT == "test" or code.startswith("mock_") or not (client_id and client_secret):
            token_data = {
                "access_token": f"{self.provider}-mock-access-{code}",
                "refresh_token": f"{self.provider}-mock-refresh-{code}",
                "expires_in": 3600,
            }
        else:
            async with httpx.AsyncClient(timeout=15.0) as client:
                resp = await client.post(
                    self.token_url,
                    data={
                        "grant_type": "authorization_code",
                        "client_id": client_id,
                        "client_secret": client_secret,
                        "code": code,
                        "redirect_uri": redirect_uri,
                    },
                )
                resp.raise_for_status()
                token_data = resp.json()

        return self._upsert_integration(
            db=db,
            organization_id=organization_id,
            access_token=token_data.get("access_token", f"{self.provider}-token"),
            refresh_token=token_data.get("refresh_token"),
            expires_in=token_data.get("expires_in", 3600),
            metadata={"oauth_connected": True},
            message=f"Connected to {self.display_name}.",
        )

    def connect(
        self,
        credentials: Dict[str, Any],
        organization_id: str,
        db: Session,
    ) -> IntegrationAccount:
        token = credentials.get("access_token") or credentials.get("api_token") or credentials.get("token")
        if not token:
            raise ValueError(f"Missing access_token or api_token for {self.provider}")
        extra_meta = {k: v for k, v in credentials.items() if k not in {"access_token", "api_token", "token", "refresh_token"}}
        return self._upsert_integration(
            db=db,
            organization_id=organization_id,
            access_token=str(token),
            refresh_token=credentials.get("refresh_token"),
            external_workspace_id=credentials.get("workspace_id") or credentials.get("base_url"),
            metadata=extra_meta,
            message=f"Connected to {self.display_name} via API credentials.",
        )

    def disconnect(self, organization_id: str, db: Session) -> bool:
        integration = db.query(IntegrationAccount).filter(
            IntegrationAccount.organization_id == organization_id,
            IntegrationAccount.provider == self.provider,
        ).first()
        if not integration:
            return False
        integration.status = IntegrationStatusEnum.DISCONNECTED.value
        integration.encrypted_access_token = None
        integration.encrypted_refresh_token = None
        integration.sync_status_message = "Disconnected."
        db.commit()
        return True

    async def refresh_token_if_needed(self, integration: IntegrationAccount, db: Session) -> str:
        if not integration.encrypted_access_token:
            return ""
        return encryption_manager.decrypt(integration.encrypted_access_token)

    def verify_webhook_signature(
        self,
        request_body: bytes,
        headers: Dict[str, str],
        secret: str,
    ) -> bool:
        sig = headers.get("x-hub-signature-256") or headers.get("x-webhook-signature") or ""
        if sig.startswith("sha256="):
            expected = "sha256=" + hmac.new(secret.encode("utf-8"), request_body, hashlib.sha256).hexdigest()
            return hmac.compare_digest(sig, expected)
        token = headers.get("x-verification-token") or headers.get("authorization", "").replace("Bearer ", "")
        if token and secret:
            return hmac.compare_digest(token, secret)
        return settings.ENVIRONMENT == "test"

    async def process_webhook_event(
        self,
        payload: Dict[str, Any],
        organization_id: str,
        db: Session,
        raw_headers: Optional[Dict[str, str]] = None,
    ) -> Dict[str, Any]:
        canonical, record, is_new, _ = EventIngestionService.normalize_and_ingest(
            db=db,
            provider=self.provider,
            payload=payload,
            organization_id=organization_id,
            raw_headers=raw_headers,
        )
        return {
            "status": "ingested" if is_new else "duplicate_ignored",
            "event_id": record.id,
            "provider": self.provider,
            "event_type": canonical.event_type,
        }

    def get_documents(self, organization_id: str, db: Session) -> List[Document]:
        return (
            db.query(Document)
            .filter(
                Document.organization_id == organization_id,
                Document.source.ilike(self.provider),
            )
            .all()
        )

    def get_events(self, organization_id: str, db: Session) -> List[CompanyEvent]:
        return (
            db.query(CompanyEvent)
            .filter(
                CompanyEvent.organization_id == organization_id,
                CompanyEvent.source.ilike(self.provider),
            )
            .all()
        )
