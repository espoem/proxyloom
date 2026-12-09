"""The committed evidence is a valid, unedited `accuracy.evaluated.v1` event (ADR 0011).

`scripts/evidence.spec.ts` checks that the README shows what the raw file says. This test checks the raw file itself
with the contract it was emitted under, through Pydantic and the published JSON Schema, so a hand-edited number that
breaks an invariant (matched plus missing keys, a ratio outside [0, 1], an unknown field) fails here.
"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import pytest
from jsonschema import Draft202012Validator, FormatChecker

from proxyloom_contracts.accuracy import AccuracyEvaluatedEvent

ROOT = Path(__file__).parents[3]
EVENT = ROOT / "docs" / "evidence" / "accuracy-raw.json"
SCHEMA = ROOT / "packages" / "contracts" / "schema" / "accuracy.evaluated.v1.json"
MEASUREMENTS = ROOT / "docs" / "evidence" / "measurements.json"


def _load() -> dict[str, Any]:
	loaded: dict[str, Any] = json.loads(EVENT.read_text(encoding="utf-8"))
	return loaded


def test_the_raw_event_is_a_valid_contract_event() -> None:
	event = AccuracyEvaluatedEvent.model_validate(_load())
	assert event.type == "cz.espoem.proxyloom.accuracy.evaluated.v1"


def test_the_raw_event_matches_the_published_schema() -> None:
	schema = json.loads(SCHEMA.read_text(encoding="utf-8"))
	Draft202012Validator(schema, format_checker=FormatChecker()).validate(_load())


def test_the_raw_event_is_from_the_day_the_data_names() -> None:
	measurements = json.loads(MEASUREMENTS.read_text(encoding="utf-8"))
	assert _load()["data"]["run_date"] == measurements["accuracy"]["measuredOn"]


def test_a_hand_edited_number_breaks_an_invariant() -> None:
	edited = _load()
	edited["data"]["sources"]["nrpzs"]["matched_keys"] += 1
	with pytest.raises(ValueError, match="matched_keys"):
		AccuracyEvaluatedEvent.model_validate(edited)
