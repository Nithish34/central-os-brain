from datetime import datetime, timezone
from unittest.mock import MagicMock, patch

import pytest

from app.core.config import settings
from app.events.factory import create_canonical_event
from app.events.normalizers.registry import NormalizerRegistry
from app.events.schemas import ActorInfo, SourceInfo
from app.integrations.registry import ConnectorRegistry
import app.integrations.connectors  # ensure connectors registered
from app.models.conflict import Conflict
from app.models.workflow import WorkflowAction
from app.services.layer0_execution.integrations_executor import (
    JiraActionService,
    SlackNotificationService,
)
from app.workers.workflow_worker import WorkflowWorker


@pytest.mark.parametrize(
    "provider,payload",
    [
        ("teams", {"id": "t1", "text": "Teams decision", "channelId": "eng", "from": {"id": "u1", "name": "Alice"}}),
        ("gmail", {"emailId": "gm1", "subject": "SLA update", "body": "30 days", "from": "ops@acme.com"}),
        ("jira", {"webhookEvent": "jira:issue_created", "issue": {"key": "PLAT-10", "fields": {"summary": "Update docs"}}}),
        ("notion", {"type": "page.updated", "page": {"id": "pg-1", "title": "Auth Spec", "content": "Use OAuth2"}}),
    ],
)
def test_normalizer_registry_covers_all_providers(provider, payload):
    normalizer = NormalizerRegistry.get(provider)
    assert normalizer is not None
    event = normalizer.normalize(payload=payload, organization_id="org-test")
    assert event.provider == provider
    assert event.organization_id == "org-test"


@pytest.mark.parametrize("provider", ["teams", "gmail", "jira", "notion"])
@pytest.mark.anyio
async def test_real_connectors_registered_and_handle_webhooks(provider, db, org_a):
    connector = ConnectorRegistry.get(provider)
    assert connector is not None
    assert "Stub" not in connector.__class__.__name__

    url = connector.get_authorization_url(org_a.id, "state-123", "http://localhost:8000/cb")
    assert "state-123" in url

    acc = connector.connect({"access_token": f"{provider}-tok-123"}, org_a.id, db)
    assert acc.provider == provider
    assert acc.status == "connected"

    res = await connector.process_webhook_event(
        payload={"id": f"{provider}-ev-1", "title": "Update", "text": "Hello"},
        organization_id=org_a.id,
        db=db,
    )
    assert res["status"] == "ingested"
    assert connector.disconnect(org_a.id, db) is True


def test_jira_and_slack_action_services_live_mocked(db, org_a):
    jira_resp = MagicMock()
    jira_resp.status_code = 201
    jira_resp.json.return_value = {"key": "PLAT-777"}

    with patch.object(settings, "ENABLE_LIVE_WORKFLOW_ACTIONS", True), patch.object(
        settings, "ENVIRONMENT", "production"
    ), patch.object(settings, "JIRA_BASE_URL", "https://acme.atlassian.net"), patch(
        "app.integrations.connectors.jira.JiraConnector"
    ):
        from app.models.integration import IntegrationAccount
        from app.core.security import encryption_manager

        db.add(
            IntegrationAccount(
                id="int-jira-live",
                organization_id=org_a.id,
                provider="jira",
                name="Jira",
                status="connected",
                encrypted_access_token=encryption_manager.encrypt("jira-secret-tok"),
            )
        )
        db.commit()

        with patch("httpx.Client.post", return_value=jira_resp):
            res = JiraActionService.create_issue_sync(
                conflict_id="conf-1",
                summary="Update auth docs",
                description="Use OAuth2",
                owner="Platform",
                db=db,
                organization_id=org_a.id,
            )
            assert res["simulated"] is False
            assert res["issue_key"] == "PLAT-777"

        slack_resp = MagicMock()
        slack_resp.status_code = 200
        with patch.object(settings, "SLACK_WEBHOOK_URL", "https://hooks.slack.com/services/T/B/X"), patch(
            "httpx.Client.post", return_value=slack_resp
        ):
            sres = SlackNotificationService.notify_owner_sync(
                conflict_id="conf-1",
                title="Auth Drift",
                owner="Platform",
                recommended_update="Use OAuth2",
                db=db,
                organization_id=org_a.id,
            )
            assert sres["simulated"] is False


def test_workflow_worker_handles_jira_and_slack_retries(db, org_a):
    conflict = Conflict(
        id="conf-wf-2",
        organization_id=org_a.id,
        title="Release Cadence",
        severity="medium",
        domain="Engineering",
        owner="SRE",
        status="approved",
        detected_by="agent-engineering",
    )
    db.add(conflict)
    db.flush()

    wf_jira = WorkflowAction(
        id="wf-conf-wf-2-jira",
        organization_id=org_a.id,
        conflict_id=conflict.id,
        layer="Layer 0 — Execution",
        tool="Jira",
        title="Task pending",
        description="Pending",
        status="completed",
        created_at=datetime.now(timezone.utc),
    )
    wf_slack = WorkflowAction(
        id="wf-conf-wf-2-slack",
        organization_id=org_a.id,
        conflict_id=conflict.id,
        layer="Layer 0 — Execution",
        tool="Slack",
        title="Notify pending",
        description="Pending",
        status="completed",
        created_at=datetime.now(timezone.utc),
    )
    db.add_all([wf_jira, wf_slack])
    db.commit()

    worker = WorkflowWorker()
    jira_ev = create_canonical_event(
        organization_id=org_a.id,
        provider="jira",
        event_type="workflow.jira.requested",
        actor=ActorInfo(id="action-executor", display_name="ActionExecutorService"),
        source=SourceInfo(provider="jira"),
        occurred_at=datetime.now(timezone.utc),
        payload={"conflict_id": conflict.id, "title": conflict.title, "owner": conflict.owner},
        external_event_id="wf-jira-conf-wf-2",
    )
    slack_ev = create_canonical_event(
        organization_id=org_a.id,
        provider="slack",
        event_type="workflow.slack.requested",
        actor=ActorInfo(id="action-executor", display_name="ActionExecutorService"),
        source=SourceInfo(provider="slack"),
        occurred_at=datetime.now(timezone.utc),
        payload={"conflict_id": conflict.id, "title": conflict.title, "owner": conflict.owner},
        external_event_id="wf-slack-conf-wf-2",
    )
    worker.process_event(jira_ev, "run_retry", db)
    worker.process_event(slack_ev, "run_retry", db)
    db.refresh(wf_jira)
    db.refresh(wf_slack)
    assert "Task created" in wf_jira.title
    assert "Owner notified via Slack" in wf_slack.title
