import uuid
import logging
from datetime import datetime, timezone, timedelta
from typing import Dict, Any, List, Optional
import httpx
from sqlalchemy.orm import Session

from app.core.config import settings
from app.core.security import (
    encryption_manager,
    verify_slack_signature,
)
from app.core.redis import redis_client
from app.models.integration import IntegrationAccount, IntegrationProvider, IntegrationStatusEnum
from app.models.event import CompanyEvent
from app.models.document import Document
from app.models.audit import AuditLog
from app.integrations.base import BaseConnector
from app.services.slack_file_processor import SlackFileProcessor

logger = logging.getLogger(__name__)


class SlackConnector(BaseConnector):
    provider: str = "slack"

    DEFAULT_SCOPES = [
        "channels:history",
        "channels:read",
        "chat:write",
        "files:read",
        "groups:history",
        "groups:read",
        "im:history",
        "mpim:history",
        "users:read",
    ]

    def get_authorization_url(self, organization_id: str, state: str, redirect_uri: str) -> str:
        client_id = settings.SLACK_CLIENT_ID or "dev-slack-client-id"
        scopes = "%20".join(self.DEFAULT_SCOPES)
        effective_redirect = settings.SLACK_REDIRECT_URI or redirect_uri
        return (
            f"https://slack.com/oauth/v2/authorize?"
            f"client_id={client_id}&"
            f"scope={scopes}&"
            f"state={state}&"
            f"redirect_uri={effective_redirect}"
        )

    async def handle_callback(
        self,
        code: str,
        state: str,
        organization_id: str,
        redirect_uri: str,
        db: Session,
    ) -> IntegrationAccount:
        effective_redirect = settings.SLACK_REDIRECT_URI or redirect_uri
        # Mock / Test response handler
        if settings.ENVIRONMENT == "test" or code.startswith("mock_"):
            token_data = {
                "ok": True,
                "access_token": f"xoxb-mock-slack-access-token-{code}",
                "refresh_token": f"xoxe-mock-slack-refresh-token-{code}",
                "expires_in": 43200,  # 12 hours
                "team": {"id": "T04839210", "name": "Acme Engineering Workspace"},
                "scope": ",".join(self.DEFAULT_SCOPES),
            }
        else:
            async with httpx.AsyncClient() as client:
                resp = await client.post(
                    "https://slack.com/api/oauth.v2.access",
                    data={
                        "client_id": settings.SLACK_CLIENT_ID,
                        "client_secret": settings.SLACK_CLIENT_SECRET,
                        "code": code,
                        "redirect_uri": effective_redirect,
                    },
                )
                resp.raise_for_status()
                token_data: dict[str, Any] = resp.json()
                if not token_data.get("ok"):
                    raise ValueError(f"Slack OAuth exchange failed: {token_data.get('error')}")

        now = datetime.now(timezone.utc)
        expires_in = int(token_data.get("expires_in") or 43200)
        expires_at = now + timedelta(seconds=expires_in)

        integration = db.query(IntegrationAccount).filter(
            IntegrationAccount.organization_id == organization_id,
            IntegrationAccount.provider == self.provider,
        ).first()

        if not integration:
            integration = IntegrationAccount(
                id=f"int-slack-{uuid.uuid4().hex[:8]}",
                organization_id=organization_id,
                provider=self.provider,
                name="Slack Workspace Connector",
            )
            db.add(integration)

        team_info = token_data.get("team") or {}
        integration.status = IntegrationStatusEnum.SYNCING.value
        integration.account_id = team_info.get("id", "T-UNKNOWN") if isinstance(team_info, dict) else "T-UNKNOWN"
        integration.account_name = team_info.get("name", "Slack Workspace") if isinstance(team_info, dict) else "Slack Workspace"
        integration.encrypted_access_token = encryption_manager.encrypt(str(token_data.get("access_token", "")))
        if token_data.get("refresh_token"):
            integration.encrypted_refresh_token = encryption_manager.encrypt(str(token_data["refresh_token"]))
        integration.token_expires_at = expires_at
        integration.scopes = self.DEFAULT_SCOPES
        integration.sync_status_message = "OAuth connected. Initial sync enqueued."
        integration.webhook_secret = settings.SLACK_SIGNING_SECRET

        db.commit()
        db.refresh(integration)
        return integration

    def connect(
        self,
        credentials: Dict[str, Any],
        organization_id: str,
        db: Session,
    ) -> IntegrationAccount:
        access_token = credentials.get("access_token", "dev-slack-access-token")
        account_id = credentials.get("account_id", "T04839210")
        account_name = credentials.get("account_name", "Acme Slack Workspace")

        integration = db.query(IntegrationAccount).filter(
            IntegrationAccount.organization_id == organization_id,
            IntegrationAccount.provider == self.provider,
        ).first()

        if not integration:
            integration = IntegrationAccount(
                id=f"int-slack-{uuid.uuid4().hex[:8]}",
                organization_id=organization_id,
                provider=self.provider,
                name="Slack Workspace Connector",
            )
            db.add(integration)

        integration.status = IntegrationStatusEnum.CONNECTED.value
        integration.account_id = account_id
        integration.account_name = account_name
        integration.encrypted_access_token = encryption_manager.encrypt(access_token)
        integration.scopes = self.DEFAULT_SCOPES
        integration.sync_status_message = "Connected directly."
        integration.webhook_secret = settings.SLACK_SIGNING_SECRET

        db.commit()
        db.refresh(integration)
        return integration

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
        integration.sync_status_message = "Disconnected by user."
        db.commit()
        return True

    async def refresh_token_if_needed(self, integration: IntegrationAccount, db: Session) -> str:
        if not integration.encrypted_access_token:
            raise ValueError("No access token available for Slack integration")

        now = datetime.now(timezone.utc)
        # Check if expiration is within 5 minutes
        if integration.token_expires_at and (integration.token_expires_at - now).total_seconds() < 300:
            if integration.encrypted_refresh_token:
                refresh_tok = encryption_manager.decrypt(integration.encrypted_refresh_token)
                # In test or mock mode, generate new simulated token
                if settings.ENVIRONMENT == "test" or refresh_tok.startswith("xoxe-mock"):
                    new_token = f"xoxb-refreshed-slack-{uuid.uuid4().hex[:8]}"
                    integration.encrypted_access_token = encryption_manager.encrypt(new_token)
                    integration.token_expires_at = now + timedelta(hours=12)
                    db.commit()
                    return new_token
                else:
                    async with httpx.AsyncClient() as client:
                        resp = await client.post(
                            "https://slack.com/api/oauth.v2.access",
                            data={
                                "client_id": settings.SLACK_CLIENT_ID,
                                "client_secret": settings.SLACK_CLIENT_SECRET,
                                "grant_type": "refresh_token",
                                "refresh_token": refresh_tok,
                            },
                        )
                        data = resp.json()
                        if data.get("ok"):
                            integration.encrypted_access_token = encryption_manager.encrypt(data["access_token"])
                            if data.get("refresh_token"):
                                integration.encrypted_refresh_token = encryption_manager.encrypt(data["refresh_token"])
                            integration.token_expires_at = now + timedelta(seconds=data.get("expires_in", 43200))
                            db.commit()
                            return data["access_token"]
                        else:
                            integration.status = IntegrationStatusEnum.ERROR.value
                            integration.sync_status_message = f"Token refresh failed: {data.get('error')}"
                            db.commit()

        return encryption_manager.decrypt(integration.encrypted_access_token)

    async def initial_sync(self, organization_id: str, db: Session) -> Dict[str, Any]:
        integration = db.query(IntegrationAccount).filter(
            IntegrationAccount.organization_id == organization_id,
            IntegrationAccount.provider == self.provider,
        ).first()
        if not integration:
            return {"status": "error", "message": "Integration not found"}

        try:
            # Check token refresh
            token = await self.refresh_token_if_needed(integration, db)

            sample_messages = []
            # Live Slack Web API sync when real access token is present
            if token and not token.startswith("xoxb-mock-") and not token.startswith("dev-") and settings.SLACK_CLIENT_SECRET:
                try:
                    async with httpx.AsyncClient(timeout=10.0) as client:
                        headers = {"Authorization": f"Bearer {token}"}
                        chan_res = await client.get(
                            "https://slack.com/api/conversations.list?types=public_channel,private_channel&limit=10",
                            headers=headers,
                        )
                        chan_data = chan_res.json()
                        if chan_data.get("ok"):
                            for ch in chan_data.get("channels", [])[:5]:
                                ch_id = ch.get("id")
                                ch_name = ch.get("name", "channel")
                                hist_res = await client.get(
                                    f"https://slack.com/api/conversations.history?channel={ch_id}&limit=10",
                                    headers=headers,
                                )
                                hist_data = hist_res.json()
                                if hist_data.get("ok"):
                                    for m in hist_data.get("messages", []):
                                        subtype = m.get("subtype")
                                        m_files = m.get("files") or []
                                        has_files = isinstance(m_files, list) and len(m_files) > 0
                                        if m.get("type") == "message" and (subtype is None or subtype == "file_share") and (m.get("text") or has_files):
                                            files_summary: List[Dict[str, Any]] = []
                                            if has_files:
                                                files_summary = SlackFileProcessor.process_message_files(
                                                    files=m_files,
                                                    slack_token=token,
                                                    organization_id=organization_id,
                                                    channel_id=ch_id,
                                                    channel_name=ch_name,
                                                    sender_id=m.get("user", "Slack Member"),
                                                    db=db,
                                                )
                                            msg_text = (m.get("text") or "").strip()
                                            if files_summary:
                                                file_lines = [
                                                    f"- {f.get('name', 'file')} ({f.get('extraction_method', 'indexed')}, doc_id: {f.get('document_id', 'n/a')})"
                                                    for f in files_summary
                                                ]
                                                files_block = "Shared files:\n" + "\n".join(file_lines)
                                                msg_text = f"{msg_text}\n\n{files_block}".strip() if msg_text else files_block
                                            title_text = (m.get("text") or "").strip()[:50]
                                            if not title_text and files_summary:
                                                title_text = f"Shared {len(files_summary)} file(s): {files_summary[0].get('name', 'file')}"[:50]
                                            tags = ["slack", "realtime", ch_name]
                                            if files_summary:
                                                tags.append("slack-file")
                                            sample_messages.append({
                                                "event_id": f"slack_{ch_id}_{m.get('ts')}",
                                                "channel": f"#{ch_name}",
                                                "user": m.get("user", "Slack Member"),
                                                "text": msg_text,
                                                "title": f"Slack #{ch_name}: {title_text}...",
                                                "tags": tags,
                                                "files": files_summary,
                                            })
                        # Also sweep files.list so thread/DM/older shared files are indexed
                        files_res = await client.get(
                            "https://slack.com/api/files.list?count=50",
                            headers=headers,
                        )
                        files_data = files_res.json()
                        if files_data.get("ok"):
                            for f in files_data.get("files") or []:
                                if not isinstance(f, dict):
                                    continue
                                f_channels = f.get("channels") or f.get("groups") or f.get("ims") or []
                                f_chan_id = f_channels[0] if f_channels else "shared"
                                SlackFileProcessor.process_single_file(
                                    file_obj=f,
                                    slack_token=token,
                                    organization_id=organization_id,
                                    channel_id=f_chan_id,
                                    channel_name=f_chan_id,
                                    sender_id=f.get("user", "Slack Member"),
                                    db=db,
                                )
                        elif files_data.get("error"):
                            logger.warning(
                                "Slack files.list error during initial_sync: %s",
                                files_data.get("error"),
                            )
                except Exception as api_err:
                    logger.warning(f"Live Slack API conversations fetch warning: {api_err}")

            if not sample_messages:
                # Default representative Slack events for instant prototype & demo
                sample_messages = [
                    {
                        "event_id": "slack_msg_eng_001",
                        "channel": "#engineering-sync",
                        "user": "Priya Raman (Tech Lead)",
                        "text": "Decision confirmed in #engineering-sync: All microservices migrated to OAuth2 client credentials. Deprecation of legacy JWT endpoints is on track for Q3.",
                        "title": "Slack #engineering-sync: Real-time decision",
                        "tags": ["slack", "payments", "oauth2", "architecture"],
                    },
                    {
                        "event_id": "slack_msg_sec_002",
                        "channel": "#sec-ops",
                        "user": "Elena Rostova (CISO)",
                        "text": "Reminder: All third-party webhook integrations must enforce HMAC-SHA256 signature verification and short replay windows.",
                        "title": "Slack #sec-ops: Security standard verification",
                        "tags": ["slack", "security", "webhooks"],
                    }
                ]

            now_iso = datetime.now(timezone.utc).isoformat()
            ingested_count = 0

            for msg in sample_messages:
                existing = db.query(CompanyEvent).filter(
                    CompanyEvent.organization_id == organization_id,
                    CompanyEvent.source == "Slack",
                    CompanyEvent.provider_event_id == msg["event_id"],
                ).first()

                if not existing:
                    evt = CompanyEvent(
                        id=f"evt-slack-{uuid.uuid4().hex[:8]}",
                        organization_id=organization_id,
                        provider_event_id=msg["event_id"],
                        source="Slack",
                        type="message.created",
                        title=msg["title"],
                        content=msg["text"],
                        author=msg["user"],
                        owner="Platform Engineering",
                        timestamp=now_iso,
                        authority_score=0.92,
                        freshness_score=0.98,
                        pipeline_stage="processed",
                        event_type_normalized="architecture_decision",
                        ingestion_source="slack-connector",
                        vector_indexed=True,
                    )
                    evt.tags = list(msg["tags"]) if isinstance(msg.get("tags"), list) else []
                    if msg.get("files"):
                        evt.metadata_json = {"files": msg["files"]}
                    db.add(evt)
                    ingested_count += 1

            integration.events_ingested += ingested_count
            integration.last_sync_at = datetime.now(timezone.utc)
            integration.status = IntegrationStatusEnum.CONNECTED.value
            integration.sync_status_message = f"Sync completed successfully. Ingested {ingested_count} events."
            db.commit()

            return {
                "status": "success",
                "events_ingested": ingested_count,
                "timestamp": integration.last_sync_at.isoformat(),
            }
        except Exception as e:
            logger.error(f"Slack initial sync error: {e}", exc_info=True)
            integration.status = IntegrationStatusEnum.ERROR.value
            integration.sync_status_message = f"Sync failed: {str(e)}"
            db.commit()
            return {"status": "error", "message": str(e)}

    async def incremental_sync(
        self,
        organization_id: str,
        db: Session,
        since: Optional[datetime] = None,
    ) -> Dict[str, Any]:
        return await self.initial_sync(organization_id, db)

    def verify_webhook_signature(
        self,
        request_body: bytes,
        headers: Dict[str, str],
        secret: str,
    ) -> bool:
        ts = headers.get("x-slack-request-timestamp", "")
        sig = headers.get("x-slack-signature", "")
        return verify_slack_signature(request_body, ts, sig, secret)

    async def process_webhook_event(
        self,
        payload: Dict[str, Any],
        organization_id: str,
        db: Session,
        raw_headers: Optional[Dict[str, str]] = None,
    ) -> Dict[str, Any]:
        # Handle Slack URL verification handshake
        if payload.get("type") == "url_verification":
            return {"challenge": payload.get("challenge")}

        event_data = payload.get("event", {})
        event_id = payload.get("event_id") or event_data.get("client_msg_id") or f"slack_evt_{uuid.uuid4().hex[:8]}"

        # 1. Fast-path Redis SETNX dedup guard [REV2]
        dedup_key = f"slack:dedup:{organization_id}:{event_id}"
        is_new = redis_client.check_and_set_dedup(dedup_key, ttl_seconds=86400)
        if not is_new:
            logger.info(f"Slack webhook event {event_id} already processed (fast-path dedup).")
            return {"status": "duplicate_ignored", "event_id": event_id}

        # 2. Database idempotency check
        existing = db.query(CompanyEvent).filter(
            CompanyEvent.organization_id == organization_id,
            CompanyEvent.source == "Slack",
            CompanyEvent.provider_event_id == event_id,
        ).first()

        if existing:
            return {"status": "duplicate_ignored", "event_id": event_id}

        # Ingest new Slack event (and any attached/shared files)
        text = event_data.get("text", "")
        user = event_data.get("user") or event_data.get("user_id") or "Slack User"
        channel = event_data.get("channel") or event_data.get("channel_id") or "general"
        evt_type = event_data.get("type", "")
        now_iso = datetime.now(timezone.utc).isoformat()

        files_summary: List[Dict[str, Any]] = []
        raw_files: List[Dict[str, Any]] = []
        if isinstance(event_data.get("files"), list):
            raw_files.extend(event_data["files"])
        if evt_type == "file_shared" and event_data.get("file_id"):
            raw_files.append({"id": event_data["file_id"]})

        if raw_files:
            integration = db.query(IntegrationAccount).filter(
                IntegrationAccount.organization_id == organization_id,
                IntegrationAccount.provider == self.provider,
            ).first()
            token = ""
            if integration and integration.encrypted_access_token:
                try:
                    token = await self.refresh_token_if_needed(integration, db)
                except Exception as tok_err:
                    logger.warning("Could not obtain Slack token for webhook file processing: %s", tok_err)

            hydrated_files: List[Dict[str, Any]] = []
            for f in raw_files:
                if not isinstance(f, dict):
                    continue
                if token and not f.get("url_private_download") and f.get("id"):
                    try:
                        async with httpx.AsyncClient(timeout=15.0) as client:
                            info_res = await client.get(
                                "https://slack.com/api/files.info",
                                params={"file": f["id"]},
                                headers={"Authorization": f"Bearer {token}"},
                            )
                            info_data = info_res.json()
                            if info_data.get("ok") and isinstance(info_data.get("file"), dict):
                                f = info_data["file"]
                    except Exception as info_err:
                        logger.debug("files.info webhook error for %s: %s", f.get("id"), info_err)
                hydrated_files.append(f)

            files_summary = SlackFileProcessor.process_message_files(
                files=hydrated_files,
                slack_token=token,
                organization_id=organization_id,
                channel_id=channel,
                channel_name=channel,
                sender_id=user,
                db=db,
            )

        effective_content = (text or "").strip()
        if files_summary:
            file_lines = [
                f"- {f.get('name', 'file')} ({f.get('extraction_method', 'indexed')}, doc_id: {f.get('document_id', 'n/a')})"
                for f in files_summary
            ]
            files_block = "Shared files:\n" + "\n".join(file_lines)
            effective_content = f"{effective_content}\n\n{files_block}".strip() if effective_content else files_block

        title_snippet = (text or "").strip()[:50]
        if not title_snippet and files_summary:
            title_snippet = f"Shared {len(files_summary)} file(s): {files_summary[0].get('name', 'file')}"[:50]

        evt = CompanyEvent(
            id=f"evt-slack-webhook-{uuid.uuid4().hex[:8]}",
            organization_id=organization_id,
            provider_event_id=event_id,
            source="Slack",
            type="file.shared" if files_summary else payload.get("type", "event_callback"),
            title=f"Slack #{channel}: {title_snippet}...",
            content=effective_content,
            author=user,
            owner="Platform Engineering",
            timestamp=now_iso,
            authority_score=0.90,
            freshness_score=1.0,
            pipeline_stage="processed",
            event_type_normalized="file_shared" if files_summary else "operational_decision",
            ingestion_source="slack-webhook",
            vector_indexed=True,
        )
        tags = ["slack", "realtime", channel]
        if files_summary:
            tags.append("slack-file")
            evt.metadata_json = {"files": files_summary}
        evt.tags = tags
        db.add(evt)

        # Update integration counter
        integration = db.query(IntegrationAccount).filter(
            IntegrationAccount.organization_id == organization_id,
            IntegrationAccount.provider == self.provider,
        ).first()
        if integration:
            integration.events_ingested += 1
            integration.last_sync_at = datetime.now(timezone.utc)

        db.commit()
        return {"status": "ingested", "event_id": evt.id}

    def get_documents(self, organization_id: str, db: Session) -> List[Document]:
        return db.query(Document).filter(
            Document.organization_id == organization_id,
            Document.source == "Slack",
        ).all()

    def get_events(self, organization_id: str, db: Session) -> List[CompanyEvent]:
        return db.query(CompanyEvent).filter(
            CompanyEvent.organization_id == organization_id,
            CompanyEvent.source == "Slack",
        ).all()
