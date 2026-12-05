import logging
from typing import Optional
from sqlalchemy.orm import Session

from app.events.schemas import CanonicalEvent
from app.workers.base import BaseWorker
from app.core.caching import cache_manager
from app.models.workflow import WorkflowAction
from app.services.github_service import GitHubRemediationService
from app.services.layer0_execution.integrations_executor import (
    JiraActionService,
    SlackNotificationService,
)
from app.services.layer2_intelligence.conflict_detector import ConflictDetectorService

logger = logging.getLogger(__name__)


class WorkflowWorker(BaseWorker):
    """
    Workflow Worker for the 'workflow-workers' consumer group.
    Evaluates policy triggers and runs incremental cross-source conflict detection
    for incoming canonical events.
    """

    def __init__(self, worker_id: Optional[str] = None):
        super().__init__(consumer_group="workflow-workers", worker_id=worker_id)

    def process_event(self, event: CanonicalEvent, run_id: str, db: Session) -> None:
        """
        Evaluates workflow rules, handles remediation PR retries, and triggers
        incremental conflict detection.
        """
        payload = event.payload or {}
        event_type = event.event_type

        if event_type == "remediation.pr.requested":
            conflict_id = payload.get("conflict_id")
            if not conflict_id:
                raise ValueError("remediation.pr.requested missing conflict_id")
            remediation = GitHubRemediationService.create_remediation_pr_sync(
                conflict_id=conflict_id,
                conflict_title=payload.get("title", f"Conflict {conflict_id}"),
                recommended_diff=payload.get("recommended_diff", ""),
                target_repo=payload.get("target_repo"),
                file_path=payload.get("file_path"),
                db=db,
                organization_id=event.organization_id,
            )
            wf = (
                db.query(WorkflowAction)
                .filter(WorkflowAction.id == f"wf-{conflict_id}-github")
                .first()
            )
            if wf and remediation.get("pr_url"):
                branch = remediation.get("branch", f"axiom/fix-docs-{conflict_id}")
                wf.description = f"Created branch {branch} and opened Pull Request for documentation review: {remediation['pr_url']}"
                db.commit()
            logger.info(
                f"[WorkflowWorker] Processed remediation.pr.requested for {conflict_id} (simulated={remediation.get('simulated')})"
            )
            return

        if event_type == "workflow.jira.requested":
            conflict_id = payload.get("conflict_id")
            if not conflict_id:
                raise ValueError("workflow.jira.requested missing conflict_id")
            jira_res = JiraActionService.create_issue_sync(
                conflict_id=conflict_id,
                summary=payload.get("title", f"Conflict {conflict_id}"),
                description=payload.get("recommended_update", ""),
                owner=payload.get("owner", "Engineering"),
                db=db,
                organization_id=event.organization_id,
            )
            wf = db.query(WorkflowAction).filter(WorkflowAction.id == f"wf-{conflict_id}-jira").first()
            if wf:
                wf.title = f"Task created ({jira_res.get('issue_key', 'JIRA')}) for {payload.get('owner', 'Engineering')}"
                wf.description = f"Review and operationalize: {payload.get('title', conflict_id)} ({jira_res.get('issue_url', '')})"
                db.commit()
            return

        if event_type == "workflow.slack.requested":
            conflict_id = payload.get("conflict_id")
            if not conflict_id:
                raise ValueError("workflow.slack.requested missing conflict_id")
            slack_res = SlackNotificationService.notify_owner_sync(
                conflict_id=conflict_id,
                title=payload.get("title", f"Conflict {conflict_id}"),
                owner=payload.get("owner", "Engineering"),
                recommended_update=payload.get("recommended_update", ""),
                db=db,
                organization_id=event.organization_id,
            )
            wf = db.query(WorkflowAction).filter(WorkflowAction.id == f"wf-{conflict_id}-slack").first()
            if wf:
                wf.title = "Owner notified via Slack"
                wf.description = f"{payload.get('owner', 'Engineering')} was notified ({slack_res.get('channel', 'slack')}) with evidence and recommended next steps."
                db.commit()
            return

        payload_str = str(payload).lower()
        is_critical = (
            any(kw in payload_str for kw in ("security", "architecture", "decision", "policy", "oauth", "jwt", "cadence", "release"))
            or "architecture" in event_type.lower()
            or "pull_request" in event_type.lower()
        )
        if is_critical:
            logger.info(
                f"[WorkflowWorker] Critical workflow trigger detected for event {event.event_id} (provider={event.provider}, run={run_id})"
            )
            try:
                detected = ConflictDetectorService.run_cross_source_detection(db, event.organization_id)
                if detected:
                    cache_manager.invalidate_tenant(event.organization_id, "conflicts")
                    cache_manager.delete("cb:cache:global:intelligence_health:all")
                    cache_manager.delete("cb:cache:global:data_foundation:all")
            except Exception as exc:
                logger.warning(f"[WorkflowWorker] Non-fatal conflict detection error for {event.event_id}: {exc}")
        else:
            logger.debug(
                f"[WorkflowWorker] Processed event {event.event_id} - no active trigger conditions matched."
            )
