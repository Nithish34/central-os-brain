import json
import logging
from typing import Any, Dict, Optional
import httpx
from sqlalchemy.orm import Session

from app.core.config import settings
from app.core.security import encryption_manager
from app.models.integration import IntegrationAccount, IntegrationStatusEnum
from app.models.slack_connection import SlackConnection
from app.models.user import User

logger = logging.getLogger(__name__)


class JiraActionService:
    """Layer 0 Jira issue creation service with graceful simulated fallback."""

    @staticmethod
    def create_issue_sync(
        conflict_id: str,
        summary: str,
        description: str,
        owner: str,
        db: Optional[Session] = None,
        organization_id: str = "org-default",
    ) -> Dict[str, Any]:
        issue_key = f"{settings.JIRA_PROJECT_KEY}-{100 + (abs(hash(conflict_id)) % 900)}"
        base_url = (settings.JIRA_BASE_URL or "").rstrip("/")
        token: Optional[str] = None

        if settings.ENABLE_LIVE_WORKFLOW_ACTIONS and settings.ENVIRONMENT != "test" and db is not None:
            integration = (
                db.query(IntegrationAccount)
                .filter(
                    IntegrationAccount.organization_id == organization_id,
                    IntegrationAccount.provider == "jira",
                    IntegrationAccount.status == IntegrationStatusEnum.CONNECTED.value,
                )
                .first()
            )
            if integration and integration.encrypted_access_token:
                try:
                    token = encryption_manager.decrypt(integration.encrypted_access_token)
                except Exception:
                    token = None
                if not base_url and integration.account_id:
                    base_url = integration.account_id.rstrip("/")

        if settings.ENABLE_LIVE_WORKFLOW_ACTIONS and settings.ENVIRONMENT != "test" and token and base_url:
            try:
                with httpx.Client(timeout=15.0) as client:
                    resp = client.post(
                        f"{base_url}/rest/api/3/issue",
                        headers={
                            "Authorization": f"Bearer {token}",
                            "Accept": "application/json",
                            "Content-Type": "application/json",
                        },
                        json={
                            "fields": {
                                "project": {"key": settings.JIRA_PROJECT_KEY},
                                "summary": f"[Company Brain] {summary}"[:240],
                                "description": description,
                                "issuetype": {"name": "Task"},
                            }
                        },
                    )
                    if resp.status_code in (200, 201):
                        data = resp.json()
                        real_key = data.get("key", issue_key)
                        return {
                            "status": "success",
                            "issue_key": real_key,
                            "issue_url": f"{base_url}/browse/{real_key}",
                            "simulated": False,
                        }
            except Exception as exc:
                logger.warning(f"[JiraActionService] Live issue creation failed, falling back: {exc}")

        return {
            "status": "success",
            "issue_key": issue_key,
            "issue_url": f"{base_url or 'https://jira.companybrain.local'}/browse/{issue_key}",
            "simulated": True,
        }


class SlackNotificationService:
    """Layer 0 Slack owner notification service with graceful simulated fallback."""

    @staticmethod
    def notify_owner_sync(
        conflict_id: str,
        title: str,
        owner: str,
        recommended_update: str,
        db: Optional[Session] = None,
        organization_id: str = "org-default",
    ) -> Dict[str, Any]:
        message_text = (
            f"*[Company Brain OS]* Approved conflict `{conflict_id}` (*{title}*)\n"
            f"Owner: {owner}\nRecommended update: {recommended_update}"
        )

        if settings.ENABLE_LIVE_WORKFLOW_ACTIONS and settings.ENVIRONMENT != "test":
            if db is not None:
                slack_conn = (
                    db.query(SlackConnection)
                    .join(User, SlackConnection.user_id == User.id)
                    .filter(
                        User.organization_id == organization_id,
                        SlackConnection.is_active.is_(True),
                    )
                    .first()
                )
                bot_token = None
                if slack_conn and slack_conn.access_token:
                    try:
                        bot_token = encryption_manager.decrypt(slack_conn.access_token)
                    except Exception:
                        bot_token = None
                else:
                    slack_int = (
                        db.query(IntegrationAccount)
                        .filter(
                            IntegrationAccount.organization_id == organization_id,
                            IntegrationAccount.provider == "slack",
                            IntegrationAccount.status == IntegrationStatusEnum.CONNECTED.value,
                        )
                        .first()
                    )
                    if slack_int and slack_int.encrypted_access_token:
                        try:
                            bot_token = encryption_manager.decrypt(slack_int.encrypted_access_token)
                        except Exception:
                            bot_token = None

                if bot_token:
                    try:
                        from slack_sdk import WebClient

                        client = WebClient(token=bot_token)
                        channels_resp = client.conversations_list(limit=5, types="public_channel,private_channel")
                        channels = channels_resp.get("channels", [])
                        if channels:
                            ch_id = channels[0]["id"]
                            post_resp = client.chat_postMessage(channel=ch_id, text=message_text)
                            if post_resp.get("ok"):
                                return {
                                    "status": "success",
                                    "channel": ch_id,
                                    "ts": post_resp.get("ts"),
                                    "simulated": False,
                                }
                    except Exception as exc:
                        logger.warning(f"[SlackNotificationService] Bot notification failed: {exc}")

            if settings.SLACK_WEBHOOK_URL:
                try:
                    with httpx.Client(timeout=10.0) as client:
                        resp = client.post(settings.SLACK_WEBHOOK_URL, json={"text": message_text})
                        if resp.status_code in (200, 201):
                            return {"status": "success", "channel": "webhook", "simulated": False}
                except Exception as exc:
                    logger.warning(f"[SlackNotificationService] Webhook notification failed: {exc}")

        return {
            "status": "success",
            "channel": "simulated",
            "simulated": True,
        }
