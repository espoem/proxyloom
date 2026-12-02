"""Normalized EMA medicine record: one centrally authorised medicine from its EPAR page, keyed by product number."""

from datetime import date
from typing import Annotated, Final, Literal

from pydantic import AfterValidator, BaseModel, ConfigDict, Field

from proxyloom_contracts.acknowledgement import EmaAcknowledgement
from proxyloom_contracts.types import LdhHttpUrlStr, NonEmptyStr

PRODUCT_NUMBER_PREFIX: Final = "EMEA/H/C/"
NATURAL_KEY_PREFIX: Final = "ema:"


def _reject_all_zero_product_number(value: str) -> str:
	if value.removeprefix(PRODUCT_NUMBER_PREFIX) == "000000":
		raise ValueError("product number must not be all zeros.")
	return value


def _reject_all_zero_natural_key(value: str) -> str:
	_reject_all_zero_product_number(value.removeprefix(NATURAL_KEY_PREFIX))
	return value


# Pydantic's Rust regex has no lookahead, so the model checks the shape with the pattern and the all-zero id in the
# validator. The JSON Schema says both in one pattern, and `(?![\s\S])` ends it because `$` matches before a trailing
# newline in Python's `re`.
ProductNumber = Annotated[
	str,
	Field(
		pattern=r"^EMEA/H/C/[0-9]{6}$",
		description="EMA product number of a centrally authorised medicine, e.g. EMEA/H/C/004712.",
		json_schema_extra={"pattern": r"^EMEA/H/C/(?!0{6}(?![\s\S]))[0-9]{6}(?![\s\S])"},
	),
	AfterValidator(_reject_all_zero_product_number),
]

MedicineNaturalKey = Annotated[
	str,
	Field(
		pattern=r"^ema:EMEA/H/C/[0-9]{6}$",
		description="Canonical entity key combining the source and the EMA product number.",
		json_schema_extra={"pattern": r"^ema:EMEA/H/C/(?!0{6}(?![\s\S]))[0-9]{6}(?![\s\S])"},
	),
	AfterValidator(_reject_all_zero_natural_key),
]

AtcCode = Annotated[
	str,
	Field(
		pattern=r"^[A-Z][0-9]{2}[A-Z]{2}[0-9]{2}$",
		description="Anatomical Therapeutic Chemical code (level 5), e.g. A10BA02.",
	),
]

MedicineText = Annotated[NonEmptyStr, Field(max_length=500)]


def _validate_calendar_date(value: str) -> str:
	"""Check that a ``YYYY-MM-DD`` string is a real calendar date, and keep the string as given."""
	date.fromisoformat(value)
	return value


CalendarDate = Annotated[
	str,
	Field(pattern=r"^[0-9]{4}-[0-9]{2}-[0-9]{2}$", json_schema_extra={"format": "date"}),
	AfterValidator(_validate_calendar_date),
]


def make_medicine_natural_key(product_number: str) -> str:
	"""Build the canonical natural key for an EMA medicine."""
	return f"{NATURAL_KEY_PREFIX}{product_number}"


class MedicineRecord(BaseModel):
	"""Normalized EMA EPAR medicine record."""

	model_config = ConfigDict(frozen=True, extra="forbid")

	product_number: ProductNumber
	name: MedicineText = Field(description="Medicine name as published on the EPAR page.")
	active_substance: MedicineText = Field(description="Active substance or international non-proprietary name.")
	therapeutic_areas: tuple[MedicineText, ...] = Field(
		default_factory=tuple,
		max_length=50,
		description="Therapeutic areas the EPAR lists.",
	)
	atc_code: AtcCode | None = Field(default=None, description="ATC code when the EPAR lists one.")
	authorisation_status: Literal["authorised", "withdrawn", "suspended", "refused"] = Field(
		description="Marketing authorisation status."
	)
	authorised_on: CalendarDate | None = Field(
		default=None, description="Date of the marketing authorisation (YYYY-MM-DD) when published."
	)
	marketing_authorisation_holder: MedicineText
	epar_url: LdhHttpUrlStr = Field(description="URL of the EPAR page the record was read from.")
	acknowledgement: EmaAcknowledgement = Field(description="The EMA reuse notice that applies to this record.")
