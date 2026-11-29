"""Versioned CloudEvent data payloads and envelopes owned by proxyloom."""

import re
from typing import Annotated, Final, Literal, Self

from pydantic import AfterValidator, AnyUrl, BaseModel, ConfigDict, Field, model_validator

from proxyloom_contracts.cloudevent import CloudEvent
from proxyloom_contracts.provider import ProviderRecord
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
_SEMVER_RE: Final = re.compile(r"^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$")
_DATASCHEMA_RE: Final = re.compile(PROVIDER_UPSERTED_V1_DATASCHEMA_PATTERN)


def provider_upserted_dataschema(version: str) -> str:
	"""Return the immutable tag-pinned dataschema URL for a contracts release version."""
	if not _SEMVER_RE.fullmatch(version):
		raise ValueError(f"Contract version must be MAJOR.MINOR.PATCH, got {version!r}.")
	return PROVIDER_UPSERTED_V1_DATASCHEMA_TEMPLATE.format(version=version)


def _validate_provider_upserted_dataschema(value: AnyUrl) -> AnyUrl:
	if not _DATASCHEMA_RE.fullmatch(str(value)):
		raise ValueError(
			"dataschema must match "
			"'https://raw.githubusercontent.com/espoem/proxyloom/contracts-v<semver>/"
			"packages/contracts/schema/provider.upserted.v1.json'."
		)
	return value


ProviderUpsertedV1DataSchema = Annotated[
	AnyUrl,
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
