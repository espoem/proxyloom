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


VALID_TRACEPARENT = "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01"


def test_source_rejects_whitespace_and_empty_in_model() -> None:
	for bad in ("a b", ""):
		with pytest.raises(ValidationError):
			CloudEvent[dict[str, str]].model_validate(event(source=bad))


@pytest.mark.parametrize("source", ["nrpzs", "/proxyloom/normalizer"])
def test_source_accepts_uri_references_in_model(source: str) -> None:
	parsed = CloudEvent[dict[str, str]].model_validate(event(source=source))
	assert parsed.source == source


def test_traceparent_accepts_valid_w3c_value() -> None:
	parsed = CloudEvent[dict[str, str]].model_validate(event(traceparent=VALID_TRACEPARENT))
	assert parsed.traceparent == VALID_TRACEPARENT


@pytest.mark.parametrize(
	"bad_traceparent",
	[
		"ff-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01",  # version ff
		"00-" + "0" * 32 + "-b7ad6b7169203331-01",  # all-zero trace-id
		"00-0af7651916cd43dd8448eb211c80319c-" + "0" * 16 + "-01",  # all-zero parent-id
		"00-0AF7651916CD43DD8448EB211C80319C-b7ad6b7169203331-01",  # uppercase hex
		"0-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01",  # wrong length
	],
)
def test_traceparent_rejects_invalid_values(bad_traceparent: str) -> None:
	with pytest.raises(ValidationError):
		CloudEvent[dict[str, str]].model_validate(event(traceparent=bad_traceparent))
