import logging
import signal
import sys
import time
from pathlib import Path

SERVER_DIR = Path(__file__).resolve().parent
if str(SERVER_DIR) not in sys.path:
    sys.path.insert(0, str(SERVER_DIR))

from app.core.database import SessionLocal, init_db
from app.workers.runner import worker_runner
from app.workers.slack_poller_worker import slack_poller_worker

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] %(name)s: %(message)s",
)
logger = logging.getLogger("worker_main")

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

    logger.info("Worker shutdown complete.")


if __name__ == "__main__":
    main()
