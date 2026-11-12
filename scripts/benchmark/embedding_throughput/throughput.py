"""Batched embedding throughput measurement."""

from __future__ import annotations

import time
from collections.abc import Callable, Sequence

from pydantic import BaseModel, ConfigDict

from scripts.benchmark.embedding_throughput.client import EmbeddingBatch

EmbedFunction = Callable[[Sequence[str]], EmbeddingBatch]


class ThroughputReport(BaseModel):
    """Aggregated throughput over a text sample."""

    model_config = ConfigDict(frozen=True)

    texts: int
    batches: int
    tokens: int
    chars: int
    wall_s: float
    texts_per_s: float
    tokens_per_s: float
    chars_per_s: float
    mean_latency_s: float
    p50_latency_s: float
    p95_latency_s: float
    dimension: int


def _percentile(values: list[float], fraction: float) -> float:
    if not values:
        message = "percentile requires at least one value"
        raise ValueError(message)
    ordered = sorted(values)
    index = round(fraction * (len(ordered) - 1))
    return ordered[index]


def measure_throughput(
    embed: EmbedFunction,
    texts: Sequence[str],
    batch_size: int = 16,
) -> ThroughputReport:
    """Embed all texts in fixed batches and compute throughput metrics."""
    if not texts:
        message = "measure_throughput requires at least one text"
        raise ValueError(message)
    if batch_size < 1:
        message = f"batch_size must be positive, got {batch_size}"
        raise ValueError(message)

    started = time.perf_counter()
    tokens = 0
    chars = 0
    latencies: list[float] = []
    dimension = -1
    batches = 0
    for offset in range(0, len(texts), batch_size):
        chunk = texts[offset : offset + batch_size]
        batch = embed(chunk)
        batches += 1
        tokens += batch.total_tokens
        chars += sum(len(text) for text in chunk)
        latencies.append(batch.latency_s)
        if dimension < 0:
            dimension = len(batch.vectors[0])
        for vector in batch.vectors:
            if len(vector) != dimension:
                message = f"inconsistent vector dimension {len(vector)}"
                raise ValueError(message)
    wall_s = time.perf_counter() - started
    if wall_s <= 0.0:
        message = "non-positive wall clock during measurement"
        raise ValueError(message)
    return ThroughputReport(
        texts=len(texts),
        batches=batches,
        tokens=tokens,
        chars=chars,
        wall_s=wall_s,
        texts_per_s=len(texts) / wall_s,
        tokens_per_s=tokens / wall_s,
        chars_per_s=chars / wall_s,
        mean_latency_s=sum(latencies) / len(latencies),
        p50_latency_s=_percentile(latencies, 0.50),
        p95_latency_s=_percentile(latencies, 0.95),
        dimension=dimension,
    )
