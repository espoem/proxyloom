"""Render the README accuracy table from the latest emitted accuracy.evaluated result.

With no result yet, the table says so explicitly: no fixture or invented numbers are ever written to the README.
The file is the append-only JSONL written by apps/accuracy_eval after a real run.
"""

from __future__ import annotations

import argparse
import json
from pathlib import Path

from proxyloom_contracts.accuracy import AccuracyEvaluatedEvent

START = "<!-- accuracy-table:start -->"
END = "<!-- accuracy-table:end -->"
DEFAULT_RESULT = Path("/tmp/accuracy-eval/accuracy.evaluated.v1.jsonl")
NO_RUN = (
	"No accuracy evaluation has run yet. The first real run happens in deploy slice 24; "
	"run `mise exec -- pnpm nx run normalizer:integration` to check the known-answer seam without writing "
	"numbers to this table."
)


def _share(value: float | None) -> str:
	return "n/a" if value is None else f"{value:.1%}"


def render(event: AccuracyEvaluatedEvent) -> str:
	"""Build the table body from a validated result event."""
	lines = [f"Run date: {event.data.run_date} (run `{event.data.run_id}`).", ""]
	lines.append("| Source | Completeness | Field accuracy | Freshness in run window |")
	lines.append("| --- | --- | --- | --- |")
	for source in ("nrpzs", "ema"):
		metric = event.data.sources[source]
		fields = ", ".join(f"{name}: {_share(value)}" for name, value in sorted(metric.field_accuracy.items()))
		freshness = metric.freshness
		lines.append(
			f"| {source} | {_share(metric.completeness)} | {fields or 'n/a'} | "
			f"{_share(freshness.within_run_window_share)} ({freshness.within_run_window}/{freshness.records}) |"
		)
	lines.append("")
	lines.append("Sources: ÚZIS ČR (CC BY 4.0) and the European Medicines Agency (EMA legal notice).")
	return "\n".join(lines)


def replace_section(readme: str, body: str) -> str:
	"""Replace exactly the marked block, keeping the rest of the README byte-for-byte."""
	if START not in readme or END not in readme:
		raise ValueError(f"README must contain {START} and {END}")
	before, remainder = readme.split(START, 1)
	_old, after = remainder.split(END, 1)
	# A blank line after the start marker is what oxfmt keeps in the README.
	return f"{before}{START}\n\n{body}\n{END}{after}"


def latest_event(path: Path) -> AccuracyEvaluatedEvent | None:
	"""Use the last valid line: a partial final write must not hide earlier results or break the renderer."""
	if not path.exists():
		return None
	lines = [line for line in path.read_text(encoding="utf-8").splitlines() if line.strip()]
	for line in reversed(lines):
		try:
			return AccuracyEvaluatedEvent.model_validate(json.loads(line))
		except ValueError, TypeError:
			continue
	return None


def main() -> int:
	parser = argparse.ArgumentParser(description=__doc__)
	parser.add_argument("--event-file", type=Path, default=DEFAULT_RESULT)
	parser.add_argument("--readme", type=Path, default=Path("README.md"))
	args = parser.parse_args()
	event = latest_event(args.event_file)
	body = render(event) if event is not None else NO_RUN
	readme = args.readme.read_text(encoding="utf-8")
	updated = replace_section(readme, body)
	if updated != readme:
		args.readme.write_text(updated, encoding="utf-8")
	print(body)
	return 0


if __name__ == "__main__":
	raise SystemExit(main())
