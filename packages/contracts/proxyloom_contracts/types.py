"""Shared value types and attribution models for proxyloom contracts."""

from typing import Annotated, Literal

from pydantic import AfterValidator, AnyUrl, AwareDatetime, BaseModel, ConfigDict, Field, StringConstraints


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
	),
	AfterValidator(validate_ico),
]

PlaceOfCareId = Annotated[
	str,
	Field(
		min_length=1,
		max_length=64,
		pattern=r"^[A-Za-z0-9_-]+$",
		description="NRPZS place-of-care identifier (MistoPoskytovaniId).",
	),
]

PostalCode = Annotated[
	str,
	Field(
		pattern=r"^[0-9]{5}$",
		description="Normalized 5-digit Czech postal code (PSČ).",
	),
]

NonEmptyStr = Annotated[
	str,
	StringConstraints(strip_whitespace=True, min_length=1, pattern=r"\S"),
]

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
		description="Lowercase SHA-256 hex digest of the canonical normalized provider payload.",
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
