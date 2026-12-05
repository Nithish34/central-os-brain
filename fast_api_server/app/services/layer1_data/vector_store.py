import json
import math
import logging
from typing import List, Dict, Any, Optional
from sqlalchemy import text
from sqlalchemy.orm import Session

from app.core.config import settings
from app.models.document import Document, DocumentChunk
from app.services.layer1_data.knowledge_graph import KnowledgeGraphService

logger = logging.getLogger(__name__)


class VectorStoreService:
    """
    Manages vector embeddings for document chunks.
    Uses PostgreSQL pgvector (HNSW cosine distance <=>) when available,
    and falls back to JSON-serialized cosine similarity on SQLite/dev.
    """

    @staticmethod
    def cosine_similarity(v1: List[float], v2: List[float]) -> float:
        if not v1 or not v2 or len(v1) != len(v2):
            return 0.0
        dot = sum(a * b for a, b in zip(v1, v2))
        norm1 = math.sqrt(sum(a * a for a in v1))
        norm2 = math.sqrt(sum(b * b for b in v2))
        return max(0.0, min(1.0, dot / (norm1 * norm2))) if norm1 > 0 and norm2 > 0 else 0.0

    @staticmethod
    def is_pgvector_available(db: Session) -> bool:
        if not settings.PGVECTOR_ENABLED:
            return False
        bind = db.get_bind()
        if bind is None or bind.dialect.name != "postgresql":
            return False
        try:
            row = db.execute(text("SELECT 1 FROM pg_extension WHERE extname = 'vector'")).first()
            return row is not None
        except Exception:
            return False

    @classmethod
    def upsert_chunk_embedding(cls, db: Session, chunk: DocumentChunk, vector: List[float]) -> None:
        chunk.embedding_json = json.dumps(vector)
        if cls.is_pgvector_available(db):
            vec_literal = "[" + ",".join(str(x) for x in vector) + "]"
            try:
                db.execute(
                    text("UPDATE document_chunks SET embedding = CAST(:vec AS vector) WHERE id = :cid"),
                    {"vec": vec_literal, "cid": chunk.id},
                )
            except Exception as exc:
                logger.warning(f"[VectorStore] pgvector update failed for chunk {chunk.id}: {exc}")
                raise

    @classmethod
    def similarity_search(
        cls,
        db: Session,
        query_vector: List[float],
        organization_id: Optional[str] = None,
        top_k: int = 8,
    ) -> List[Dict[str, Any]]:
        if cls.is_pgvector_available(db) and query_vector:
            vec_literal = "[" + ",".join(str(x) for x in query_vector) + "]"
            sql = """
                SELECT dc.id AS chunk_id,
                       dc.document_id,
                       dc.chunk_index,
                       dc.content,
                       1 - (dc.embedding <=> CAST(:qvec AS vector)) AS dense_score
                FROM document_chunks dc
                WHERE dc.embedding IS NOT NULL
            """
            params: Dict[str, Any] = {"qvec": vec_literal, "limit": top_k}
            if organization_id:
                sql += " AND dc.organization_id = :org_id"
                params["org_id"] = organization_id
            sql += " ORDER BY dc.embedding <=> CAST(:qvec AS vector) LIMIT :limit"

            try:
                rows = db.execute(text(sql), params).mappings().all()
                if rows:
                    doc_ids = list({r["document_id"] for r in rows})
                    docs = {
                        d.id: d
                        for d in db.query(Document).filter(Document.id.in_(doc_ids)).all()
                    }
                    results = []
                    for r in rows:
                        doc = docs.get(r["document_id"])
                        if not doc:
                            continue
                        results.append({
                            "chunk": None,
                            "document": doc,
                            "chunk_id": r["chunk_id"],
                            "chunk_index": r["chunk_index"],
                            "content": r["content"],
                            "dense_score": max(0.0, float(r["dense_score"] or 0.0)),
                        })
                    return results
            except Exception as exc:
                logger.warning(f"[VectorStore] pgvector similarity search failed, using fallback: {exc}")

        query = db.query(DocumentChunk).join(Document)
        if organization_id:
            query = query.filter(DocumentChunk.organization_id == organization_id)

        chunks = query.all()
        scored = []
        for chunk in chunks:
            dense_score = 0.0
            if chunk.embedding_json:
                try:
                    chunk_vec = json.loads(chunk.embedding_json)
                    dense_score = cls.cosine_similarity(query_vector, chunk_vec)
                except Exception:
                    dense_score = 0.0
            scored.append({
                "chunk": chunk,
                "document": chunk.document,
                "chunk_id": chunk.id,
                "chunk_index": chunk.chunk_index,
                "content": chunk.content,
                "dense_score": dense_score,
            })

        scored.sort(key=lambda x: x["dense_score"], reverse=True)
        return scored[:top_k]

    @classmethod
    def get_stats(cls, db: Session) -> Dict[str, Any]:
        chunks = db.query(DocumentChunk).count()
        pgvec = cls.is_pgvector_available(db)
        return {
            "status": "active",
            "backend": "pgvector (PostgreSQL HNSW)" if pgvec else "SQLite / JSON Vector Fallback",
            "pgvector_enabled": pgvec,
            "dimensions": settings.EMBEDDING_DIMENSIONS,
            "total_embeddings": chunks,
            "similarity_metric": "cosine",
            "model": settings.EMBEDDING_MODEL,
        }


class KnowledgeGraphStoreService:
    """Compatibility wrapper delegating to KnowledgeGraphService."""

    @staticmethod
    def get_stats(db: Session) -> Dict[str, Any]:
        return KnowledgeGraphService.get_stats(db)
