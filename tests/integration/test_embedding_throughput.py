"""Persistent integration test: embedding throughput on real user messages."""

from __future__ import annotations

import json
import os
from pathlib import Path

import pytest

from scripts.benchmark.embedding_throughput.client import (
    DEFAULT_BASE_URL,
    embed_batch,
    server_is_reachable,
)
from scripts.benchmark.embedding_throughput.db import (
    DEFAULT_OPENCODE_DIR,
    collect_user_texts,
)
from scripts.benchmark.embedding_throughput.throughput import measure_throughput

pytestmark = pytest.mark.integration


def test_embedding_throughput_over_opencode_user_messages() -> None:
    base_url = os.environ.get("EMBEDDING_BASE_URL", DEFAULT_BASE_URL)
    if not server_is_reachable(base_url):
        pytest.skip(f"embedding server not reachable at {base_url}")

    db_dir = Path(os.environ.get("OPENCODE_DB_DIR", DEFAULT_OPENCODE_DIR))
    sample = collect_user_texts(db_dir, limit=64)
    assert sample.texts, "expected at least one user text part"

    report = measure_throughput(
        lambda texts: embed_batch(texts, base_url=base_url),
        sample.texts,
        batch_size=8,
    )
    print(json.dumps(report.model_dump(), sort_keys=True))

    assert report.texts == len(sample.texts)
    assert report.batches >= 1
    assert report.tokens > 0
    assert report.chars > 0
    assert report.wall_s > 0.0
    assert report.texts_per_s > 0.0
    assert report.tokens_per_s > 0.0
    assert report.dimension > 0
    assert report.mean_latency_s > 0.0
