"""Pure metric computation: completeness, field accuracy and freshness (ADR 0007).

Definitions:

- A key is either in the ground truth, in the normalized database, or both. Completeness is matched / ground
  truth. It is null (``n/a``) when the ground truth has no keys; there is no division by zero.
- Field accuracy is computed only over matched keys. A field agrees when both sides normalize to the same value;
  both absent agrees, one absent disagrees, and a value that failed normalization never agrees. It is ``n/a``
  when there are no matched keys.
- The first occurrence of a duplicate key on each side is used for comparison; every repeat after the first
  increments the duplicate counter (extra occurrences, not distinct duplicated keys).
- Freshness buckets are disjoint, in this order: inside the run window, under one hour old, under one day old,
  older. A negative age from clock skew is clamped to zero, so a future ``crawled_at`` falls in ``under_one_hour``
  rather than becoming "negative". The share of records crawled in the window is ``n/a`` when there are no records.
- Memory is bounded by the number of distinct truth keys: only their compared, normalized fields are kept. The
  stored side is consumed in one pass and never accumulated.
"""

from __future__ import annotations

from collections.abc import Iterable, Mapping
from dataclasses import dataclass
from datetime import datetime, timedelta
from typing import Any, Literal

from proxyloom_accuracy_eval.fields import FieldSpec
from proxyloom_accuracy_eval.normalization import Normalized, equals
from proxyloom_contracts.accuracy import Freshness, SourceMetrics


@dataclass(frozen=True)
class StoredRow:
	natural_key: str
	record: Mapping[str, Any]
	crawled_at: datetime


def _at_path(record: Mapping[str, Any], dotted: str) -> object:
	"""Read one dotted path from a stored record, returning None when any step is absent."""
	node: Any = record
	for part in dotted.split("."):
		if not isinstance(node, Mapping) or part not in node:
			return None
		node = node[part]
	return node


def clamped_age(run_at: datetime, crawled_at: datetime) -> timedelta:
	"""Age of a crawled record, with clock skew (a future timestamp) clamped to zero."""
	return max(timedelta(0), run_at - crawled_at)


def compute_metrics(
	*,
	source: Literal["nrpzs", "ema"],
	ground_truth: Iterable[tuple[str, Mapping[str, Any]]],
	stored: Iterable[StoredRow],
	fields: tuple[FieldSpec, ...],
	run_at: datetime,
	window_start: datetime,
	window_end: datetime,
) -> SourceMetrics:
	"""Compute every metric of one Source, holding only normalized truth fields in memory."""
	truth: dict[str, tuple[Normalized, ...]] = {}
	truth_duplicates = 0
	for key, record in ground_truth:
		if key in truth:
			truth_duplicates += 1
			continue
		truth[key] = tuple(spec.normalize(record.get(spec.ground_truth_column)) for spec in fields)

	correct = [0] * len(fields)
	matched = 0
	extra = 0
	stored_duplicates = 0
	seen_stored: set[str] = set()
	buckets = {"within_run_window": 0, "under_one_hour": 0, "under_one_day": 0, "older": 0}
	for row in stored:
		if window_start <= row.crawled_at <= window_end:
			buckets["within_run_window"] += 1
		else:
			age = clamped_age(run_at, row.crawled_at)
			if age < timedelta(hours=1):
				buckets["under_one_hour"] += 1
			elif age < timedelta(days=1):
				buckets["under_one_day"] += 1
			else:
				buckets["older"] += 1
		if row.natural_key in seen_stored:
			stored_duplicates += 1
			continue
		seen_stored.add(row.natural_key)
		truth_values = truth.get(row.natural_key)
		if truth_values is None:
			extra += 1
			continue
		matched += 1
		for index, spec in enumerate(fields):
			stored_value = spec.normalize(_at_path(row.record, spec.stored_path))
			if equals(truth_values[index], stored_value):
				correct[index] += 1

	truth_count = len(truth)
	missing = truth_count - matched
	completeness = matched / truth_count if truth_count else None
	field_accuracy: dict[str, float | None] = {
		spec.name: correct[index] / matched if matched else None for index, spec in enumerate(fields)
	}
	total = len(seen_stored) + stored_duplicates
	freshness = Freshness(
		records=total,
		within_run_window=buckets["within_run_window"],
		under_one_hour=buckets["under_one_hour"],
		under_one_day=buckets["under_one_day"],
		older=buckets["older"],
		within_run_window_share=buckets["within_run_window"] / total if total else None,
	)

	return SourceMetrics(
		source=source,
		ground_truth_keys=truth_count,
		matched_keys=matched,
		missing_keys=missing,
		extra_keys=extra,
		duplicate_ground_truth_keys=truth_duplicates,
		duplicate_stored_keys=stored_duplicates,
		completeness=completeness,
		field_accuracy=field_accuracy,
		freshness=freshness,
	)
