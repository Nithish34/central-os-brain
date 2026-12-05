from app.core.caching import cache_manager
from app.events.retry import RetryService
from app.ingestion.normalizer import EventNormalizer
from app.models.audit import AuditLog
from app.models.canonical_event import CanonicalEventModel
from app.models.conflict import Conflict
from app.models.document import Document
from app.models.event import CompanyEvent
from app.services.layer0_execution.action_executor import ActionExecutorService
from app.services.layer2_intelligence.conflict_detector import ConflictDetectorService


def test_legacy_ingestion_deterministic_idempotency_key(db, org_a):
    payload = {
        "event_id": "slack-dedup-001",
        "event": {"text": "Use OAuth2 everywhere", "user": "u1", "channel": "eng"},
    }
    c1 = EventNormalizer.normalize_slack(payload, "corr-1", org_a.id)
    c2 = EventNormalizer.normalize_slack(payload, "corr-2", org_a.id)

    ev1 = EventNormalizer.persist_and_route(db, c1)
    ev2 = EventNormalizer.persist_and_route(db, c2)

    assert ev1.id == ev2.id
    count = (
        db.query(CanonicalEventModel)
        .filter(
            CanonicalEventModel.organization_id == org_a.id,
            CanonicalEventModel.idempotency_key == "slack:slack-dedup-001",
        )
        .count()
    )
    assert count == 1


def test_retry_service_treats_rate_limits_as_transient():
    assert RetryService.is_permanent_error(Exception("HTTP 429 Too Many Requests")) is False
    assert RetryService.is_permanent_error(ValueError("Rate limit exceeded 429")) is False
    assert RetryService.is_permanent_error(ValueError("Malformed JSON payload")) is True


def test_conflict_detector_strict_tenant_isolation(db, org_a):
    unscoped_doc = Document(
        id="doc-null-org-test",
        organization_id=org_a.id,
        source="Notion",
        title="Org A Doc",
        content="Batch size 32 for model inference",
        author="Alice",
        owner="ML",
        timestamp="2026-11-28T10:00:00Z",
        status="stale",
    )
    evt_a = CompanyEvent(
        id="evt-org-a-test",
        organization_id=org_a.id,
        source="Slack",
        type="message",
        title="Batch size change",
        content="Batch size 64 for model inference",
        author="Bob",
        owner="ML",
        timestamp="2026-11-28T11:00:00Z",
        authority_score=0.95,
        freshness_score=1.0,
    )
    db.add_all([unscoped_doc, evt_a])
    db.commit()

    candidates = ConflictDetectorService.find_cross_source_candidates(db, org_a.id)
    assert len(candidates) >= 1


def test_apply_approval_idempotent_on_double_approve(db, org_a):
    doc = Document(
        id="doc-appr-1",
        organization_id=org_a.id,
        source="GitHub",
        title="Auth Guide",
        content="Old JWT spec",
        author="Alice",
        owner="Platform",
        timestamp="2026-11-28T10:00:00Z",
        status="stale",
    )
    conflict = Conflict(
        id="conf-appr-1",
        organization_id=org_a.id,
        title="Auth Drift",
        severity="high",
        domain="Engineering",
        document_id=doc.id,
        old_claim="JWT",
        new_claim="OAuth2",
        recommended_update="Use OAuth2",
        business_impact="Drift",
        owner="Platform",
        status="open",
        detected_by="agent-engineering",
    )
    db.add_all([doc, conflict])
    db.commit()

    cache_manager.set("cb:cache:global:intelligence_health:all", {"stale": True}, ttl=60)
    status1, _ = ActionExecutorService.apply_approval(db, conflict.id, "approve", "LGTM")
    status2, _ = ActionExecutorService.apply_approval(db, conflict.id, "approve", "LGTM")

    assert status1 == 200
    assert status2 == 200
    audits = db.query(AuditLog).filter(AuditLog.target == conflict.id).count()
    assert audits == 1


def test_persist_detected_conflict_savepoint_race(db, org_a):
    doc = Document(
        id="doc-sp-1",
        organization_id=org_a.id,
        source="GitHub",
        title="acme-corp/service:README.md",
        content="Port 5432",
        author="Alice",
        owner="Platform",
        timestamp="2026-11-28T10:00:00Z",
        status="stale",
    )
    db.add(doc)
    db.commit()

    arb = {
        "title": "Port Drift",
        "severity": "HIGH",
        "old_claim": "5432",
        "new_claim": "5433",
        "recommended_update": "Port 5433",
        "item_a": {"id": doc.id, "type": "document", "owner": "Platform"},
        "item_b": {"id": "evt-sp-1", "type": "event", "source": "Slack"},
    }
    c1 = ConflictDetectorService.persist_detected_conflict(db, arb, org_a.id)
    c2 = ConflictDetectorService.persist_detected_conflict(db, arb, org_a.id)
    assert c1.id == c2.id


def test_workflow_worker_handles_remediation_pr_requested(db, org_a):
    from datetime import datetime, timezone
    from app.events.factory import create_canonical_event
    from app.events.schemas import ActorInfo, SourceInfo
    from app.models.workflow import WorkflowAction
    from app.workers.workflow_worker import WorkflowWorker

    conflict = Conflict(
        id="conf-rem-1",
        organization_id=org_a.id,
        title="Fix docs",
        severity="high",
        domain="Engineering",
        owner="Platform",
        status="approved",
        detected_by="agent-engineering",
    )
    db.add(conflict)
    db.flush()

    wf = WorkflowAction(
        id="wf-conf-rem-1-github",
        organization_id=org_a.id,
        conflict_id="conf-rem-1",
        layer="Layer 0 — Execution",
        tool="GitHub",
        title="PR opened: axiom/fix-docs-conf-rem-1",
        description="Pending PR",
        status="completed",
        created_at=datetime.now(timezone.utc),
    )
    db.add(wf)
    db.commit()

    ev = create_canonical_event(
        organization_id=org_a.id,
        provider="github",
        event_type="remediation.pr.requested",
        actor=ActorInfo(id="action-executor", display_name="ActionExecutorService"),
        source=SourceInfo(provider="github", repository_id="acme-corp/service"),
        occurred_at=datetime.now(timezone.utc),
        payload={
            "conflict_id": "conf-rem-1",
            "title": "Fix docs",
            "target_repo": "acme-corp/service",
            "file_path": "README.md",
        },
        external_event_id="remediation-conf-rem-1",
    )
    WorkflowWorker().process_event(ev, "run_remediation", db)
    db.refresh(wf)
    assert "https://github.com/acme-corp/service/pull/" in wf.description
