"""Normalized NRPZS healthcare provider record models."""

from typing import Literal

from pydantic import BaseModel, ConfigDict, Field

from proxyloom_contracts.types import (
	CONTROL_CHARACTERS,
	GeoPoint,
	HttpUrlStr,
	Ico,
	NonEmptyStr,
	PlaceOfCareId,
	PostalCode,
)

_EMAIL_PART = rf"[^@\s{CONTROL_CHARACTERS}]+"


class ProviderAddress(BaseModel):
	"""Structured Czech postal address from NRPZS open data."""

	model_config = ConfigDict(frozen=True, extra="forbid")

	region: NonEmptyStr = Field(description="Administrative region (Kraj).")
	district: NonEmptyStr = Field(description="Administrative district (Okres).")
	municipality: NonEmptyStr = Field(description="Municipality or city (Obec).")
	postal_code: PostalCode
	street: NonEmptyStr | None = Field(default=None, description="Street name when present (Ulice).")
	house_number: NonEmptyStr | None = Field(
		default=None,
		description="Building / orientation number (CisloDomovniOrientacni).",
	)
	country_code: Literal["CZ"] = Field(default="CZ", description="ISO 3166-1 alpha-2 country code.")


class ProviderContacts(BaseModel):
	"""Optional public contact details published by NRPZS for a place of care."""

	model_config = ConfigDict(frozen=True, extra="forbid")

	phone: NonEmptyStr | None = Field(default=None, description="Public telephone number.")
	email: str | None = Field(
		default=None,
		pattern=rf"^{_EMAIL_PART}@{_EMAIL_PART}\.{_EMAIL_PART}$",
		description="Public contact email address.",
	)
	website: HttpUrlStr | None = Field(default=None, description="Public website URL.")


class ProviderRecord(BaseModel):
	"""Normalized NRPZS place-of-care record."""

	model_config = ConfigDict(frozen=True, extra="forbid")

	ico: Ico
	place_of_care_id: PlaceOfCareId
	name: NonEmptyStr = Field(description="Facility name (NazevZarizeni).")
	legal_name: NonEmptyStr | None = Field(
		default=None,
		description="Legal provider name (NazevPoskytovatele) when distinct from the facility name.",
	)
	provider_type: NonEmptyStr = Field(description="Facility category (DruhZarizeni).")
	specialties: tuple[NonEmptyStr, ...] = Field(
		min_length=1,
		description="Medical specialties / fields of care (OborPece).",
	)
	care_forms: tuple[NonEmptyStr, ...] = Field(
		default_factory=tuple,
		description="Forms of care (FormaPece), e.g. ambulantní péče.",
	)
	address: ProviderAddress
	geo: GeoPoint | None = Field(default=None, description="Optional WGS 84 coordinates of the place of care.")
	contacts: ProviderContacts = Field(default_factory=ProviderContacts)
