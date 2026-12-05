import atexit
import logging
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Optional

from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware
from fastapi.middleware.gzip import GZipMiddleware
from fastapi.staticfiles import StaticFiles
from fastapi.responses import FileResponse
from posthog import Posthog
from posthog.integrations.asgi import PosthogASGIMiddleware

from app.core.config import settings, ROOT_DIR
from app.core.database import init_db, SessionLocal
from app.core.posthog_logs import (
    configure_posthog_log_exporter,
    shutdown_posthog_log_exporter,
)
from app.core.middleware import (
    SecurityHeadersMiddleware,
    CSRFMiddleware,
    RateLimitMiddleware,
    ETagMiddleware,
    CacheControlMiddleware,
    ServerTimingMiddleware,
)
from app.api.v1.router import api_router
from app.api.v1.endpoints.demo import reset_and_seed_db
from app.workers.runner import worker_runner

logger = logging.getLogger(__name__)
STATIC_DIR = (ROOT_DIR / "frontend" / "dist") if (ROOT_DIR / "frontend" / "dist").exists() else (ROOT_DIR / "frontend")

_posthog_token = (settings.POSTHOG_PROJECT_TOKEN or "").strip()
_posthog_host = (settings.POSTHOG_HOST or "").strip()
posthog_client: Optional[Posthog]
posthog_log_logger: Optional[logging.Logger] = None
posthog_log_provider = None
if _posthog_token and _posthog_host:
    posthog_client = Posthog(
        _posthog_token,
        host=_posthog_host,
        enable_exception_autocapture=True,
        privacy_mode=False,
        debug=settings.DEBUG,
    )
    atexit.register(posthog_client.shutdown)
    try:
        posthog_log_logger, posthog_log_provider = configure_posthog_log_exporter(
            _posthog_token, _posthog_host
        )
    except Exception:
        logger.warning("PostHog log capture could not be configured.", exc_info=True)
else:
    posthog_client = None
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


@asynccontextmanager
async def lifespan(app: FastAPI):
    # Initialize DB schemas on startup if in dev/sqlite
    init_db()
    
    # Auto-seed if database is empty
    db = SessionLocal()
    try:
        from app.models.organization import Organization
        from app.models.user import User, UserRole
        from app.core.security import hash_password
        from sqlalchemy.exc import IntegrityError

        # Ensure default organization exists
        default_org = db.query(Organization).filter(Organization.slug == "default").first()
        if not default_org:
            default_org = Organization(
                id="org-default",
                name="Acme Corp Demo",
                slug="default",
                domain="companybrain.local",
                plan="enterprise",
            )
            db.add(default_org)
            db.flush()

        # Ensure bootstrap admin exists — check both by email and fixed ID
        # to guard against partial test states where the ID exists but email differs.
        admin = (
            db.query(User).filter(User.email == settings.ADMIN_BOOTSTRAP_EMAIL).first()
            or db.query(User).filter(User.id == "usr-admin-bootstrap").first()
        )
        if not admin:
            admin = User(
                id="usr-admin-bootstrap",
                organization_id=default_org.id,
                email=settings.ADMIN_BOOTSTRAP_EMAIL,
                hashed_password=hash_password(settings.ADMIN_BOOTSTRAP_PASSWORD),
                full_name="System Administrator",
                role=UserRole.OWNER.value,
                auth_provider="local",
                is_active=True,
            )
            db.add(admin)

        try:
            db.commit()
        except IntegrityError:
            # Bootstrap record already exists (e.g. during test runs against
            # the real PostgreSQL DB where a previous seed left a conflicting PK).
            db.rollback()

        from app.models.document import Document
        if default_org and db.query(Document).filter(Document.organization_id == default_org.id).count() == 0:
            reset_and_seed_db(db)
    finally:
        db.close()

    if posthog_log_logger is not None:
        posthog_log_logger.info(
            "fastapi_server_started", extra={"component": "api"}
        )
    yield

    if posthog_log_logger is not None:
        posthog_log_logger.info(
            "fastapi_server_stopping", extra={"component": "api"}
        )
    shutdown_posthog_log_exporter(posthog_log_provider)

    if posthog_client is not None:
        try:
            posthog_client.flush()
        except Exception:
            logger.warning("PostHog events could not be flushed during shutdown.")


app = FastAPI(
    title="Company Brain OS API",
    description="Company Brain OS — Real Integrated Multi-Tenant Enterprise Intelligence Platform",
    version="1.0.0",
    docs_url="/docs",
    redoc_url="/redoc",
    openapi_url="/openapi.json",
    lifespan=lifespan,
)
app.state.posthog = posthog_client
app.state.posthog_log_logger = posthog_log_logger
worker_runner.set_posthog_client(posthog_client)

if posthog_client is not None:
    app.add_middleware(PosthogASGIMiddleware, client=posthog_client)

# Performance & Network Caching Middlewares
# NOTE: Starlette processes middlewares in reverse registration order,
# so ServerTiming must be outermost (registered last / executed first).
app.add_middleware(ServerTimingMiddleware)   # outermost — measures total time
app.add_middleware(ETagMiddleware)           # conditional 304 short-circuit
app.add_middleware(CacheControlMiddleware)   # inject Cache-Control headers
app.add_middleware(GZipMiddleware, minimum_size=500)  # compress responses >500 B

# Security Middlewares
app.add_middleware(SecurityHeadersMiddleware)
app.add_middleware(CSRFMiddleware)
app.add_middleware(RateLimitMiddleware)

# CORS Middleware
app.add_middleware(
    CORSMiddleware,
    allow_origins=settings.CORS_ALLOWED_ORIGINS if isinstance(settings.CORS_ALLOWED_ORIGINS, list) else ["*"],
    allow_origin_regex=r"^https?://.*\.ngrok-free\.dev|^https?://.*\.ngrok-free\.app|^https?://.*\.ngrok\.io|^https?://.*\.ngrok\.app|^https?://.*\.ngrok\.dev|^https?://localhost(:\d+)?|^https?://127\.0\.0\.1(:\d+)?",
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

# Mount API V1 Router
app.include_router(api_router, prefix=settings.API_V1_STR)

# Compatibility mount for root /api/... endpoints
app.include_router(api_router, prefix="/api")

from app.ingestion.router import router as root_ingestion_router
app.include_router(root_ingestion_router, prefix="")

from app.api.slack_router import router as slack_router
app.include_router(slack_router)

from app.api.github_router import router as github_router
app.include_router(github_router)

# Static files and assets
if (STATIC_DIR / "assets").exists():
    app.mount("/assets", StaticFiles(directory=str(STATIC_DIR / "assets")), name="assets")

if (STATIC_DIR / "images").exists():
    app.mount("/images", StaticFiles(directory=str(STATIC_DIR / "images")), name="images")
elif (ROOT_DIR / "frontend" / "public" / "images").exists():
    app.mount("/images", StaticFiles(directory=str(ROOT_DIR / "frontend" / "public" / "images")), name="images")

if STATIC_DIR.exists():
    app.mount("/static", StaticFiles(directory=str(STATIC_DIR)), name="static_root")


@app.get("/")
def serve_index():
    index_path = STATIC_DIR / "index.html"
    if index_path.exists():
        return FileResponse(index_path)
    return {"message": f"{settings.APP_NAME} API is running."}


@app.exception_handler(404)
async def spa_fallback_404_handler(request, exc):
    path = request.url.path
    if path.startswith(("/api", "/docs", "/redoc", "/openapi.json")):
        from fastapi.responses import JSONResponse
        return JSONResponse(status_code=404, content={"detail": f"API route '{path}' not found."})
    
    rel_path = path.lstrip("/")
    target_file = STATIC_DIR / rel_path
    if target_file.is_file():
        return FileResponse(target_file)

    public_file = (ROOT_DIR / "frontend" / "public") / rel_path
    if public_file.is_file():
        return FileResponse(public_file)
    
    if "." in path.split("/")[-1] and not path.endswith(".html"):
        from fastapi.responses import JSONResponse
        return JSONResponse(status_code=404, content={"detail": f"Static asset '{path}' not found."})

    index_path = STATIC_DIR / "index.html"
    if index_path.exists():
        return FileResponse(index_path)
    from fastapi.responses import JSONResponse
    return JSONResponse(status_code=404, content={"detail": f"Route '{path}' not found."})
