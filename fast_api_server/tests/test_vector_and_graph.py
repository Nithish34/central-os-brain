import json
from unittest.mock import MagicMock, patch

from app.core.config import settings
from app.models.document import Document, DocumentChunk
from app.models.conflict import Conflict
from app.services.layer1_data.embedding_service import EmbeddingService
from app.services.layer1_data.vector_store import VectorStoreService
from app.services.layer1_data.knowledge_graph import KnowledgeGraphService
from app.services.layer2_intelligence.rag_engine import RAGEngineService
from worker_main import run_once


def test_embedding_service_hash_fallback_dimensions():
    vec = EmbeddingService.embed_text("OAuth2 token rotation policy")
    assert len(vec) == settings.EMBEDDING_DIMENSIONS
    assert any(v != 0.0 for v in vec)


def test_embedding_service_gemini_live_call_mocked():
    mock_resp = MagicMock()
    mock_resp.json.return_value = {"embedding": {"values": [0.5] * 768}}
    mock_resp.raise_for_status.return_value = None

    with patch.object(EmbeddingService, "_use_gemini", return_value=True):
        with patch("httpx.Client.post", return_value=mock_resp):
            vec = EmbeddingService.embed_text("Test Gemini embedding", dims=768)
            assert len(vec) == 768
            assert abs(sum(x * x for x in vec) - 1.0) < 1e-4


def test_vector_store_tenant_isolation_and_ranking(db, org_a, org_b):
    doc_a = Document(
        id="doc-vec-a",
        organization_id=org_a.id,
        source="Notion",
        title="OAuth2 Security Standard",
        content="All services must enforce OAuth2 token rotation.",
        author="Alice",
        owner="Security",
        timestamp="2026-11-28T10:00:00Z",
        status="healthy",
    )
    doc_b = Document(
        id="doc-vec-b",
        organization_id=org_b.id,
        source="Notion",
        title="OAuth2 Security Standard Org B",
        content="Org B OAuth2 token rotation policy.",
        author="Bob",
        owner="Security",
        timestamp="2026-11-28T10:00:00Z",
        status="healthy",
    )
    db.add_all([doc_a, doc_b])
    db.flush()

    vec_a = EmbeddingService.embed_text(doc_a.content)
    vec_b = EmbeddingService.embed_text(doc_b.content)
    chunk_a = DocumentChunk(
        id="chk-vec-a",
        organization_id=org_a.id,
        document_id=doc_a.id,
        chunk_index=0,
        content=doc_a.content,
        embedding_json=json.dumps(vec_a),
    )
    chunk_b = DocumentChunk(
        id="chk-vec-b",
        organization_id=org_b.id,
        document_id=doc_b.id,
        chunk_index=0,
        content=doc_b.content,
        embedding_json=json.dumps(vec_b),
    )
    db.add_all([chunk_a, chunk_b])
    db.commit()

    q_vec = EmbeddingService.embed_text("OAuth2 token rotation")
    hits_a = VectorStoreService.similarity_search(db, q_vec, organization_id=org_a.id, top_k=5)
    assert len(hits_a) == 1
    assert hits_a[0]["chunk_id"] == "chk-vec-a"

    rag_hits_a = RAGEngineService.hybrid_search(db, "OAuth2 token rotation", top_k=5, organization_id=org_a.id)
    assert all(h["document_id"] != "doc-vec-b" for h in rag_hits_a)


def test_knowledge_graph_sql_fallback_and_neo4j_mock(db, org_a):
    doc = Document(
        id="doc-kg-1",
        organization_id=org_a.id,
        source="GitHub",
        title="API Auth Spec",
        content="Use OAuth2",
        author="Alice",
        owner="Platform",
        timestamp="2026-11-28T10:00:00Z",
        status="stale",
    )
    db.add(doc)
    db.flush()
    conflict = Conflict(
        id="conf-kg-1",
        organization_id=org_a.id,
        title="Auth Drift",
        severity="high",
        domain="Engineering",
        document_id=doc.id,
        old_claim="JWT",
        new_claim="OAuth2",
        recommended_update="Update to OAuth2",
        business_impact="Drift",
        owner="Platform",
        status="open",
        detected_by="agent-engineering",
    )
    db.add(conflict)
    db.commit()

    stats = KnowledgeGraphService.get_stats(db)
    assert stats["mode"] == "sql_fallback"
    assert stats["nodes"] >= 2

    rel = KnowledgeGraphService.get_related_context(db, org_a.id, [doc.id])
    assert any(r["target_id"] == "conf-kg-1" for r in rel)


def test_worker_main_run_once(db):
    res = run_once(db)
    assert "workers" in res
    assert "slack_poller" in res
