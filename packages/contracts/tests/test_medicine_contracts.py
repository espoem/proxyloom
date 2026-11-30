"""medicine.record.v1 and medicine.upserted.v1: the EMA contracts, additive to the NRPZS ones (ADR 0002 and 0006)."""

import json
from pathlib import Path
from typing import Any

import pytest
from pydantic import ValidationError

from proxyloom_contracts import (
	EMA_ACKNOWLEDGEMENT,
	NRPZS_ACKNOWLEDGEMENT,
	EmaAcknowledgement,
	MedicineRecord,
	MedicineUpsertedEvent,
	ProviderUpsertedEvent,
	make_medicine_natural_key,
	medicine_upserted_dataschema,
)
from scripts.validate_examples import load_validator, validate_example

CONTRACTS_ROOT = Path(__file__).resolve().parent.parent
SCHEMA_PATH = CONTRACTS_ROOT / "schema" / "medicine.upserted.v1.json"
VALID_DIR = CONTRACTS_ROOT / "examples" / "medicine.upserted.v1" / "valid"
INVALID_DIR = CONTRACTS_ROOT / "examples" / "medicine.upserted.v1" / "invalid"
NRPZS_VALID_DIR = CONTRACTS_ROOT / "examples" / "provider.upserted.v1" / "valid"


def _example(name: str) -> dict[str, Any]:
	return json.loads((VALID_DIR / name).read_text(encoding="utf-8"))  # type: ignore[no-any-return]


@pytest.mark.parametrize("example_path", sorted(VALID_DIR.glob("*.json")), ids=lambda p: p.name)
def test_valid_examples_pass_schema_and_model(example_path: Path) -> None:
	assert validate_example(load_validator(SCHEMA_PATH), example_path) == []
	event = MedicineUpsertedEvent.model_validate(json.loads(example_path.read_text(encoding="utf-8")))
	assert event.type == "cz.espoem.proxyloom.medicine.upserted.v1"
	assert event.data.natural_key == make_medicine_natural_key(event.data.medicine.product_number)


@pytest.mark.parametrize("example_path", sorted(INVALID_DIR.glob("*.json")), ids=lambda p: p.name)
def test_invalid_examples_fail_schema_and_model(example_path: Path) -> None:
	assert validate_example(load_validator(SCHEMA_PATH), example_path)
	with pytest.raises(ValidationError):
		MedicineUpsertedEvent.model_validate(json.loads(example_path.read_text(encoding="utf-8")))


def test_natural_key_must_match_the_product_number() -> None:
	payload = _example("ozempic.json")
	payload["data"]["natural_key"] = "ema:EMEA/H/C/000001"
	with pytest.raises(ValidationError, match="does not match"):
		MedicineUpsertedEvent.model_validate(payload)


@pytest.mark.parametrize("key", ["ema:EMEA/H/C/004174\n", "ema:EMEA/H/C/000000", "nrpzs:00064165:1", "EMEA/H/C/004174"])
def test_natural_key_rejects_hostile_values(key: str) -> None:
	payload = _example("ozempic.json")
	payload["data"]["natural_key"] = key
	with pytest.raises(ValidationError):
		MedicineUpsertedEvent.model_validate(payload)
	assert [e for e in load_validator(SCHEMA_PATH).iter_errors(payload) if "natural_key" in str(list(e.absolute_path))]


@pytest.mark.parametrize("bad_version", ["01.2.3", "1.02.3", "v1.2.3", "latest"])
def test_dataschema_helper_rejects_bad_versions(bad_version: str) -> None:
	with pytest.raises(ValueError, match=r"MAJOR\.MINOR\.PATCH"):
		medicine_upserted_dataschema(bad_version)


def test_dataschema_names_the_medicine_schema_and_rejects_the_provider_one() -> None:
	payload = _example("ozempic.json")
	assert payload["dataschema"] == medicine_upserted_dataschema("0.2.0")
	payload["dataschema"] = payload["dataschema"].replace("medicine.upserted", "provider.upserted")
	with pytest.raises(ValidationError):
		MedicineUpsertedEvent.model_validate(payload)
	assert not load_validator(SCHEMA_PATH).is_valid(payload)


def test_a_provider_event_does_not_validate_as_a_medicine_event_and_back() -> None:
	provider = json.loads(sorted(NRPZS_VALID_DIR.glob("*.json"))[0].read_text(encoding="utf-8"))
	with pytest.raises(ValidationError):
		MedicineUpsertedEvent.model_validate(provider)
	with pytest.raises(ValidationError):
		ProviderUpsertedEvent.model_validate(_example("ozempic.json"))


def test_the_acknowledgement_is_required_and_fixed_per_source() -> None:
	ema = EMA_ACKNOWLEDGEMENT
	assert (ema.source, ema.licence, ema.credited_to) == ("ema", "EMA legal notice", "European Medicines Agency")
	nrpzs = NRPZS_ACKNOWLEDGEMENT
	assert (nrpzs.source, nrpzs.licence, nrpzs.credited_to) == ("nrpzs", "CC BY 4.0", "ÚZIS ČR")
	with pytest.raises(ValidationError):
		EmaAcknowledgement.model_validate({**ema.model_dump(), "licence": "CC BY 4.0"})
	with pytest.raises(ValidationError):
		MedicineRecord.model_validate({**_example("ozempic.json")["data"]["medicine"], "acknowledgement": None})


def test_the_nrpzs_acknowledgement_is_optional_on_provider_events() -> None:
	"""Added in contracts 0.2.0 as an optional field, so a 0.1.0 event still validates (ADR 0002 tolerant reader)."""
	payload = json.loads(sorted(NRPZS_VALID_DIR.glob("*.json"))[0].read_text(encoding="utf-8"))
	assert "acknowledgement" not in payload["data"]
	assert ProviderUpsertedEvent.model_validate(payload).data.acknowledgement is None
	payload["data"]["acknowledgement"] = NRPZS_ACKNOWLEDGEMENT.model_dump()
	assert ProviderUpsertedEvent.model_validate(payload).data.acknowledgement == NRPZS_ACKNOWLEDGEMENT
	payload["data"]["acknowledgement"] = EMA_ACKNOWLEDGEMENT.model_dump()
	with pytest.raises(ValidationError):
		ProviderUpsertedEvent.model_validate(payload)


def test_the_record_is_frozen_and_detached_from_the_input() -> None:
	data = _example("ozempic.json")["data"]["medicine"]
	record = MedicineRecord.model_validate(data)
	before = record.model_dump_json()
	data["therapeutic_areas"].append("Obesity")
	data["acknowledgement"]["credited_to"] = "Someone Else"
	assert record.model_dump_json() == before
	assert isinstance(record.therapeutic_areas, tuple)
	with pytest.raises(ValidationError):
		record.name = "x"  # type: ignore[misc]
