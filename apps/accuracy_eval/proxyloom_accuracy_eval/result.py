"""The local result file the evaluator appends to and `scripts/evidence.ts record` reads (ADR 0007, ADR 0011)."""

from __future__ import annotations

from pathlib import Path
from typing import Final

DEFAULT_RESULT_PATH: Final = Path("/tmp/accuracy-eval/accuracy.evaluated.v1.jsonl")
