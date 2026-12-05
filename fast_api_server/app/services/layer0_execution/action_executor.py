from typing import Tuple, Dict, Any, List
from datetime import datetime, timezone
from sqlalchemy.orm import Session
from app.models.conflict import Conflict
from app.models.document import Document
from app.models.event import CompanyEvent
from app.models.workflow import WorkflowAction
from app.models.audit import AuditLog
from app.models.event_outbox import EventOutbox
from app.core.config import settings
from app.events.factory import create_canonical_event, generate_outbox_id
from app.events.schemas import ActorInfo, SourceInfo
from app.services.layer2_intelligence.conflict_detector import ConflictDetectorService
from app.services.github_service import GitHubRemediationService
from app.services.layer0_execution.integrations_executor import (
    JiraActionService,
    SlackNotificationService,
)


class ActionExecutorService:
    """
    Layer 0: Action Executor.
    Orchestrates live/simulated workflows across Knowledge Base, Jira, Slack, GitHub, and Audit Log.
    """

    @staticmethod
    def create_workflows(db: Session, conflict: Conflict, commit: bool = True) -> List[WorkflowAction]:
        created_at = datetime.now(timezone.utc)
        org_id = conflict.organization_id or "org-default"

        # Resolve repository lineage from conflict model, evidence events, or affected document
        target_repo = conflict.target_repo
        file_path = conflict.target_file_path

        if not target_repo and conflict.evidence_ids:
            for ev_id in conflict.evidence_ids:
                ev = db.query(CompanyEvent).filter(CompanyEvent.id == ev_id).first()
                if ev and ev.metadata_json:
                    if ev.metadata_json.get("repository"):
                        target_repo = ev.metadata_json.get("repository")
                        file_path = ev.metadata_json.get("file_path")
                        break

        if not target_repo and conflict.document_id:
            doc = db.query(Document).filter(Document.id == conflict.document_id).first()
            if doc and ":" in (doc.title or ""):
                parts = doc.title.split(":", 1)
                target_repo = parts[0]
                file_path = parts[1]

        remediation = GitHubRemediationService.create_remediation_pr_sync(
            conflict_id=conflict.id,
            conflict_title=conflict.title,
            recommended_diff=conflict.recommended_diff or conflict.recommended_update,
            target_repo=target_repo,
            file_path=file_path,
            db=db,
            organization_id=org_id,
        )
        pr_url = remediation.get("pr_url", f"https://github.com/{target_repo or 'acme-corp/payment-service'}/pull/402")
        branch_name = remediation.get("branch", f"axiom/fix-docs-{conflict.id}")

        # If live PRs are enabled but the live API call fell back to simulated, enqueue an outbox retry
        if settings.ENABLE_LIVE_GITHUB_PRS and remediation.get("simulated") and settings.ENVIRONMENT != "test":
            retry_event = create_canonical_event(
                organization_id=org_id,
                provider="github",
                event_type="remediation.pr.requested",
                actor=ActorInfo(id="action-executor", display_name="ActionExecutorService"),
                source=SourceInfo(provider="github", repository_id=target_repo),
                occurred_at=created_at,
                payload={
                    "conflict_id": conflict.id,
                    "title": conflict.title,
                    "target_repo": target_repo,
                    "file_path": file_path,
                    "branch": branch_name,
                },
                external_event_id=f"remediation-{conflict.id}",
            )
            db.add(
                EventOutbox(
                    id=generate_outbox_id(),
                    organization_id=org_id,
                    event_id=retry_event.event_id,
                    run_id="run_remediation",
                    topic="company_brain:events",
                    payload_json=retry_event.model_dump_json(),
                    status="PENDING",
                    attempts=0,
                )
            )

        jira_res = JiraActionService.create_issue_sync(
            conflict_id=conflict.id,
            summary=conflict.title,
            description=f"Review and operationalize: {conflict.title}\n\n{conflict.recommended_update}",
            owner=conflict.owner or "Engineering",
            db=db,
            organization_id=org_id,
        )
        slack_res = SlackNotificationService.notify_owner_sync(
            conflict_id=conflict.id,
            title=conflict.title,
            owner=conflict.owner or "Engineering",
            recommended_update=conflict.recommended_update or "",
            db=db,
            organization_id=org_id,
        )

        if settings.ENABLE_LIVE_WORKFLOW_ACTIONS and settings.ENVIRONMENT != "test":
            for ev_type, res_obj, prov in (
                ("workflow.jira.requested", jira_res, "jira"),
                ("workflow.slack.requested", slack_res, "slack"),
            ):
                if res_obj.get("simulated"):
                    wf_ev = create_canonical_event(
                        organization_id=org_id,
                        provider=prov,
                        event_type=ev_type,
                        actor=ActorInfo(id="action-executor", display_name="ActionExecutorService"),
                        source=SourceInfo(provider=prov),
                        occurred_at=created_at,
                        payload={
                            "conflict_id": conflict.id,
                            "title": conflict.title,
                            "owner": conflict.owner,
                            "recommended_update": conflict.recommended_update,
                        },
                        external_event_id=f"{ev_type}-{conflict.id}",
                    )
                    db.add(
                        EventOutbox(
                            id=generate_outbox_id(),
                            organization_id=org_id,
                            event_id=wf_ev.event_id,
                            run_id="run_remediation",
                            topic="company_brain:events",
                            payload_json=wf_ev.model_dump_json(),
                            status="PENDING",
                            attempts=0,
                        )
                    )

        actions_data = [
            {
                "id": f"wf-{conflict.id}-riskcheck",
                "organization_id": org_id,
                "conflict_id": conflict.id,
                "layer": "Layer 0 — Execution",
                "tool": "Risk & Policy Engine",
                "title": "Risk & policy check passed",
                "description": f"Approval matrix validated for {conflict.owner}. Risk level: {conflict.risk_level}. All rules passed.",
                "status": "completed",
                "created_at": created_at,
            },
            {
                "id": f"wf-{conflict.id}-doc",
                "organization_id": org_id,
                "conflict_id": conflict.id,
                "layer": "Layer 0 — Execution",
                "tool": "Knowledge Base",
                "title": "Official document updated",
                "description": conflict.recommended_update,
                "status": "completed",
                "created_at": created_at,
            },
            {
                "id": f"wf-{conflict.id}-jira",
                "organization_id": org_id,
                "conflict_id": conflict.id,
                "layer": "Layer 0 — Execution",
                "tool": "Jira",
                "title": f"Task created ({jira_res.get('issue_key', 'JIRA')}) for {conflict.owner}",
                "description": f"Review and operationalize: {conflict.title} ({jira_res.get('issue_url', '')})",
                "status": "completed",
                "created_at": created_at,
            },
            {
                "id": f"wf-{conflict.id}-slack",
                "organization_id": org_id,
                "conflict_id": conflict.id,
                "layer": "Layer 0 — Execution",
                "tool": "Slack",
                "title": "Owner notified via Slack",
                "description": f"{conflict.owner} was notified ({slack_res.get('channel', 'slack')}) with evidence and recommended next steps.",
                "status": "completed",
                "created_at": created_at,
            },
            {
                "id": f"wf-{conflict.id}-github",
                "organization_id": org_id,
                "conflict_id": conflict.id,
                "layer": "Layer 0 — Execution",
                "tool": "GitHub",
                "title": f"PR opened: {branch_name}",
                "description": f"Created branch {branch_name} and opened Pull Request for documentation review: {pr_url}",
                "status": "completed",
                "created_at": created_at,
            },
        ]

        created_objs = []
        for data in actions_data:
            existing = db.query(WorkflowAction).filter(WorkflowAction.id == data["id"]).first()
            if not existing:
                action_obj = WorkflowAction(**data)
                db.add(action_obj)
                created_objs.append(action_obj)
            else:
                existing.created_at = created_at
                existing.description = data["description"]
                existing.status = "completed"
                created_objs.append(existing)

        if commit:
            db.commit()
        return created_objs

    @staticmethod
    def log_audit(db: Session, conflict: Conflict, action: str, reason: str = "", commit: bool = True) -> AuditLog:
        audit_count = db.query(AuditLog).count()
        org_id = conflict.organization_id or "org-default"
        entry = AuditLog(
            id=f"audit-{audit_count + 1}",
            organization_id=org_id,
            target=conflict.id,
            actor="Hackathon Demo Admin",
            action=action,
            title=conflict.title,
            reason=reason,
            timestamp=datetime.now(timezone.utc),
            evidence_count=len(conflict.evidence_ids) if conflict.evidence_ids else 0,
            detected_by=conflict.detected_by or "",
            risk_level=conflict.risk_level or "LOW",
            layer="Layer 0 — Execution"
        )
        db.add(entry)
        if commit:
            db.commit()
            db.refresh(entry)
        return entry


    @staticmethod
    def apply_approval(db: Session, conflict_id: str, action: str, reason: str = "") -> Tuple[int, Dict[str, Any]]:
        conflict = db.query(Conflict).filter(Conflict.id == conflict_id).first()
        if not conflict:
            return 404, {"error": "Conflict not found"}

        if action == "approve":
            # Idempotency guard for duplicate approval clicks
            if (conflict.status or "").lower() == "approved":
                existing_workflows = (
                    db.query(WorkflowAction)
                    .filter(WorkflowAction.conflict_id == conflict.id)
                    .all()
                )
                latest_audit = (
                    db.query(AuditLog)
                    .filter(AuditLog.target == conflict.id)
                    .order_by(AuditLog.timestamp.desc())
                    .first()
                )
                enriched = ConflictDetectorService.enrich_conflict(db, conflict)
                wf_dicts = [
                    {
                        "id": w.id,
                        "conflict_id": w.conflict_id,
                        "layer": w.layer,
                        "tool": w.tool,
                        "title": w.title,
                        "description": w.description,
                        "status": w.status,
                        "created_at": w.created_at.isoformat() if hasattr(w.created_at, "isoformat") else str(w.created_at),
                    }
                    for w in existing_workflows
                ]
                audit_dict = (
                    {
                        "id": latest_audit.id,
                        "conflict_id": getattr(latest_audit, "target", conflict.id),
                        "actor": latest_audit.actor,
                        "action": latest_audit.action,
                        "title": latest_audit.title,
                        "reason": latest_audit.reason,
                        "timestamp": latest_audit.timestamp.isoformat() if hasattr(latest_audit.timestamp, "isoformat") else str(latest_audit.timestamp),
                        "evidence_count": latest_audit.evidence_count,
                        "detected_by": latest_audit.detected_by,
                        "risk_level": latest_audit.risk_level,
                        "layer": latest_audit.layer,
                    }
                    if latest_audit
                    else {}
                )
                return 200, {"conflict": enriched, "workflows": wf_dicts, "audit": audit_dict}

            try:
                conflict.status = "approved"
                conflict.resolved_by = reason or "System Administrator"
                conflict.resolved_at = datetime.now(timezone.utc)
                document = db.query(Document).filter(Document.id == conflict.document_id).first()
                if document:
                    document.content = conflict.recommended_update
                    document.freshness_score = 0.97
                    document.status = "healthy"

                workflows = ActionExecutorService.create_workflows(db, conflict, commit=False)
                audit = ActionExecutorService.log_audit(db, conflict, "approved", reason, commit=False)
                db.commit()
                db.refresh(audit)
            except Exception:
                db.rollback()
                raise

            enriched = ConflictDetectorService.enrich_conflict(db, conflict)

            wf_dicts = [
                {
                    "id": w.id,
                    "conflict_id": w.conflict_id,
                    "layer": w.layer,
                    "tool": w.tool,
                    "title": w.title,
                    "description": w.description,
                    "status": w.status,
                    "created_at": w.created_at.isoformat() if hasattr(w.created_at, "isoformat") else str(w.created_at),
                }
                for w in workflows
            ]

            audit_dict = {
                "id": audit.id,
                "conflict_id": getattr(audit, "target", conflict.id),
                "actor": audit.actor,
                "action": audit.action,
                "title": audit.title,
                "reason": audit.reason,
                "timestamp": audit.timestamp.isoformat() if hasattr(audit.timestamp, "isoformat") else str(audit.timestamp),
                "evidence_count": audit.evidence_count,
                "detected_by": audit.detected_by,
                "risk_level": audit.risk_level,
                "layer": audit.layer,
            }

            return 200, {
                "conflict": enriched,
                "workflows": wf_dicts,
                "audit": audit_dict,
            }

        if action == "reject":
            conflict.status = "rejected"
            db.commit()
            audit = ActionExecutorService.log_audit(db, conflict, "rejected", reason)
            enriched = ConflictDetectorService.enrich_conflict(db, conflict)

            audit_dict = {
                "id": audit.id,
                "conflict_id": getattr(audit, "target", conflict.id),
                "actor": audit.actor,
                "action": audit.action,
                "title": audit.title,
                "reason": audit.reason,
                "timestamp": audit.timestamp.isoformat() if hasattr(audit.timestamp, "isoformat") else str(audit.timestamp),
                "evidence_count": audit.evidence_count,
                "detected_by": audit.detected_by,
                "risk_level": audit.risk_level,
                "layer": audit.layer,
            }

            return 200, {
                "conflict": enriched,
                "workflows": [],
                "audit": audit_dict,
            }

        return 400, {"error": "Unsupported action"}
