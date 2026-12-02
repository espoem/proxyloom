"""Run the shared hostile table for the upserted event envelopes against Pydantic and python-jsonschema."""

import copy
import json
from pathlib import Path
from typing import Any

import pytest
from pydantic import ValidationError

import proxyloom_contracts
from scripts.validate_examples import load_validator

ROOT = Path(__file__).parent.parent
TABLE: dict[str, Any] = json.loads((Path(__file__).parent / "hostile_event_cases.json").read_text(encoding="utf-8"))
KINDS: dict[str, dict[str, str]] = TABLE["kinds"]
PARAMS = [(kind, case) for kind in KINDS for case in TABLE["cases"]]
IDS = [f"{kind}: {case['name']}" for kind, case in PARAMS]


def _dataschema(kind: str) -> str:
	example = json.loads((ROOT / KINDS[kind]["example"]).read_text(encoding="utf-8"))
	return str(example["dataschema"])


def build_event(kind: str, case: dict[str, Any]) -> dict[str, Any]:
	event: dict[str, Any] = json.loads((ROOT / KINDS[kind]["example"]).read_text(encoding="utf-8"))
	other = next(name for name in KINDS if name != kind)
	own = _dataschema(kind)
	fill = {"{dataschema}": own, "{other_dataschema}": _dataschema(other)}
	for dotted, value in case["set"].items():
		if isinstance(value, str):
			for placeholder, replacement in fill.items():
				value = value.replace(placeholder, replacement)
		event[dotted] = value
	for dotted in case.get("unset", []):
		del event[dotted]
	return event


@pytest.mark.parametrize(("kind", "case"), PARAMS, ids=IDS)
def test_pydantic_agrees_with_the_table(kind: str, case: dict[str, Any]) -> None:
	model = getattr(proxyloom_contracts, KINDS[kind]["model"])
	event = build_event(kind, copy.deepcopy(case))
	if not case["valid"]:
		with pytest.raises(ValidationError):
			model.model_validate(event)
		return
	model.model_validate(event)


@pytest.mark.parametrize(("kind", "case"), PARAMS, ids=IDS)
def test_python_jsonschema_agrees_with_the_table(kind: str, case: dict[str, Any]) -> None:
	validator = load_validator(ROOT / KINDS[kind]["schema"])
	errors = list(validator.iter_errors(build_event(kind, copy.deepcopy(case))))
	assert (not errors) is case["valid"], [error.message for error in errors]
