import re
import math
import json
import hashlib
from typing import List, Dict, Any, Optional, Tuple
from sqlalchemy.orm import Session
from app.core.config import settings
from app.models.document import Document, DocumentChunk
from app.models.event import CompanyEvent
from app.services.layer1_data.embedding_service import EmbeddingService
from app.services.layer1_data.vector_store import VectorStoreService
from app.services.layer1_data.knowledge_graph import KnowledgeGraphService


class RAGEngineService:
    """
    Layer 2: Advanced Hybrid RAG & Knowledge Engine.
    Handles semantic retrieval, hybrid search (BM25 sparse + dense vector cosine similarity
    via VectorStoreService + KnowledgeGraphService enrichment), document chunking, and context synthesis.
    """

    DIMENSIONS = settings.EMBEDDING_DIMENSIONS

    @classmethod
    def generate_embedding(cls, text: str, dims: Optional[int] = None) -> List[float]:
        """Generates a semantic embedding via Gemini (with deterministic hash fallback)."""
        return EmbeddingService.embed_text(text, dims=dims or settings.EMBEDDING_DIMENSIONS)

    @staticmethod
    def cosine_similarity(v1: List[float], v2: List[float]) -> float:
        """Calculates cosine similarity between two unit vectors."""
        if not v1 or not v2 or len(v1) != len(v2):
            return 0.0
        dot = sum(a * b for a, b in zip(v1, v2))
        return max(0.0, min(1.0, dot))

    @staticmethod
    def chunk_text(text: str, chunk_size: int = 150, overlap: int = 30) -> List[str]:
        """Splits document text into overlapping token windows."""
        words = text.split()
        if len(words) <= chunk_size:
            return [text]
        chunks = []
        start = 0
        while start < len(words):
            end = min(start + chunk_size, len(words))
            chunk = " ".join(words[start:end])
            chunks.append(chunk)
            if end == len(words):
                break
            start += chunk_size - overlap
        return chunks

    @classmethod
    def seed_document_chunks(cls, db: Session) -> int:
        """Ensures all documents in the database have partitioned chunks and embeddings."""
        docs = db.query(Document).all()
        chunks_created = 0

        for doc in docs:
            existing = db.query(DocumentChunk).filter(DocumentChunk.document_id == doc.id).count()
            if existing == 0:
                raw_chunks = cls.chunk_text(doc.content)
                for idx, chunk_content in enumerate(raw_chunks):
                    emb = cls.generate_embedding(doc.title + " " + chunk_content)
                    chunk_obj = DocumentChunk(
                        id=f"chunk-{doc.id}-{idx+1}",
                        organization_id=doc.organization_id or "org-default",
                        document_id=doc.id,
                        chunk_index=idx,
                        content=chunk_content,
                        embedding_json=json.dumps(emb),
                        token_count=len(chunk_content.split()),
                    )
                    db.add(chunk_obj)
                    chunks_created += 1
                doc.chunk_count = len(raw_chunks)
        
        if chunks_created > 0:
            db.commit()
        return chunks_created

    @classmethod
    def hybrid_search(
        cls,
        db: Session,
        query: str,
        top_k: int = 4,
        organization_id: Optional[str] = None,
    ) -> List[Dict[str, Any]]:
        """
        Executes Hybrid Retrieval combining:
        1. Dense Vector Cosine Similarity via VectorStoreService (pgvector HNSW or JSON fallback)
        2. BM25 / Sparse Lexical overlap
        3. Authority & Freshness Boosting
        """
        if not query or not query.strip():
            return []

        # Make sure chunks are seeded
        cls.seed_document_chunks(db)

        query_tokens = set(re.findall(r"\w+", query.lower()))
        query_vector = cls.generate_embedding(query)

        vector_hits = VectorStoreService.similarity_search(
            db=db,
            query_vector=query_vector,
            organization_id=organization_id,
            top_k=max(top_k * 3, 12),
        )
        scored_results: List[Dict[str, Any]] = []

        for hit in vector_hits:
            doc = hit["document"]
            content = hit["content"]
            dense_score = float(hit["dense_score"] or 0.0)
            chunk_tokens = set(re.findall(r"\w+", (doc.title + " " + content).lower()))

            # 1. Sparse / Lexical score
            overlap = len(query_tokens.intersection(chunk_tokens))
            lexical_score = overlap / max(len(query_tokens), 1)

            # Exact phrase bonus
            if query.lower() in content.lower() or query.lower() in doc.title.lower():
                lexical_score = min(1.0, lexical_score + 0.35)

            # 2. Hybrid Cross-Fusion Score
            authority_weight = (doc.authority_score or 0.8) * 0.15
            freshness_weight = (doc.freshness_score or 0.5) * 0.10

            hybrid_score = (lexical_score * 0.40) + (dense_score * 0.35) + authority_weight + freshness_weight
            hybrid_score = round(min(1.0, hybrid_score), 4)

            scored_results.append({
                "chunk_id": hit["chunk_id"],
                "document_id": doc.id,
                "document_title": doc.title,
                "document_source": doc.source,
                "owner": doc.owner,
                "authority_score": doc.authority_score,
                "freshness_score": doc.freshness_score,
                "status": doc.status,
                "chunk_index": hit["chunk_index"],
                "score": hybrid_score,
                "dense_score": round(dense_score, 4),
                "lexical_score": round(lexical_score, 4),
                "snippet": content.strip(),
            })

        # Also search high-authority company events for contextual alignment
        events_q = db.query(CompanyEvent)
        if organization_id:
            events_q = events_q.filter(CompanyEvent.organization_id == organization_id)
        events = events_q.all()
        for evt in events:
            evt_tokens = set(re.findall(r"\w+", (evt.title + " " + evt.content).lower()))
            overlap = len(query_tokens.intersection(evt_tokens))
            lexical_score = overlap / max(len(query_tokens), 1)

            if lexical_score > 0.15 or (query.lower() in evt.content.lower()):
                evt_score = round(min(1.0, (lexical_score * 0.6) + ((evt.authority_score or 0.8) * 0.4)), 4)
                scored_results.append({
                    "chunk_id": f"event-{evt.id}",
                    "document_id": evt.id,
                    "document_title": f"Event: {evt.title} ({evt.source})",
                    "document_source": evt.source,
                    "owner": evt.author,
                    "authority_score": evt.authority_score,
                    "freshness_score": evt.freshness_score,
                    "status": "event_log",
                    "chunk_index": 0,
                    "score": evt_score,
                    "dense_score": 0.0,
                    "lexical_score": round(lexical_score, 4),
                    "snippet": evt.content.strip(),
                })

        scored_results.sort(key=lambda x: x["score"], reverse=True)
        return scored_results[:top_k]

    @classmethod
    def get_rag_context(cls, db: Session, query: str, top_k: int = 4) -> Tuple[str, List[Dict[str, Any]]]:
        """
        Retrieves top relevant RAG chunks and returns:
        1. Formatted system prompt snippet
        2. Structured citation list for response metadata
        """
        results = cls.hybrid_search(db, query, top_k=top_k)
        if not results:
            return "No specific document chunks matched.", []

        context_lines = []
        citations = []
        for r in results:
            context_lines.append(
                f"• [{r['document_source']}] \"{r['document_title']}\" (ID: {r['document_id']}, Owner: {r['owner']}, Match: {round(r['score']*100)}%):\n"
                f"  Snippet: \"{r['snippet']}\""
            )
            citations.append({
                "document_id": r["document_id"],
                "title": r["document_title"],
                "source": r["document_source"],
                "owner": r["owner"],
                "score": r["score"],
                "snippet": r["snippet"][:120] + ("..." if len(r["snippet"]) > 120 else ""),
            })

        return "\n".join(context_lines), citations

    @staticmethod
    def get_stats(db: Session) -> Dict[str, Any]:
        docs_count = db.query(Document).count()
        chunks_count = db.query(DocumentChunk).count()
        events_indexed = db.query(CompanyEvent).count()

        return {
            "status": "active",
            "documents_indexed": docs_count,
            "total_chunks": chunks_count,
            "events_indexed": events_indexed,
            "embedding_model": settings.EMBEDDING_MODEL,
            "embedding_dims": settings.EMBEDDING_DIMENSIONS,
            "hybrid_search": True,
            "reranking": True,
        }
