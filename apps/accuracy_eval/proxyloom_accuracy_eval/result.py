"""Single source for the local result file and the README's no-result text (ADR 0007).

Both the evaluator that writes the JSONL and the renderer that reads it import these constants, so a change to the
path or to the no-run message cannot leave one side behind.
"""

from __future__ import annotations

from pathlib import Path
from typing import Final

DEFAULT_RESULT_PATH: Final = Path("/tmp/accuracy-eval/accuracy.evaluated.v1.jsonl")

NO_RUN_RESULT: Final = (
	"No accuracy evaluation has run yet. The first real run happens in deploy slice 24; "
	"run `mise exec -- pnpm nx run normalizer:integration` to check the known-answer seam without writing "
	"numbers to this table."
)
