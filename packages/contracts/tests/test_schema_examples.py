import json
from pathlib import Path

import pytest
from jsonschema import Draft202012Validator
from pydantic import ValidationError

from proxyloom_contracts import ProviderUpsertedEvent
from scripts.validate_examples import build_format_checker, load_validator, validate_example

CONTRACTS_ROOT = Path(__file__).resolve().parent.parent
SCHEMA_PATH = CONTRACTS_ROOT / "schema" / "provider.upserted.v1.json"
TS_SCHEMA_DIR = CONTRACTS_ROOT / "ts" / "schema"
VALID_DIR = CONTRACTS_ROOT / "examples" / "provider.upserted.v1" / "valid"
INVALID_DIR = CONTRACTS_ROOT / "examples" / "provider.upserted.v1" / "invalid"


def test_generated_schemas_are_valid_draft_2020_12_and_synced_with_ts_package() -> None:
	schema_files = sorted((CONTRACTS_ROOT / "schema").glob("*.json"))
	assert len(schema_files) == 10
	for schema_file in schema_files:
		parsed = json.loads(schema_file.read_text(encoding="utf-8"))
		assert parsed["$schema"] == "https://json-schema.org/draft/2020-12/schema"
		Draft202012Validator.check_schema(parsed)
		ts_copy = TS_SCHEMA_DIR / schema_file.name
		if ts_copy.exists():
			assert ts_copy.read_text(encoding="utf-8") == schema_file.read_text(encoding="utf-8")


@pytest.mark.parametrize("example_path", sorted(VALID_DIR.glob("*.json")), ids=lambda p: p.name)
def test_valid_committed_examples_pass_schema_and_model(example_path: Path) -> None:
	validator = load_validator(SCHEMA_PATH)
	errors = validate_example(validator, example_path)
	assert errors == [], f"Schema rejected valid example {example_path.name}: {errors}"
	payload = json.loads(example_path.read_text(encoding="utf-8"))
	parsed = ProviderUpsertedEvent.model_validate(payload)
	assert parsed.type == "cz.espoem.proxyloom.provider.upserted.v1"


@pytest.mark.parametrize("example_path", sorted(INVALID_DIR.glob("*.json")), ids=lambda p: p.name)
def test_invalid_committed_examples_fail_schema_and_model(example_path: Path) -> None:
	validator = load_validator(SCHEMA_PATH)
	errors = validate_example(validator, example_path)
	assert errors, f"Schema unexpectedly accepted invalid example {example_path.name}"
	payload = json.loads(example_path.read_text(encoding="utf-8"))
	with pytest.raises(ValidationError):
		ProviderUpsertedEvent.model_validate(payload)


def test_schema_tolerates_fields_added_by_a_newer_minor_release_while_the_model_forbids_them() -> None:
	payload = json.loads(sorted(VALID_DIR.glob("*.json"))[0].read_text(encoding="utf-8"))
	payload["newextension"] = "x"
	payload["data"]["provider"]["added_in_a_minor"] = "x"
	validator = load_validator(SCHEMA_PATH)
	assert list(validator.iter_errors(payload)) == []
	with pytest.raises(ValidationError):
		ProviderUpsertedEvent.model_validate(payload)


@pytest.mark.parametrize(
	("value", "ok"),
	[
		("2026-11-28T10:00:00Z", True),
		("2026-11-28t10:00:00.123+01:00", True),
		("2026-11-28 10:00:00Z", False),
		("20261128T100000Z", False),
		("2026-11-28T10:00:00", False),
		("2026-13-28T10:00:00Z", False),
	],
)
def test_date_time_format_is_rfc_3339(value: str, ok: bool) -> None:
	validator = load_validator(SCHEMA_PATH)
	assert validator.format_checker is not None
	assert validator.format_checker.conforms(value, "date-time") is ok


def test_python_and_npm_contract_versions_move_together() -> None:
	import tomllib

	pyproject = tomllib.loads((CONTRACTS_ROOT / "pyproject.toml").read_text(encoding="utf-8"))
	npm = json.loads((CONTRACTS_ROOT / "ts" / "package.json").read_text(encoding="utf-8"))
	assert pyproject["project"]["version"] == npm["version"]


def test_check_uri_rejects_whitespace_and_control_characters() -> None:
	checker = build_format_checker()
	assert not checker.conforms("http://a b", "uri")
	assert not checker.conforms("http://a\tb", "uri")
	assert not checker.conforms("http://a\x01b", "uri")
	assert checker.conforms("http://example.com", "uri")


def test_non_empty_str_schema_rejects_whitespace_only() -> None:
	schema = json.loads((CONTRACTS_ROOT / "schema" / "provider.record.v1.json").read_text(encoding="utf-8"))
	name_schema = schema["properties"]["name"]
	validator = Draft202012Validator(name_schema)
	assert not validator.is_valid("   ")
	assert validator.is_valid("a")


def test_source_schema_rejects_whitespace_and_empty_and_accepts_valid() -> None:
	schema = json.loads((CONTRACTS_ROOT / "schema" / "provider.upserted.v1.json").read_text(encoding="utf-8"))
	source_schema = schema["properties"]["source"]
	validator = Draft202012Validator(source_schema)
	assert not validator.is_valid("a b")
	assert not validator.is_valid("")
	assert validator.is_valid("nrpzs")
	assert validator.is_valid("/proxyloom/normalizer")


def test_dataschema_schema_rejects_leading_zero_version() -> None:
	schema = json.loads((CONTRACTS_ROOT / "schema" / "provider.upserted.v1.json").read_text(encoding="utf-8"))
	dataschema_schema = schema["properties"]["dataschema"]
	validator = Draft202012Validator(dataschema_schema)
	bad_url = (
		"https://raw.githubusercontent.com/espoem/proxyloom/contracts-v01.2.3/"
		"packages/contracts/schema/provider.upserted.v1.json"
	)
	assert not validator.is_valid(bad_url)


def _schema_errors_for(**envelope: object) -> list[str]:
	payload = json.loads(sorted(VALID_DIR.glob("*.json"))[0].read_text(encoding="utf-8"))
	payload.update(envelope)
	return [e.message for e in load_validator(SCHEMA_PATH).iter_errors(payload)]


@pytest.mark.parametrize(
	"traceparent",
	[
		"ff-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01",
		"00-00000000000000000000000000000000-b7ad6b7169203331-01",
		"00-0af7651916cd43dd8448eb211c80319c-0000000000000000-01",
		"00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01\n",
	],
)
def test_schema_rejects_reserved_traceparent_like_the_model(traceparent: str) -> None:
	assert _schema_errors_for(traceparent=traceparent)
	assert not _schema_errors_for(traceparent="00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01")


@pytest.mark.parametrize("source", ["/proxyloom/normalizer\n", "a\x01b", "a\x85b", "a\x7fb"])
def test_source_rejects_control_characters_in_model_and_schema(source: str) -> None:
	assert _schema_errors_for(source=source)
	payload = json.loads(sorted(VALID_DIR.glob("*.json"))[0].read_text(encoding="utf-8")) | {"source": source}
	with pytest.raises(ValidationError):
		ProviderUpsertedEvent.model_validate(payload)


def test_check_uri_rejects_c1_controls() -> None:
	checker = load_validator(SCHEMA_PATH).format_checker
	assert checker is not None
	assert not checker.conforms("https://example.org/a\u0085b", "uri")
	assert checker.conforms("https://example.org/ab", "uri")
