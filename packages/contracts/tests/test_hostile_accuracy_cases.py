"""Run the shared accuracy.evaluated.v1 hostile table against Pydantic and python-jsonschema."""

import copy
import json
from pathlib import Path
from typing import Any, cast

import pytest
from pydantic import ValidationError

import proxyloom_contracts
from scripts.validate_examples import load_validator

ROOT = Path(__file__).parent.parent
TABLE: dict[str, Any] = json.loads((Path(__file__).parent / "hostile_accuracy_cases.json").read_text(encoding="utf-8"))
CASES = TABLE["cases"]


def build_event(case: dict[str, Any]) -> dict[str, Any]:
	event = cast("dict[str, Any]", json.loads((ROOT / TABLE["example"]).read_text(encoding="utf-8")))
	for dotted, value in case["set"].items():
		node = event
		parts = dotted.split(".")
		for part in parts[:-1]:
			node = node[part]
		node[parts[-1]] = value
	return event


@pytest.mark.parametrize("case", CASES, ids=lambda case: case["name"])
def test_pydantic_agrees_with_the_table(case: dict[str, Any]) -> None:
	event = build_event(copy.deepcopy(case))
	if case["valid"]:
		proxyloom_contracts.AccuracyEvaluatedEvent.model_validate(event)
		return
	with pytest.raises(ValidationError):
		proxyloom_contracts.AccuracyEvaluatedEvent.model_validate(event)


@pytest.mark.parametrize("case", CASES, ids=lambda case: case["name"])
def test_python_jsonschema_agrees_with_the_table(case: dict[str, Any]) -> None:
	validator = load_validator(ROOT / TABLE["schema"])
	errors = list(validator.iter_errors(build_event(copy.deepcopy(case))))
	assert (not errors) is case["valid"], [error.message for error in errors]
