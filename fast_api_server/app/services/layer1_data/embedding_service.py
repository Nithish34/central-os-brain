import hashlib
import logging
import math
import re
import time
from typing import List, Optional
import httpx

from app.core.config import settings
from app.core.ai_observability import capture_embedding

logger = logging.getLogger(__name__)


class EmbeddingService:
    """
    Production embedding service using Gemini's embedding API (default)
    with deterministic normalized hash-embedding fallback for offline/test environments.
    """

    @staticmethod
    def _normalize(vec: List[float]) -> List[float]:
        norm = math.sqrt(sum(x * x for x in vec))
        if norm <= 0:
            return vec
        return [round(x / norm, 6) for x in vec]

    @classmethod
    def hash_embed(cls, text: str, dims: Optional[int] = None) -> List[float]:
        target_dims = dims or settings.EMBEDDING_DIMENSIONS
        if not text:
            return [0.0] * target_dims

        vec = [0.0] * target_dims
        tokens = re.findall(r"\w+", text.lower())
        for token in tokens:
            h_word = int(hashlib.md5(token.encode("utf-8")).hexdigest(), 16)
            vec[h_word % target_dims] += 1.0 + (len(token) / 10.0)
            vec[(h_word >> 16) % target_dims] += 0.5 + (len(token) / 20.0)

            if len(token) >= 3:
                for i in range(len(token) - 2):
                    ngram = token[i : i + 3]
                    h_ng = int(hashlib.sha256(ngram.encode("utf-8")).hexdigest(), 16)
                    vec[h_ng % target_dims] += 0.35

        return cls._normalize(vec)

    @classmethod
    def _use_gemini(cls) -> bool:
        return (
            settings.EMBEDDING_PROVIDER.lower() == "gemini"
            and bool(settings.GEMINI_API_KEY)
            and settings.ENVIRONMENT != "test"
        )

    @classmethod
    def _gemini_embed_single(cls, text: str, dims: int) -> Optional[List[float]]:
        model = settings.EMBEDDING_MODEL
        url = (
            f"https://generativelanguage.googleapis.com/v1beta/models/{model}:embedContent"
            f"?key={settings.GEMINI_API_KEY}"
        )
        payload = {
            "model": f"models/{model}",
            "content": {"parts": [{"text": text[:8000]}]},
            "outputDimensionality": dims,
        }
        started_at = time.perf_counter()
        try:
            with httpx.Client(timeout=10.0) as client:
                resp = client.post(url, json=payload)
                resp.raise_for_status()
                values = resp.json().get("embedding", {}).get("values")
                if isinstance(values, list) and len(values) > 0:
                    capture_embedding(
                        model=model,
                        input_value=text[:8000],
                        latency=time.perf_counter() - started_at,
                        http_status=resp.status_code,
                    )
                    return cls._normalize([float(v) for v in values])
        except Exception as exc:
            capture_embedding(
                model=model,
                input_value=text[:8000],
                latency=time.perf_counter() - started_at,
                error=type(exc).__name__,
            )
            logger.warning(f"[EmbeddingService] Gemini embedContent failed, falling back to hash: {exc}")
        return None

    @classmethod
    def embed_text(cls, text: str, dims: Optional[int] = None) -> List[float]:
        target_dims = dims or settings.EMBEDDING_DIMENSIONS
        if not text or not text.strip():
            return [0.0] * target_dims

        if cls._use_gemini():
            vec = cls._gemini_embed_single(text, target_dims)
            if vec is not None:
                return vec

        return cls.hash_embed(text, target_dims)

    @classmethod
    def embed_batch(cls, texts: List[str], dims: Optional[int] = None) -> List[List[float]]:
        target_dims = dims or settings.EMBEDDING_DIMENSIONS
        if not texts:
            return []

        if cls._use_gemini():
            model = settings.EMBEDDING_MODEL
            url = (
                f"https://generativelanguage.googleapis.com/v1beta/models/{model}:batchEmbedContents"
                f"?key={settings.GEMINI_API_KEY}"
            )
            requests_body = [
                {
                    "model": f"models/{model}",
                    "content": {"parts": [{"text": (t or " ")[:8000]}]},
                    "outputDimensionality": target_dims,
                }
                for t in texts
            ]
            started_at = time.perf_counter()
            try:
                with httpx.Client(timeout=15.0) as client:
                    resp = client.post(url, json={"requests": requests_body})
                    resp.raise_for_status()
                    embeddings = resp.json().get("embeddings", [])
                    if len(embeddings) == len(texts):
                        capture_embedding(
                            model=model,
                            input_value=[(text or " ")[:8000] for text in texts],
                            latency=time.perf_counter() - started_at,
                            http_status=resp.status_code,
                        )
                        return [
                            cls._normalize([float(v) for v in item.get("values", [])])
                            for item in embeddings
                        ]
            except Exception as exc:
                capture_embedding(
                    model=model,
                    input_value=[(text or " ")[:8000] for text in texts],
                    latency=time.perf_counter() - started_at,
                    error=type(exc).__name__,
                )
                logger.warning(f"[EmbeddingService] Gemini batchEmbedContents failed, falling back: {exc}")

        return [cls.hash_embed(t, target_dims) for t in texts]
