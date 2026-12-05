import atexit
import logging
import signal
import sys
import time
from pathlib import Path

SERVER_DIR = Path(__file__).resolve().parent
if str(SERVER_DIR) not in sys.path:
    sys.path.insert(0, str(SERVER_DIR))

from posthog import Posthog

from app.core.config import settings
from app.core.database import SessionLocal, init_db
from app.core.posthog_logs import (
    configure_posthog_log_exporter,
    shutdown_posthog_log_exporter,
)
from app.workers.runner import worker_runner
from app.workers.slack_poller_worker import slack_poller_worker

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] %(name)s: %(message)s",
)
logger = logging.getLogger("worker_main")

_posthog_token = (settings.POSTHOG_PROJECT_TOKEN or "").strip()
_posthog_host = (settings.POSTHOG_HOST or "").strip()
posthog_log_logger = None
posthog_log_provider = None
if _posthog_token and _posthog_host:
    worker_posthog_client = Posthog(
        _posthog_token,
        host=_posthog_host,
        enable_exception_autocapture=True,
        privacy_mode=False,
    )
    try:
        posthog_log_logger, posthog_log_provider = configure_posthog_log_exporter(
            _posthog_token, _posthog_host
        )
    except Exception:
        logger.warning("PostHog log capture could not be configured.", exc_info=True)
else:
    worker_posthog_client = None
    if settings.ENVIRONMENT != "production":
        if not _posthog_token:
            logger.warning(
                "POSTHOG_PROJECT_TOKEN variable required by PostHog is missing or un-configured, "
                "this causes events to be silently missed. This error stops appearing once "
                "POSTHOG_PROJECT_TOKEN is configured"
            )
        if not _posthog_host:
            logger.warning(
                "POSTHOG_HOST variable required by PostHog is missing or un-configured, "
                "this causes events to be silently missed. This error stops appearing once "
                "POSTHOG_HOST is configured"
            )
worker_runner.set_posthog_client(worker_posthog_client)

_posthog_shutdown = False


def _shutdown_posthog() -> None:
    global _posthog_shutdown
    if worker_posthog_client is not None and not _posthog_shutdown:
        _posthog_shutdown = True
        if posthog_log_logger is not None:
            posthog_log_logger.info(
                "worker_stopping", extra={"component": "worker"}
            )
        shutdown_posthog_log_exporter(posthog_log_provider)
        try:
            worker_posthog_client.shutdown()
        except Exception:
            logger.warning("PostHog events could not be flushed during worker shutdown.")


atexit.register(_shutdown_posthog)

_running = True


def _handle_signal(signum, frame):
    global _running
    logger.info(f"Received signal {signum}, shutting down worker gracefully...")
    _running = False


def run_once(db) -> dict:
    """Execute one pass of outbox/event workers and Slack polling."""
    worker_stats = worker_runner.process_all_pending(db, batch_size=50)
    slack_stats = slack_poller_worker.poll_once(db)
    return {"workers": worker_stats, "slack_poller": slack_stats}


def main(poll_interval_seconds: int = 5, slack_poll_every_n_cycles: int = 6) -> None:
    signal.signal(signal.SIGINT, _handle_signal)
    signal.signal(signal.SIGTERM, _handle_signal)

    init_db()
    logger.info("Starting always-on Company Brain OS WorkerRunner + SlackPollerWorker...")
    if posthog_log_logger is not None:
        posthog_log_logger.info("worker_started", extra={"component": "worker"})
    cycle = 0

    while _running:
        db = SessionLocal()
        try:
            worker_stats = worker_runner.process_all_pending(db, batch_size=50)
            if any(worker_stats.values()):
                logger.info(f"Worker pass completed: {worker_stats}")

            if cycle % slack_poll_every_n_cycles == 0:
                slack_stats = slack_poller_worker.poll_once(db)
                if slack_stats.get("messages_processed", 0) > 0:
                    logger.info(f"Slack poller processed {slack_stats['messages_processed']} messages.")
        except Exception as exc:
            logger.error(f"Worker loop error: {exc}", exc_info=True)
        finally:
            db.close()

        cycle += 1
        for _ in range(poll_interval_seconds):
            if not _running:
                break
            time.sleep(1)

    _shutdown_posthog()
    logger.info("Worker shutdown complete.")


if __name__ == "__main__":
    main()
