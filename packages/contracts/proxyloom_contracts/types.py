"""Shared value types and attribution models for proxyloom contracts."""

import re
from typing import Annotated, Any, Literal

from pydantic import AfterValidator, AnyHttpUrl, AnyUrl, AwareDatetime, BaseModel, ConfigDict, Field, TypeAdapter


def validate_ico(value: str) -> str:
	"""Validate a Czech 8-digit IČO using the ČSÚ modulo-11 check digit algorithm."""
	if len(value) != 8 or not value.isascii() or not value.isdigit():
		raise ValueError("IČO must be exactly 8 ASCII digits.")
	weighted_sum = sum(int(value[index]) * (8 - index) for index in range(7))
	remainder = weighted_sum % 11
	if remainder == 0:
		expected_check = 1
	elif remainder == 1:
		expected_check = 0
	else:
		expected_check = 11 - remainder
	if int(value[7]) != expected_check:
		raise ValueError(f"Invalid IČO checksum for {value!r}.")
	return value


Ico = Annotated[
	str,
	Field(
		pattern=r"^[0-9]{8}$",
		description="Czech 8-digit business registration number (IČO) with a valid modulo-11 checksum.",
		# JSON Schema cannot express the checksum, so the schema names it and the validator implements it.
		json_schema_extra={"x-checksum": "ico-mod11"},
	),
	AfterValidator(validate_ico),
]

_PLACE_OF_CARE_ID_RE = re.compile(r"[A-Za-z0-9_-]+")


def validate_place_of_care_id(value: str) -> str:
	"""The one place-of-care rule, shared by the model and the ground-truth parser.

	Any non-empty ASCII alphanumeric, `_` or `-` string up to 64 characters is valid: the identifier is not
	necessarily numeric and an all-zero value is accepted.
	"""
	if not 1 <= len(value) <= 64 or _PLACE_OF_CARE_ID_RE.fullmatch(value) is None:
		raise ValueError("place of care ID must be 1-64 characters of A-Z, a-z, 0-9, '_' or '-'")
	return value


PlaceOfCareId = Annotated[
	str,
	Field(
		min_length=1,
		max_length=64,
		pattern=r"^[A-Za-z0-9_-]+$",
		description="NRPZS place-of-care identifier (MistoPoskytovaniId).",
	),
	AfterValidator(validate_place_of_care_id),
]

PostalCode = Annotated[
	str,
	Field(
		pattern=r"^[0-9]{5}$",
		description="Normalized 5-digit Czech postal code (PSČ).",
	),
]

# C0 controls, DEL and C1 controls. Written once so every pattern below rejects the same characters.
CONTROL_CHARACTERS = r"\x00-\x1f\x7f-\x9f"

# A non-empty string with at least one non-whitespace character and no control character. The value is stored
# exactly as given: nothing is stripped, so what a producer validates is what a consumer reads.
# Pydantic's Rust regex has no lookaheads and cannot backtrack, so the model uses the overlapping-class form.
# The JSON Schema uses lookaheads (ECMA-262 and Python `re` both have them) and avoids `$`, which Python's `re`
# lets match before a trailing newline.
NonEmptyStr = Annotated[
	str,
	Field(
		min_length=1,
		pattern=rf"^[^{CONTROL_CHARACTERS}]*[^\s{CONTROL_CHARACTERS}][^{CONTROL_CHARACTERS}]*$",
		json_schema_extra={"pattern": rf"^(?![\s\S]*[{CONTROL_CHARACTERS}])[\s\S]*\S"},
	),
]


def _validate_http_url(value: str) -> str:
	"""Check that ``value`` parses as an http(s) URL, and return it unchanged (no normalization)."""
	_HTTP_URL.validate_python(value)
	return value


_HTTP_URL: TypeAdapter[AnyHttpUrl] = TypeAdapter(AnyHttpUrl)

# The authority of an http(s) URL as the schema states it: optional userinfo, a required host and an optional port of
# at most 65535. The model uses the same pattern, and `AnyHttpUrl` still parses the result, so a URL the schema accepts
# is one the model accepts. No character class here admits whitespace or a control.
_URL_BLOCKED = rf"\s{CONTROL_CHARACTERS}"
# Any host the URL grammar allows (what `HttpUrlStr` accepts, including international names as given).
_URL_ANY_HOST = rf"[^/?#@:\[\]{_URL_BLOCKED}]+"
# A host name of letters, digits and hyphens in dot-separated labels (an IPv4 address is such a name). `%` and every
# other character is excluded, so the schema, the model and Ajv refuse the same hosts; write an international name
# in punycode (`xn--...`).
_URL_LDH_HOST = r"[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)*\.?"
_URL_PORT = r"(?::(?:[0-9]{1,4}|[1-5][0-9]{4}|6[0-4][0-9]{3}|65[0-4][0-9]{2}|655[0-2][0-9]|6553[0-5]))?"
_URL_REST = rf"(?:[/?#][^{_URL_BLOCKED}]*)?"


def _http_url_str(host: str) -> Any:
	r"""An http or https URL kept as the raw validated string, with the host grammar `host`.

	A bracketed IPv6 literal is always allowed.
	Pydantic's own URL types lowercase hosts, apply IDNA and percent-encode, so a producer and a consumer would hold
	different strings; schemes such as javascript:, data: and file: are refused. The model's pattern uses `$` (end of
	string in Pydantic's regex); the schema's uses `(?![\s\S])`.
	"""
	authority = rf"(?:[^/?#@{_URL_BLOCKED}]*@)?(?:\[[0-9A-Fa-f:.]+\]|{host}){_URL_PORT}"
	return Annotated[
		str,
		Field(
			max_length=2048,
			pattern=rf"^https?://{authority}{_URL_REST}$",
			json_schema_extra={"format": "uri", "pattern": rf"^https?://{authority}{_URL_REST}(?![\s\S])"},
		),
		AfterValidator(_validate_http_url),
	]


# A URL with any host `AnyHttpUrl` accepts (the provider website, as in contracts 0.1.0).
HttpUrlStr = _http_url_str(_URL_ANY_HOST)
# A URL whose host is a plain LDH name, an IPv4 address or a bracketed IPv6 literal (the EPAR page URL).
LdhHttpUrlStr = _http_url_str(_URL_LDH_HOST)

NaturalKey = Annotated[
	str,
	Field(
		pattern=r"^nrpzs:[0-9]{8}:[A-Za-z0-9_-]+$",
		description="Canonical entity key combining source, IČO, and place-of-care ID.",
	),
]

ContentHash = Annotated[
	str,
	Field(
		pattern=r"^sha256:[0-9a-f]{64}$",
		description="Lowercase SHA-256 hex digest of the canonical normalized record (a provider or a medicine).",
	),
]

RecordVersion = Annotated[
	int,
	Field(
		ge=1,
		description="Monotonically increasing record version starting at 1.",
	),
]


def make_provider_natural_key(ico: str, place_of_care_id: str) -> str:
	"""Build the canonical natural key for an NRPZS place of care."""
	return f"nrpzs:{ico}:{place_of_care_id}"


class GeoPoint(BaseModel):
	"""WGS 84 geographic coordinate pair."""

	model_config = ConfigDict(frozen=True, extra="forbid")

	latitude: float = Field(ge=-90.0, le=90.0, description="WGS 84 latitude in decimal degrees.")
	longitude: float = Field(ge=-180.0, le=180.0, description="WGS 84 longitude in decimal degrees.")


class SourceAttribution(BaseModel):
	"""Upstream source provenance and licence metadata carried on every normalized event."""

	model_config = ConfigDict(frozen=True, extra="forbid")

	source_name: NonEmptyStr = Field(description="Human-readable name of the upstream Source, e.g. 'NRPZS (ÚZIS ČR)'.")
	source_url: AnyUrl | None = Field(default=None, description="Canonical URL of the upstream dataset or page.")
	licence: Literal["CC BY 4.0"] = Field(
		default="CC BY 4.0",
		description="Licence under which the upstream Source publishes the record.",
	)
	retrieved_at: AwareDatetime = Field(
		description="RFC 3339 timestamp with timezone when the record was retrieved from the Source."
	)
