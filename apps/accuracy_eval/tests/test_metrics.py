"""Known-answer tests for the three metric families, including duplicates and empty ground truth."""

from __future__ import annotations

import tracemalloc
from collections.abc import Iterator
from datetime import UTC, datetime, timedelta
from typing import Any

from proxyloom_accuracy_eval.fields import FieldSpec
from proxyloom_accuracy_eval.metrics import StoredRow, clamped_age, compute_metrics
from proxyloom_accuracy_eval.normalization import text_casefold

RUN_AT = datetime(2026, 12, 1, 12, 0, tzinfo=UTC)
WINDOW_START = RUN_AT - timedelta(minutes=15)
FIELDS = (FieldSpec("name", "name", "name", text_casefold),)


def test_completeness_field_accuracy_and_extra_keys_are_exact() -> None:
	truth = [
		("nrpzs:A:A1", {"name": "  Nemocnice  "}),
		("nrpzs:B:B1", {"name": "Klinika"}),
		("nrpzs:C:C1", {"name": "Missing from DB"}),
		("nrpzs:C:C1", {"name": "Duplicate truth row"}),
	]
	stored = [
		StoredRow("nrpzs:A:A1", {"name": "nemocnice"}, RUN_AT),
		StoredRow("nrpzs:B:B1", {"name": "Different"}, RUN_AT - timedelta(minutes=30)),
		StoredRow("nrpzs:D:D1", {"name": "Extra"}, RUN_AT - timedelta(days=2)),
		StoredRow("nrpzs:D:D1", {"name": "Duplicate stored row"}, RUN_AT),
	]
	metrics = compute_metrics(
		source="nrpzs",
		ground_truth=truth,
		stored=stored,
		fields=FIELDS,
		run_at=RUN_AT,
		window_start=WINDOW_START,
		window_end=RUN_AT,
	)
	assert (metrics.ground_truth_keys, metrics.matched_keys, metrics.missing_keys, metrics.extra_keys) == (3, 2, 1, 1)
	assert (metrics.duplicate_ground_truth_keys, metrics.duplicate_stored_keys) == (1, 1)
	assert metrics.completeness == 2 / 3
	assert metrics.field_accuracy == {"name": 0.5}
	assert metrics.freshness.records == 4
	assert metrics.freshness.within_run_window == 2
	assert metrics.freshness.under_one_hour == 1
	assert metrics.freshness.under_one_day == 0
	assert metrics.freshness.older == 1
	assert metrics.freshness.within_run_window_share == 0.5


def test_empty_ground_truth_reports_n_a_without_dividing_by_zero() -> None:
	metrics = compute_metrics(
		source="ema",
		ground_truth=[],
		stored=[StoredRow("ema:EMEA/H/C/000001", {"name": "A"}, RUN_AT)],
		fields=FIELDS,
		run_at=RUN_AT,
		window_start=WINDOW_START,
		window_end=RUN_AT,
	)
	assert metrics.completeness is None
	assert metrics.field_accuracy == {"name": None}
	assert metrics.extra_keys == 1


def test_ground_truth_without_stored_state_has_no_field_accuracy() -> None:
	metrics = compute_metrics(
		source="nrpzs",
		ground_truth=[("nrpzs:A:A1", {"name": "A"})],
		stored=[],
		fields=FIELDS,
		run_at=RUN_AT,
		window_start=WINDOW_START,
		window_end=RUN_AT,
	)
	assert metrics.completeness == 0.0
	assert metrics.field_accuracy == {"name": None}
	assert metrics.freshness.within_run_window_share is None


def test_absent_field_on_one_side_disagrees_and_both_absent_agrees() -> None:
	metrics = compute_metrics(
		source="nrpzs",
		ground_truth=[("nrpzs:A:A1", {"name": "A"}), ("nrpzs:B:B1", {})],
		stored=[
			StoredRow("nrpzs:A:A1", {}, RUN_AT),
			StoredRow("nrpzs:B:B1", {}, RUN_AT),
		],
		fields=FIELDS,
		run_at=RUN_AT,
		window_start=WINDOW_START,
		window_end=RUN_AT,
	)
	assert metrics.field_accuracy == {"name": 0.5}


def test_freshness_buckets_are_disjoint_at_the_boundaries() -> None:
	stored = [
		StoredRow(f"nrpzs:k:{index}", {}, at)
		for index, at in enumerate(
			[
				WINDOW_START,
				RUN_AT,
				WINDOW_START - timedelta(seconds=1),
				RUN_AT - timedelta(hours=1, seconds=1),
				RUN_AT - timedelta(days=1),
			]
		)
	]
	metrics = compute_metrics(
		source="nrpzs",
		ground_truth=[],
		stored=stored,
		fields=FIELDS,
		run_at=RUN_AT,
		window_start=WINDOW_START,
		window_end=RUN_AT,
	)
	freshness = metrics.freshness
	assert (freshness.records, freshness.within_run_window, freshness.under_one_hour) == (5, 2, 1)
	assert (freshness.under_one_day, freshness.older) == (1, 1)
	assert freshness.within_run_window_share == 2 / 5


def test_future_crawl_time_is_clamped_to_zero_age() -> None:
	assert clamped_age(RUN_AT, RUN_AT + timedelta(hours=2)) == timedelta(0)
	stored = [StoredRow("nrpzs:clock:skew", {}, RUN_AT + timedelta(hours=2))]
	metrics = compute_metrics(
		source="nrpzs",
		ground_truth=[],
		stored=stored,
		fields=FIELDS,
		run_at=RUN_AT,
		window_start=WINDOW_START,
		window_end=RUN_AT,
	)
	freshness = metrics.freshness
	assert (freshness.records, freshness.within_run_window, freshness.under_one_hour) == (1, 0, 1)
	assert (freshness.under_one_day, freshness.older) == (0, 0)


def test_large_inputs_keep_only_normalized_truth_fields() -> None:
	"""A raw-dict/list implementation peaks well above 40 MiB for this input (ADR 0007 measurement)."""

	def truth() -> Iterator[tuple[str, dict[str, Any]]]:
		for index in range(50_000):
			yield (f"nrpzs:{index}:{index}", {"name": f"Nemocnice {index}", "unused": "x" * 80})

	def stored() -> Iterator[StoredRow]:
		for index in range(50_000):
			yield StoredRow(f"nrpzs:{index}:{index}", {"name": f"nemocnice {index}"}, RUN_AT)

	tracemalloc.start()
	try:
		metrics = compute_metrics(
			source="nrpzs",
			ground_truth=truth(),
			stored=stored(),
			fields=FIELDS,
			run_at=RUN_AT,
			window_start=WINDOW_START,
			window_end=RUN_AT,
		)
		_peak = tracemalloc.get_traced_memory()[1]
	finally:
		tracemalloc.stop()
	assert metrics.matched_keys == 50_000
	assert _peak < 40 * 1024 * 1024, f"peak {_peak} bytes: metrics materialized the inputs"


def test_duplicate_counters_count_every_extra_occurrence() -> None:
	truth = [("nrpzs:A:A1", {"name": "A"})] * 3
	stored = [StoredRow("nrpzs:A:A1", {"name": "A"}, RUN_AT)] * 3
	metrics = compute_metrics(
		source="nrpzs",
		ground_truth=truth,
		stored=stored,
		fields=FIELDS,
		run_at=RUN_AT,
		window_start=WINDOW_START,
		window_end=RUN_AT,
	)
	assert metrics.ground_truth_keys == 1
	assert (metrics.duplicate_ground_truth_keys, metrics.duplicate_stored_keys) == (2, 2)
	assert metrics.freshness.records == 3
	assert metrics.field_accuracy == {"name": 1.0}
