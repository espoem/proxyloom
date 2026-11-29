from datetime import UTC, datetime
from typing import Any

import pytest
from pydantic import ValidationError

from proxyloom_contracts import (
	PROVIDER_UPSERTED_V1_TYPE,
	GeoPoint,
	ProviderAddress,
	ProviderContacts,
	ProviderRecord,
	ProviderUpsertedData,
	ProviderUpsertedEvent,
	SourceAttribution,
	make_provider_natural_key,
	provider_upserted_dataschema,
)

VALID_HASH = "sha256:" + "a" * 64


def realistic_provider(**overrides: Any) -> dict[str, Any]:
	record: dict[str, Any] = {
		"ico": "00064165",
		"place_of_care_id": "1000012345",
		"name": "Všeobecná fakultní nemocnice v Praze",
		"legal_name": "Všeobecná fakultní nemocnice v Praze",
		"provider_type": "Fakultní nemocnice",
		"specialties": ["vnitřní lékařství", "kardiologie"],
		"care_forms": ["ambulantní péče", "lůžková péče"],
		"address": {
			"region": "Hlavní město Praha",
			"district": "Hlavní město Praha",
			"municipality": "Praha",
			"postal_code": "12808",
			"street": "U Nemocnice",
			"house_number": "499/2",
			"country_code": "CZ",
		},
		"geo": {"latitude": 50.073658, "longitude": 14.42076},
		"contacts": {
			"phone": "+420 224 961 111",
			"email": "podatelna@vfn.cz",
			"website": "https://www.vfn.cz",
		},
	}
	return record | overrides


def realistic_event(**overrides: Any) -> dict[str, Any]:
	provider = realistic_provider()
	payload: dict[str, Any] = {
		"specversion": "1.0",
		"id": "evt-nrpzs-00064165-1000012345-v1",
		"source": "urn:proxyloom:normalizer",
		"type": PROVIDER_UPSERTED_V1_TYPE,
		"time": datetime(2026, 11, 28, 12, 0, tzinfo=UTC),
		"datacontenttype": "application/json",
		"dataschema": provider_upserted_dataschema("0.1.0"),
		"data": {
			"natural_key": make_provider_natural_key("00064165", "1000012345"),
			"version": 1,
			"content_hash": VALID_HASH,
			"provider": provider,
			"attribution": {
				"source_name": "NRPZS (ÚZIS ČR)",
				"source_url": "https://nrpzs.uzis.cz/",
				"licence": "CC BY 4.0",
				"retrieved_at": datetime(2026, 11, 28, 11, 55, tzinfo=UTC),
			},
		},
	}
	return payload | overrides


@pytest.mark.parametrize("valid_ico", ["00024341", "00064165", "00064203", "00023001", "00023060"])
def test_provider_record_accepts_valid_czech_icos(valid_ico: str) -> None:
	record = ProviderRecord.model_validate(realistic_provider(ico=valid_ico))
	assert record.ico == valid_ico
	assert isinstance(record.address, ProviderAddress)
	assert isinstance(record.geo, GeoPoint)
	assert isinstance(record.contacts, ProviderContacts)


@pytest.mark.parametrize(
	"bad_ico",
	[
		"00064166",  # wrong checksum digit
		"12345678",  # wrong checksum digit (valid would end in 9)
		"0006416",  # too short (7 digits)
		"000641650",  # too long (9 digits)
		"0006416A",  # non-digit
		"",  # empty
	],
)
def test_provider_record_rejects_malformed_or_bad_checksum_ico(bad_ico: str) -> None:
	with pytest.raises(ValidationError):
		ProviderRecord.model_validate(realistic_provider(ico=bad_ico))


@pytest.mark.parametrize("bad_place_id", ["", "   ", None])
def test_provider_record_rejects_missing_or_blank_place_of_care_id(bad_place_id: object) -> None:
	data = realistic_provider()
	if bad_place_id is None:
		del data["place_of_care_id"]
	else:
		data["place_of_care_id"] = bad_place_id
	with pytest.raises(ValidationError):
		ProviderRecord.model_validate(data)


def test_provider_record_allows_optional_geo_and_contacts() -> None:
	minimal = realistic_provider(geo=None, contacts={}, legal_name=None, care_forms=[])
	record = ProviderRecord.model_validate(minimal)
	assert record.geo is None
	assert record.contacts.phone is None


def test_provider_upserted_event_accepts_realistic_nrpzs_event() -> None:
	event = ProviderUpsertedEvent.model_validate(realistic_event())
	assert event.type == "cz.espoem.proxyloom.provider.upserted.v1"
	assert str(event.dataschema) == (
		"https://raw.githubusercontent.com/espoem/proxyloom/contracts-v0.1.0/"
		"packages/contracts/schema/provider.upserted.v1.json"
	)
	assert isinstance(event.data, ProviderUpsertedData)
	assert isinstance(event.data.attribution, SourceAttribution)
	assert event.data.attribution.licence == "CC BY 4.0"


def test_provider_upserted_rejects_mismatched_natural_key() -> None:
	event = realistic_event()
	event["data"]["natural_key"] = "nrpzs:00024341:1000012345"
	with pytest.raises(ValidationError):
		ProviderUpsertedEvent.model_validate(event)


@pytest.mark.parametrize(
	"bad_dataschema",
	[
		"https://raw.githubusercontent.com/espoem/proxyloom/main/packages/contracts/schema/provider.upserted.v1.json",
		"https://raw.githubusercontent.com/espoem/proxyloom/contracts-v0.1.0/packages/contracts/schema/provider.upserted.v2.json",
		"https://example.com/provider.upserted.v1.json",
	],
)
def test_provider_upserted_rejects_non_versioned_dataschema(bad_dataschema: str) -> None:
	with pytest.raises(ValidationError):
		ProviderUpsertedEvent.model_validate(realistic_event(dataschema=bad_dataschema))


def test_provider_upserted_rejects_wrong_event_type_or_licence() -> None:
	with pytest.raises(ValidationError):
		ProviderUpsertedEvent.model_validate(realistic_event(type="cz.espoem.proxyloom.provider.upserted.v2"))

	bad_licence = realistic_event()
	bad_licence["data"]["attribution"]["licence"] = "MIT"
	with pytest.raises(ValidationError):
		ProviderUpsertedEvent.model_validate(bad_licence)


def test_non_empty_str_keeps_surrounding_whitespace_in_model() -> None:
	record = ProviderRecord.model_validate(realistic_provider(name=" a "))
	assert record.name == " a "


def test_non_empty_str_rejects_whitespace_only_in_model() -> None:
	with pytest.raises(ValidationError):
		ProviderRecord.model_validate(realistic_provider(name="   "))


@pytest.mark.parametrize("bad_version", ["01.2.3", "1.02.3", "v1.2.3"])
def test_provider_upserted_dataschema_rejects_bad_versions(bad_version: str) -> None:
	with pytest.raises(ValueError):
		provider_upserted_dataschema(bad_version)


@pytest.mark.parametrize("good_version", ["0.1.0", "10.0.0"])
def test_provider_upserted_dataschema_accepts_good_versions(good_version: str) -> None:
	expected = (
		"https://raw.githubusercontent.com/espoem/proxyloom/"
		f"contracts-v{good_version}/packages/contracts/schema/provider.upserted.v1.json"
	)
	assert provider_upserted_dataschema(good_version) == expected


def _record_input() -> dict[str, Any]:
	return {
		"ico": "27082512",
		"place_of_care_id": "P1",
		"name": "Nemocnice",
		"provider_type": "nemocnice",
		"specialties": ["interní"],
		"care_forms": ["ambulantní péče"],
		"address": {"region": "r", "district": "d", "municipality": "m", "postal_code": "15000"},
	}


def test_nested_collections_are_immutable_and_detached_from_the_input() -> None:
	data = _record_input()
	record = ProviderRecord.model_validate(data)
	before = record.model_dump_json()
	# The caller mutating its own input afterwards must not change the record.
	data["specialties"].append("chirurgie")
	data["care_forms"].clear()
	assert record.model_dump_json() == before
	# The record itself exposes no mutators.
	for field in ("specialties", "care_forms"):
		assert not hasattr(getattr(record, field), "append")
	with pytest.raises(ValidationError):
		record.name = "x"  # type: ignore[misc]
	assert isinstance(record.specialties, tuple)
