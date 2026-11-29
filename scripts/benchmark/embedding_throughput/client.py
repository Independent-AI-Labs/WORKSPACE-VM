"""Minimal OpenAI-compatible embeddings client using urllib."""

from __future__ import annotations

import json
import time
import urllib.request
from collections.abc import Sequence

from pydantic import BaseModel, ConfigDict

DEFAULT_BASE_URL = "http://127.0.0.1:8766"
DEFAULT_MODEL = "nemotron"
HTTP_OK = 200


class EmbeddingBatch(BaseModel):
    """One server response: vectors, token usage, and wall time."""

    model_config = ConfigDict(frozen=True)

    vectors: tuple[tuple[float, ...], ...]
    total_tokens: int
    latency_s: float


def _parse_response(payload: bytes) -> tuple[tuple[tuple[float, ...], ...], int]:
    decoded = json.loads(payload)
    if not isinstance(decoded, dict):
        message = "embedding response is not a JSON object"
        raise TypeError(message)
    data = decoded["data"]
    usage = decoded["usage"]
    if not isinstance(data, list) or not isinstance(usage, dict):
        message = "embedding response lacks data list or usage object"
        raise TypeError(message)
    vectors: list[tuple[float, ...]] = []
    for item in data:
        if not isinstance(item, dict):
            message = "embedding item is not an object"
            raise TypeError(message)
        raw = item["embedding"]
        if not isinstance(raw, list):
            message = "embedding vector is not a list"
            raise TypeError(message)
        vectors.append(tuple(float(value) for value in raw))
    tokens = usage.get("total_tokens", usage.get("prompt_tokens"))
    if not isinstance(tokens, int):
        message = "embedding usage has no integer token count"
        raise TypeError(message)
    return tuple(vectors), tokens


def embed_batch(
    texts: Sequence[str],
    base_url: str = DEFAULT_BASE_URL,
    model: str = DEFAULT_MODEL,
    timeout_s: float = 120.0,
) -> EmbeddingBatch:
    """Embed one batch of texts and return vectors plus token usage."""
    if not texts:
        message = "embed_batch requires at least one text"
        raise ValueError(message)
    body = json.dumps({"input": list(texts), "model": model}).encode("utf-8")
    request = urllib.request.Request(
        f"{base_url.rstrip('/')}/v1/embeddings",
        data=body,
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    started = time.perf_counter()
    with urllib.request.urlopen(request, timeout=timeout_s) as response:
        raw = response.read()
    latency_s = time.perf_counter() - started
    vectors, tokens = _parse_response(raw)
    if len(vectors) != len(texts):
        message = f"expected {len(texts)} vectors, received {len(vectors)}"
        raise ValueError(message)
    return EmbeddingBatch(vectors=vectors, total_tokens=tokens, latency_s=latency_s)


def server_is_reachable(
    base_url: str = DEFAULT_BASE_URL, timeout_s: float = 2.0
) -> bool:
    """Probe the /health endpoint without raising on refusal."""
    request = urllib.request.Request(f"{base_url.rstrip('/')}/health")
    try:
        with urllib.request.urlopen(request, timeout=timeout_s) as response:
            return int(response.status) == HTTP_OK
    except OSError:
        return False


def server_is_ready(
    base_url: str = DEFAULT_BASE_URL,
    model: str = DEFAULT_MODEL,
    timeout_s: float = 30.0,
) -> bool:
    """Report whether the server can actually produce an embedding.

    A 200 from /health only proves the HTTP listener is up. The model may
    still be loading or wedged, in which case a benchmark request blocks
    until the caller's timeout instead of failing. Callers that skip when no
    server is available need this stronger precondition, so a hung model is
    reported as not ready rather than hanging the run.
    """
    if not server_is_reachable(base_url):
        return False
    try:
        batch = embed_batch(
            ["ready"], base_url=base_url, model=model, timeout_s=timeout_s
        )
    except (OSError, ValueError, TypeError, KeyError):
        return False
    return len(batch.vectors) == 1 and len(batch.vectors[0]) > 0
