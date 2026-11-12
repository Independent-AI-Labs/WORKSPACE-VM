"""CLI: measure embedding throughput over OpenCode user messages."""

from __future__ import annotations

import argparse
import json
from pathlib import Path

from scripts.benchmark.embedding_throughput.client import DEFAULT_BASE_URL, embed_batch
from scripts.benchmark.embedding_throughput.db import (
    DEFAULT_OPENCODE_DIR,
    collect_user_texts,
)
from scripts.benchmark.embedding_throughput.throughput import measure_throughput


def _parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Measure embedding throughput on OpenCode user messages.",
    )
    parser.add_argument(
        "--db-dir",
        type=Path,
        default=DEFAULT_OPENCODE_DIR,
        help="directory holding opencode.db and shard-*.db files",
    )
    parser.add_argument("--base-url", default=DEFAULT_BASE_URL)
    parser.add_argument("--model", default="nemotron")
    parser.add_argument("--limit", type=int, default=200)
    parser.add_argument("--batch-size", type=int, default=16)
    return parser.parse_args()


def main() -> int:
    args = _parse_args()
    sample = collect_user_texts(args.db_dir, limit=args.limit)
    report = measure_throughput(
        lambda texts: embed_batch(texts, base_url=args.base_url, model=args.model),
        sample.texts,
        batch_size=args.batch_size,
    )
    payload = report.model_dump()
    payload["db_dir"] = str(args.db_dir)
    payload["base_url"] = args.base_url
    print(json.dumps(payload, indent=2, sort_keys=True))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
