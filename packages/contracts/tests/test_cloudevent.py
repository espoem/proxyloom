from datetime import UTC, datetime

import pytest
from pydantic import ValidationError

from proxyloom_contracts import CloudEvent

SCHEMA = "https://github.com/espoem/proxyloom/schemas/provider.upserted.v1.json"


def event(**overrides: object) -> dict[str, object]:
	return {
		"id": "e-1",
		"source": "urn:proxyloom:normalizer",
		"type": "cz.espoem.proxyloom.provider.upserted.v1",
		"time": datetime(2026, 11, 28, tzinfo=UTC),
		"dataschema": SCHEMA,
		"data": {"ico": "12345678"},
	} | overrides


def test_accepts_a_versioned_event_type() -> None:
	parsed = CloudEvent[dict[str, str]].model_validate(event())
	assert parsed.specversion == "1.0"
	assert parsed.data == {"ico": "12345678"}


@pytest.mark.parametrize("bad_type", ["cz.espoem.proxyloom.provider.upserted", "Provider.Upserted.v1"])
def test_rejects_an_event_type_without_a_major_version(bad_type: str) -> None:
	with pytest.raises(ValidationError):
		CloudEvent[dict[str, str]].model_validate(event(type=bad_type))


def test_rejects_unknown_attributes() -> None:
	with pytest.raises(ValidationError):
		CloudEvent[dict[str, str]].model_validate(event(unexpected="x"))


def test_rejects_a_time_without_a_timezone() -> None:
	with pytest.raises(ValidationError):
		CloudEvent[dict[str, str]].model_validate(event(time=datetime(2026, 11, 28)))
