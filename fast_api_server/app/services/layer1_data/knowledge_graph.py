import logging
from typing import Dict, Any, List, Optional
from sqlalchemy.orm import Session

from app.core.config import settings
from app.models.document import Document
from app.models.event import CompanyEvent
from app.models.conflict import Conflict

logger = logging.getLogger(__name__)

try:
    from neo4j import GraphDatabase
except ImportError:
    GraphDatabase = None  # type: ignore


class KnowledgeGraphService:
    """
    Production Knowledge Graph service backed by Neo4j 5.x,
    with automatic SQL-derived fallback when Neo4j is unconfigured or offline.
    """

    _driver = None

    @classmethod
    def _get_driver(cls):
        if not settings.NEO4J_URI or GraphDatabase is None or settings.ENVIRONMENT == "test":
            return None
        if cls._driver is None:
            auth = (
                (settings.NEO4J_USER, settings.NEO4J_PASSWORD)
                if settings.NEO4J_PASSWORD
                else None
            )
            cls._driver = GraphDatabase.driver(settings.NEO4J_URI, auth=auth)
        return cls._driver

    @classmethod
    def close(cls) -> None:
        if cls._driver is not None:
            cls._driver.close()
            cls._driver = None

    @classmethod
    def is_connected(cls) -> bool:
        driver = cls._get_driver()
        if driver is None:
            return False
        try:
            driver.verify_connectivity()
            return True
        except Exception as exc:
            logger.debug(f"[KnowledgeGraph] Neo4j connectivity check failed: {exc}")
            return False

    @classmethod
    def _run_write(cls, cypher: str, params: Dict[str, Any]) -> bool:
        driver = cls._get_driver()
        if driver is None:
            return False
        try:
            with driver.session(database=settings.NEO4J_DATABASE) as session:
                session.run(cypher, **params)
            return True
        except Exception as exc:
            logger.warning(f"[KnowledgeGraph] Neo4j write failed: {exc}")
            return False

    @classmethod
    def sync_document(
        cls,
        doc_id: str,
        organization_id: str,
        title: str,
        source: str,
        owner: str,
        status: str,
    ) -> bool:
        cypher = """
        MERGE (d:Document {id: $id, organization_id: $org_id})
        SET d.title = $title, d.source = $source, d.status = $status
        MERGE (t:Team {name: $owner, organization_id: $org_id})
        MERGE (d)-[:OWNED_BY]->(t)
        """
        return cls._run_write(
            cypher,
            {
                "id": doc_id,
                "org_id": organization_id,
                "title": title,
                "source": source,
                "owner": owner or "Platform",
                "status": status,
            },
        )

    @classmethod
    def sync_event(
        cls,
        event_id: str,
        organization_id: str,
        title: str,
        source: str,
        author: str,
        document_id: Optional[str] = None,
    ) -> bool:
        cypher = """
        MERGE (e:Event {id: $id, organization_id: $org_id})
        SET e.title = $title, e.source = $source, e.author = $author
        """
        if document_id:
            cypher += """
            WITH e
            MERGE (d:Document {id: $doc_id, organization_id: $org_id})
            MERGE (e)-[:DEFINED_BY]->(d)
            """
        return cls._run_write(
            cypher,
            {
                "id": event_id,
                "org_id": organization_id,
                "title": title,
                "source": source,
                "author": author or "System",
                "doc_id": document_id,
            },
        )

    @classmethod
    def sync_conflict(
        cls,
        conflict_id: str,
        organization_id: str,
        title: str,
        severity: str,
        status: str,
        document_id: Optional[str] = None,
        evidence_ids: Optional[List[str]] = None,
    ) -> bool:
        cypher = """
        MERGE (c:Conflict {id: $id, organization_id: $org_id})
        SET c.title = $title, c.severity = $severity, c.status = $status
        """
        if document_id:
            cypher += """
            WITH c
            MERGE (d:Document {id: $doc_id, organization_id: $org_id})
            MERGE (d)-[:CONTRADICTED_BY]->(c)
            """
        ok = cls._run_write(
            cypher,
            {
                "id": conflict_id,
                "org_id": organization_id,
                "title": title,
                "severity": severity,
                "status": status,
                "doc_id": document_id,
            },
        )
        if ok and evidence_ids:
            for ev_id in evidence_ids:
                cls._run_write(
                    """
                    MERGE (c:Conflict {id: $cid, organization_id: $org_id})
                    MERGE (e:Event {id: $eid, organization_id: $org_id})
                    MERGE (c)-[:CITES]->(e)
                    """,
                    {"cid": conflict_id, "eid": ev_id, "org_id": organization_id},
                )
        return ok

    @classmethod
    def get_related_context(
        cls,
        db: Session,
        organization_id: str,
        document_ids: List[str],
    ) -> List[Dict[str, Any]]:
        if not document_ids:
            return []

        driver = cls._get_driver()
        if driver is not None:
            try:
                with driver.session(database=settings.NEO4J_DATABASE) as session:
                    res = session.run(
                        """
                        MATCH (d:Document {organization_id: $org_id})-[r]-(n)
                        WHERE d.id IN $doc_ids
                        RETURN d.id AS document_id, type(r) AS relationship, labels(n) AS labels, n.id AS target_id, n.title AS target_title
                        LIMIT 20
                        """,
                        org_id=organization_id,
                        doc_ids=document_ids,
                    )
                    return [dict(record) for record in res]
            except Exception as exc:
                logger.debug(f"[KnowledgeGraph] Neo4j read fallback: {exc}")

        # SQL fallback: return related conflicts for the matched documents
        conflicts = (
            db.query(Conflict)
            .filter(
                Conflict.organization_id == organization_id,
                Conflict.document_id.in_(document_ids),
            )
            .limit(10)
            .all()
        )
        return [
            {
                "document_id": c.document_id,
                "relationship": "CONTRADICTED_BY",
                "labels": ["Conflict"],
                "target_id": c.id,
                "target_title": c.title,
            }
            for c in conflicts
        ]

    @classmethod
    def get_stats(cls, db: Session) -> Dict[str, Any]:
        driver = cls._get_driver()
        if driver is not None:
            try:
                with driver.session(database=settings.NEO4J_DATABASE) as session:
                    node_rec = session.run("MATCH (n) RETURN count(n) AS cnt").single()
                    edge_rec = session.run("MATCH ()-[r]->() RETURN count(r) AS cnt").single()
                    return {
                        "status": "active",
                        "mode": "neo4j_live",
                        "backend": "Neo4j 5.x",
                        "uri": settings.NEO4J_URI,
                        "nodes": int(node_rec["cnt"]) if node_rec else 0,
                        "edges": int(edge_rec["cnt"]) if edge_rec else 0,
                        "labels": ["Document", "Event", "Team", "Conflict"],
                        "relationships": ["DEFINED_BY", "CONTRADICTED_BY", "OWNED_BY", "CITES"],
                    }
            except Exception as exc:
                logger.debug(f"[KnowledgeGraph] Neo4j stats fallback: {exc}")

        docs_count = db.query(Document).count()
        events_count = db.query(CompanyEvent).count()
        conflicts_count = db.query(Conflict).count()
        return {
            "status": "active",
            "mode": "sql_fallback",
            "backend": "Neo4j 5.x (SQL fallback)",
            "uri": settings.NEO4J_URI or "unconfigured",
            "nodes": docs_count + events_count + conflicts_count,
            "edges": conflicts_count * 2 + events_count,
            "labels": ["Document", "Event", "Team", "Conflict"],
            "relationships": ["DEFINED_BY", "CONTRADICTED_BY", "OWNED_BY", "CITES"],
        }
