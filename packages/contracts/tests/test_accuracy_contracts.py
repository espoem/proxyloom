"""Model-level invariants of accuracy.evaluated.v1 that JSON Schema cannot express."""

import copy
import json
from pathlib import Path
from typing import Any

import pytest
from pydantic import ValidationError

from proxyloom_contracts import (
	ACCURACY_EVALUATED_V1_TYPE,
	AccuracyEvaluatedEvent,
	accuracy_evaluated_dataschema,
)

EXAMPLE = json.loads(
	(Path(__file__).parent.parent / "examples/accuracy.evaluated.v1/valid/fixture-run.json").read_text(encoding="utf-8")
)


def event() -> dict[str, Any]:
	return copy.deepcopy(EXAMPLE)


def test_example_is_valid_and_names_the_versioned_type() -> None:
	parsed = AccuracyEvaluatedEvent.model_validate(event())
	assert parsed.type == ACCURACY_EVALUATED_V1_TYPE
	assert parsed.data.run_date == "2026-12-01"
	assert parsed.data.sources["nrpzs"].completeness == 0.5
	assert parsed.data.sources["ema"].field_accuracy["name"] == 0.0


@pytest.mark.parametrize("version", ["v0.3.0", "latest", "01.2.3", "0.3", "0.3.0.1"])
def test_dataschema_helper_rejects_non_release_versions(version: str) -> None:
	with pytest.raises(ValueError):
		accuracy_evaluated_dataschema(version)


def test_event_is_deeply_frozen_and_ignores_later_caller_mutation() -> None:
	payload = event()
	parsed = AccuracyEvaluatedEvent.model_validate(payload)
	payload["data"]["run_id"] = "mutated-after-validation"
	payload["data"]["sources"]["nrpzs"]["field_accuracy"]["name"] = 0.0
	payload["data"]["sources"]["nrpzs"]["completeness"] = 1.0
	assert parsed.data.run_id == "fixture-run"
	assert parsed.data.sources["nrpzs"].field_accuracy["name"] == 1.0
	assert parsed.data.sources["nrpzs"].completeness == 0.5
	with pytest.raises(ValidationError):
		parsed.data.run_id = "mutated-directly"  # type: ignore[misc]
	with pytest.raises(ValidationError):
		parsed.data.sources["nrpzs"].completeness = 1.0  # type: ignore[misc]
	with pytest.raises(TypeError):
		parsed.data.sources["nrpzs"].field_accuracy["name"] = 0.0
	with pytest.raises(AttributeError):
		parsed.data.sources.pop("ema")
	with pytest.raises(ValidationError):
		parsed.data.ground_truth["ema"].source = "nrpzs"  # type: ignore[misc]
	assert json.loads(parsed.model_dump_json())["data"]["sources"]["nrpzs"]["field_accuracy"] == {
		"name": 1.0,
		"address.postal_code": None,
	}


def test_n_a_keys_are_required_and_serialized_as_null() -> None:
	payload = event()
	del payload["data"]["sources"]["nrpzs"]["completeness"]
	del payload["data"]["sources"]["nrpzs"]["freshness"]["within_run_window_share"]
	with pytest.raises(ValidationError, match=r"completeness|within_run_window_share"):
		AccuracyEvaluatedEvent.model_validate(payload)
	parsed = AccuracyEvaluatedEvent.model_validate(event())
	detail = json.loads(parsed.model_dump_json())
	assert detail["data"]["sources"]["nrpzs"]["completeness"] == 0.5
	assert detail["data"]["sources"]["nrpzs"]["freshness"]["within_run_window_share"] == 1.0
	assert "traceparent" not in detail or detail["traceparent"] is None


def test_huge_integer_ratio_is_a_validation_error_not_an_overflow_error() -> None:
	payload = event()
	payload["data"]["sources"]["nrpzs"]["completeness"] = 10**401
	with pytest.raises(ValidationError, match="completeness"):
		AccuracyEvaluatedEvent.model_validate(payload)


def test_dataschema_helper_builds_a_tag_pinned_url() -> None:
	assert accuracy_evaluated_dataschema("0.3.0").endswith(
		"/contracts-v0.3.0/packages/contracts/schema/accuracy.evaluated.v1.json"
	)


def test_acknowledgement_must_belong_to_the_file_source() -> None:
	payload = event()
	payload["data"]["ground_truth"]["nrpzs"]["acknowledgement"] = payload["data"]["ground_truth"]["ema"][
		"acknowledgement"
	]
	with pytest.raises(ValidationError, match="acknowledgement must belong"):
		AccuracyEvaluatedEvent.model_validate(payload)


def test_file_format_must_belong_to_the_file_source() -> None:
	payload = event()
	payload["data"]["ground_truth"]["nrpzs"]["format"] = "ema-xlsx"
	with pytest.raises(ValidationError, match="format for nrpzs"):
		AccuracyEvaluatedEvent.model_validate(payload)


def test_freshness_buckets_must_be_disjoint_and_complete() -> None:
	payload = event()
	payload["data"]["sources"]["nrpzs"]["freshness"]["older"] = 1
	with pytest.raises(ValidationError, match="buckets must sum"):
		AccuracyEvaluatedEvent.model_validate(payload)


def test_empty_ground_truth_has_no_completeness_number() -> None:
	payload = event()
	payload["data"]["sources"]["ema"].update(ground_truth_keys=0, matched_keys=0, missing_keys=0, completeness=1.0)
	with pytest.raises(ValidationError, match="completeness must be null"):
		AccuracyEvaluatedEvent.model_validate(payload)


def test_empty_ground_truth_with_n_a_is_valid() -> None:
	payload = event()
	payload["data"]["sources"]["ema"].update(ground_truth_keys=0, matched_keys=0, missing_keys=0, completeness=None)
	parsed = AccuracyEvaluatedEvent.model_validate(payload)
	assert parsed.data.sources["ema"].completeness is None


def test_metrics_must_carry_the_source_of_their_key() -> None:
	payload = event()
	payload["data"]["sources"]["nrpzs"]["source"] = "ema"
	with pytest.raises(ValidationError, match="Source key must match"):
		AccuracyEvaluatedEvent.model_validate(payload)


def test_run_window_must_not_end_before_it_starts() -> None:
	payload = event()
	payload["data"]["run_window_end"] = "2026-12-01T08:00:00Z"
	with pytest.raises(ValidationError, match="run_window_end"):
		AccuracyEvaluatedEvent.model_validate(payload)


def test_sources_and_ground_truth_cover_both_sources() -> None:
	payload = event()
	del payload["data"]["sources"]["ema"]
	with pytest.raises(ValidationError):
		AccuracyEvaluatedEvent.model_validate(payload)
