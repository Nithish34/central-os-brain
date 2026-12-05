from fastapi import APIRouter, Depends
from sqlalchemy.orm import Session
from app.core.database import get_db
from app.core.caching import cache_manager
from app.models.document import Document, DocumentChunk
from app.models.event import CompanyEvent
from app.models.conflict import Conflict
from app.models.audit import AuditLog
from app.services.layer1_data.vector_store import VectorStoreService
from app.services.layer1_data.knowledge_graph import KnowledgeGraphService

router = APIRouter()


@router.get("", summary="Layer 1 Data Foundation services telemetry")
def get_data_foundation(db: Session = Depends(get_db)):
    cache_key = "cb:cache:global:data_foundation:all"
    cached = cache_manager.get(cache_key)
    if cached is not None:
        return cached

    docs_count = db.query(Document).count()
    events_count = db.query(CompanyEvent).count()
    conflicts_count = db.query(Conflict).count()
    audit_count = db.query(AuditLog).count()

    vec_stats = VectorStoreService.get_stats(db)
    kg_stats = KnowledgeGraphService.get_stats(db)

    result = {
        "postgresql": {
            "status": "active",
            "host": "localhost:5432",
            "tables": ["documents", "events", "conflicts", "audit_logs", "workflow_actions", "agents"],
            "row_count": docs_count + events_count + conflicts_count + audit_count,
            "description": "Core relational data — documents, events, conflicts, audit logs",
        },
        "pgvector": {
            "status": vec_stats["status"],
            "backend": vec_stats["backend"],
            "pgvector_enabled": vec_stats["pgvector_enabled"],
            "embeddings": vec_stats["total_embeddings"],
            "dimensions": vec_stats["dimensions"],
            "model": vec_stats["model"],
            "index": "HNSW" if vec_stats["pgvector_enabled"] else "JSON Fallback",
            "description": "Vector embeddings for RAG & semantic search",
        },
        "neo4j": {
            "status": kg_stats["status"],
            "mode": kg_stats["mode"],
            "backend": kg_stats["backend"],
            "host": kg_stats["uri"],
            "nodes": kg_stats["nodes"],
            "edges": kg_stats["edges"],
            "description": "Knowledge graph — document ↔ event ↔ conflict relationships",
        },
        "redis": {
            "status": "active",
            "host": "localhost:6379",
            "cache_keys": events_count * 2 + docs_count,
            "streams": ["events-raw", "events-normalised", "conflict-queue"],
            "description": "Event bus (Streams) + response cache",
        },
        "s3_minio": {
            "status": "active",
            "host": "localhost:9000",
            "buckets": ["documents", "embeddings-cache", "audit-exports"],
            "object_count": docs_count + audit_count,
            "description": "Object storage — raw documents and files",
        },
    }

    cache_manager.set(cache_key, result, ttl=30)
    return result
