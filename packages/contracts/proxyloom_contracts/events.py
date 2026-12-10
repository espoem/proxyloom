"""Versioned CloudEvent data payloads and envelopes owned by proxyloom."""

import re
from typing import Annotated, Final, Literal, Self

from pydantic import AfterValidator, AnyUrl, AwareDatetime, BaseModel, ConfigDict, Field, model_validator

from proxyloom_contracts.acknowledgement import NrpzsAcknowledgement
from proxyloom_contracts.cloudevent import CleanUrl, CloudEvent
from proxyloom_contracts.medicine import MedicineNaturalKey, MedicineRecord, make_medicine_natural_key
from proxyloom_contracts.provider import ProviderRecord
from proxyloom_contracts.schema_url import tag_pinned_schema_url
from proxyloom_contracts.types import (
	ContentHash,
	NaturalKey,
	RecordVersion,
	SourceAttribution,
	make_provider_natural_key,
)

PROVIDER_UPSERTED_V1_TYPE: Final = "cz.espoem.proxyloom.provider.upserted.v1"
PROVIDER_UPSERTED_V1_DATASCHEMA_TEMPLATE: Final = (
	"https://raw.githubusercontent.com/espoem/proxyloom/contracts-v{version}/"
	"packages/contracts/schema/provider.upserted.v1.json"
)
PROVIDER_UPSERTED_V1_DATASCHEMA_PATTERN: Final = (
	r"^https://raw\.githubusercontent\.com/espoem/proxyloom/"
	r"contracts-v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)/"
	r"packages/contracts/schema/provider\.upserted\.v1\.json$"
)
MEDICINE_UPSERTED_V1_TYPE: Final = "cz.espoem.proxyloom.medicine.upserted.v1"
MEDICINE_UPSERTED_V1_DATASCHEMA_TEMPLATE: Final = (
	"https://raw.githubusercontent.com/espoem/proxyloom/contracts-v{version}/"
	"packages/contracts/schema/medicine.upserted.v1.json"
)
MEDICINE_UPSERTED_V1_DATASCHEMA_PATTERN: Final = (
	r"^https://raw\.githubusercontent\.com/espoem/proxyloom/"
	r"contracts-v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)/"
	r"packages/contracts/schema/medicine\.upserted\.v1\.json$"
)
_SEMVER_RE: Final = re.compile(r"^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$")
_DATASCHEMA_RE: Final = re.compile(PROVIDER_UPSERTED_V1_DATASCHEMA_PATTERN)
_MEDICINE_DATASCHEMA_RE: Final = re.compile(MEDICINE_UPSERTED_V1_DATASCHEMA_PATTERN)


def provider_upserted_dataschema(version: str) -> str:
	"""Return the immutable tag-pinned dataschema URL for a contracts release version."""
	if not _SEMVER_RE.fullmatch(version):
		raise ValueError(f"Contract version must be MAJOR.MINOR.PATCH, got {version!r}.")
	return PROVIDER_UPSERTED_V1_DATASCHEMA_TEMPLATE.format(version=version)


def medicine_upserted_dataschema(version: str) -> str:
	"""Return the immutable tag-pinned dataschema URL of medicine.upserted v1 for a contracts release version."""
	if not _SEMVER_RE.fullmatch(version):
		raise ValueError(f"Contract version must be MAJOR.MINOR.PATCH, got {version!r}.")
	return MEDICINE_UPSERTED_V1_DATASCHEMA_TEMPLATE.format(version=version)


def provider_record_dataschema(version: str) -> str:
	"""The tag-pinned schema URL of provider.record v1, which the `*.record.ingested` events carry."""
	return tag_pinned_schema_url("provider.record.v1", version)


def medicine_record_dataschema(version: str) -> str:
	"""The tag-pinned schema URL of medicine.record v1, which the `*.record.ingested` events carry."""
	return tag_pinned_schema_url("medicine.record.v1", version)


def _validate_provider_upserted_dataschema(value: AnyUrl) -> AnyUrl:
	if not _DATASCHEMA_RE.fullmatch(str(value)):
		raise ValueError(
			"dataschema must match "
			"'https://raw.githubusercontent.com/espoem/proxyloom/contracts-v<semver>/"
			"packages/contracts/schema/provider.upserted.v1.json'."
		)
	return value


def _validate_medicine_upserted_dataschema(value: AnyUrl) -> AnyUrl:
	if not _MEDICINE_DATASCHEMA_RE.fullmatch(str(value)):
		raise ValueError(
			"dataschema must match "
			"'https://raw.githubusercontent.com/espoem/proxyloom/contracts-v<semver>/"
			"packages/contracts/schema/medicine.upserted.v1.json'."
		)
	return value


ProviderUpsertedV1DataSchema = Annotated[
	CleanUrl,
	Field(
		description="Immutable tag-pinned schema URL for provider.upserted v1.",
		json_schema_extra={"pattern": PROVIDER_UPSERTED_V1_DATASCHEMA_PATTERN},
	),
	AfterValidator(_validate_provider_upserted_dataschema),
]


class ProviderUpsertedData(BaseModel):
	"""Event data for cz.espoem.proxyloom.provider.upserted.v1."""

	model_config = ConfigDict(frozen=True, extra="forbid")

	natural_key: NaturalKey
	version: RecordVersion
	content_hash: ContentHash
	provider: ProviderRecord
	attribution: SourceAttribution
	acknowledgement: NrpzsAcknowledgement | None = Field(
		default=None,
		description="The NRPZS CC BY 4.0 notice for this record. Added in contracts 0.2.0; absent in older events.",
	)

	@model_validator(mode="after")
	def _check_natural_key_matches_provider(self) -> Self:
		expected = make_provider_natural_key(self.provider.ico, self.provider.place_of_care_id)
		if self.natural_key != expected:
			raise ValueError(f"natural_key {self.natural_key!r} does not match provider identity {expected!r}.")
		return self


class ProviderUpsertedEvent(CloudEvent[ProviderUpsertedData]):
	"""CloudEvents 1.0 envelope for a normalized NRPZS provider upsert."""

	type: Literal["cz.espoem.proxyloom.provider.upserted.v1"] = Field(
		default=PROVIDER_UPSERTED_V1_TYPE,
		description="Versioned CloudEvent type for provider.upserted v1.",
	)
	dataschema: ProviderUpsertedV1DataSchema


MedicineUpsertedV1DataSchema = Annotated[
	CleanUrl,
	Field(
		description="Immutable tag-pinned schema URL for medicine.upserted v1.",
		json_schema_extra={"pattern": MEDICINE_UPSERTED_V1_DATASCHEMA_PATTERN},
	),
	AfterValidator(_validate_medicine_upserted_dataschema),
]


class MedicineUpsertedData(BaseModel):
	"""Event data for cz.espoem.proxyloom.medicine.upserted.v1."""

	model_config = ConfigDict(frozen=True, extra="forbid")

	natural_key: MedicineNaturalKey
	version: RecordVersion
	content_hash: ContentHash
	medicine: MedicineRecord
	retrieved_at: AwareDatetime = Field(description="RFC 3339 timestamp of the crawl that produced this version.")

	@model_validator(mode="after")
	def _check_natural_key_matches_medicine(self) -> Self:
		expected = make_medicine_natural_key(self.medicine.product_number)
		if self.natural_key != expected:
			raise ValueError(f"natural_key {self.natural_key!r} does not match medicine identity {expected!r}.")
		return self


class MedicineUpsertedEvent(CloudEvent[MedicineUpsertedData]):
	"""CloudEvents 1.0 envelope for a normalized EMA medicine upsert."""

	type: Literal["cz.espoem.proxyloom.medicine.upserted.v1"] = Field(
		default=MEDICINE_UPSERTED_V1_TYPE,
		description="Versioned CloudEvent type for medicine.upserted v1.",
	)
	dataschema: MedicineUpsertedV1DataSchema
