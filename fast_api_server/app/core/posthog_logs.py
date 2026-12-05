"""Isolated OpenTelemetry log export for purpose-written PostHog logs."""

import logging
from typing import Any, Optional, Tuple

POSTHOG_LOGGER_NAME = "company_brain.posthog_logs"


def configure_posthog_log_exporter(
    project_token: str, host: str
) -> Tuple[logging.Logger, Any]:
    """Export only records sent to this dedicated logger to PostHog."""
    from opentelemetry.exporter.otlp.proto.http._log_exporter import OTLPLogExporter
    from opentelemetry.sdk._logs import LoggerProvider, LoggingHandler
    from opentelemetry.sdk._logs.export import BatchLogRecordProcessor

    logger = logging.getLogger(POSTHOG_LOGGER_NAME)
    logger.setLevel(logging.INFO)
    logger.propagate = False

    existing_provider: Optional[Any] = getattr(logger, "_posthog_log_provider", None)
    if existing_provider is not None:
        return logger, existing_provider

    logger_provider = LoggerProvider()
    exporter = OTLPLogExporter(
        endpoint=f"{host.rstrip('/')}/i/v1/logs",
        headers={"Authorization": f"Bearer {project_token}"},
        timeout=3.0,
    )
    logger_provider.add_log_record_processor(BatchLogRecordProcessor(exporter))
    logger.addHandler(LoggingHandler(logger_provider=logger_provider))
    logger._posthog_log_provider = logger_provider
    return logger, logger_provider


def shutdown_posthog_log_exporter(logger_provider: Optional[Any]) -> None:
    """Flush and stop the isolated exporter without blocking application shutdown."""
    if logger_provider is None:
        return
    try:
        logger_provider.shutdown()
    except Exception:
        logging.getLogger(__name__).warning(
            "PostHog logs could not be flushed during shutdown."
        )
