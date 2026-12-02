"""Pure metric computation: completeness, field accuracy and freshness (ADR 0007).

Definitions:

- A key is either in the ground truth, in the normalized database, or both. Completeness is matched / ground
  truth. It is null (``n/a``) when the ground truth has no keys; there is no division by zero.
- Field accuracy is computed only over matched keys. A field agrees when both sides normalize to the same value;
  both absent agrees, one absent disagrees, and a value that failed normalization never agrees. It is ``n/a``
  when there are no matched keys.
- The first occurrence of a duplicate key on each side is used for comparison; the rest are counted but ignored.
- Freshness buckets are disjoint, in this order: inside the run window, under one hour old, under one day old,
  older. The share of records crawled in the window is ``n/a`` when there are no records.
"""

from __future__ import annotations

from collections.abc import Iterable, Mapping
from dataclasses import dataclass
from datetime import datetime, timedelta
from typing import Any, Literal

from proxyloom_accuracy_eval.fields import FieldSpec, extract
from proxyloom_accuracy_eval.normalization import equals
from proxyloom_contracts.accuracy import Freshness, SourceMetrics


@dataclass(frozen=True)
class StoredRow:
	natural_key: str
	record: Mapping[str, Any]
	crawled_at: datetime


def _duplicates(keys: Iterable[str]) -> tuple[dict[str, Any], int]:
	"""First occurrence wins; return the mapping and the number of duplicated keys."""
	first: dict[str, Any] = {}
	duplicated: set[str] = set()
	for item in keys:
		if item in first:
			duplicated.add(item)
		else:
			first[item] = item
	return first, len(duplicated)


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
	"""Compute every metric of one Source from already parsed rows."""
	truth_pairs = list(ground_truth)
	stored_rows = list(stored)
	truth, truth_duplicates = _duplicates(key for key, _record in truth_pairs)
	stored_by_key, stored_duplicates = _duplicates(row.natural_key for row in stored_rows)
	truth_values: dict[str, Mapping[str, Any]] = {}
	for key, record in truth_pairs:
		truth_values.setdefault(key, record)
	stored_values: dict[str, Mapping[str, Any]] = {}
	for row in stored_rows:
		stored_values.setdefault(row.natural_key, row.record)

	matched = set(truth) & set(stored_by_key)
	missing = set(truth) - set(stored_by_key)
	extra = set(stored_by_key) - set(truth)
	completeness = len(matched) / len(truth_values) if truth_values else None

	field_accuracy: dict[str, float | None] = {}
	for spec in fields:
		correct = 0
		for key in matched:
			truth_value: object = truth_values[key].get(spec.ground_truth_column)
			stored_value: object = extract(stored_values[key], spec.stored_path)
			if equals(spec.normalize(truth_value), spec.normalize(stored_value)):
				correct += 1
		field_accuracy[spec.name] = correct / len(matched) if matched else None

	buckets = {"within_run_window": 0, "under_one_hour": 0, "under_one_day": 0, "older": 0}
	for row in stored_rows:
		if window_start <= row.crawled_at <= window_end:
			buckets["within_run_window"] += 1
			continue
		age = run_at - row.crawled_at
		if age < timedelta(hours=1):
			buckets["under_one_hour"] += 1
		elif age < timedelta(days=1):
			buckets["under_one_day"] += 1
		else:
			buckets["older"] += 1
	total = len(stored_rows)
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
		ground_truth_keys=len(truth_values),
		matched_keys=len(matched),
		missing_keys=len(missing),
		extra_keys=len(extra),
		duplicate_ground_truth_keys=truth_duplicates,
		duplicate_stored_keys=stored_duplicates,
		completeness=completeness,
		field_accuracy=field_accuracy,
		freshness=freshness,
	)
