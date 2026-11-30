"""Run the shared hostile-input table against the Pydantic MedicineRecord (the Actor runs it against Ajv)."""

import copy
import json
from pathlib import Path
from typing import Any

import pytest
from pydantic import ValidationError

from proxyloom_contracts import MedicineRecord
from scripts.validate_examples import load_validator

SCHEMA_PATH = Path(__file__).parent.parent / "schema" / "medicine.record.v1.json"
JSON_SCHEMA = load_validator(SCHEMA_PATH)

TABLE: dict[str, Any] = json.loads((Path(__file__).parent / "hostile_medicine_cases.json").read_text(encoding="utf-8"))


def _walk(root: dict[str, Any], dotted: str) -> tuple[dict[str, Any], str]:
	*parents, leaf = dotted.split(".")
	node: Any = root
	for key in parents:
		node = node[key]
	return node, leaf


def build_record(case: dict[str, Any]) -> dict[str, Any]:
	record: dict[str, Any] = copy.deepcopy(TABLE["base"])
	for dotted, value in case["set"].items():
		node, leaf = _walk(record, dotted)
		node[leaf] = value
	for dotted in case.get("unset", []):
		node, leaf = _walk(record, dotted)
		del node[leaf]
	return record


@pytest.mark.parametrize("case", TABLE["cases"], ids=[case["name"] for case in TABLE["cases"]])
def test_pydantic_agrees_with_the_table(case: dict[str, Any]) -> None:
	record = build_record(case)
	if not case["valid"]:
		with pytest.raises(ValidationError):
			MedicineRecord.model_validate(record)
		return
	stored = json.loads(MedicineRecord.model_validate(record).model_dump_json())
	# What Pydantic stores is what the producer sent: no stripping and no URL normalization.
	for dotted, value in case["set"].items():
		node, leaf = _walk(stored, dotted)
		assert node[leaf] == value


@pytest.mark.parametrize("case", TABLE["cases"], ids=[case["name"] for case in TABLE["cases"]])
def test_python_jsonschema_agrees_with_the_table(case: dict[str, Any]) -> None:
	"""The published schema, read by python-jsonschema (Draft 2020-12, format checking on), gives the same verdict."""
	record = build_record(case)
	errors = list(JSON_SCHEMA.iter_errors(record))
	assert (not errors) is case["valid"], [error.message for error in errors]
