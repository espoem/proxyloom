"""Contracts shared by proxyloom and its consumers. Pydantic models here are the only source."""

from proxyloom_contracts.cloudevent import CloudEvent
from proxyloom_contracts.events import (
	PROVIDER_UPSERTED_V1_DATASCHEMA_PATTERN,
	PROVIDER_UPSERTED_V1_DATASCHEMA_TEMPLATE,
	PROVIDER_UPSERTED_V1_TYPE,
	ProviderUpsertedData,
	ProviderUpsertedEvent,
	provider_upserted_dataschema,
)
from proxyloom_contracts.provider import ProviderAddress, ProviderContacts, ProviderRecord
from proxyloom_contracts.types import (
	ContentHash,
	GeoPoint,
	Ico,
	NaturalKey,
	NonEmptyStr,
	PlaceOfCareId,
	PostalCode,
	RecordVersion,
	SourceAttribution,
	make_provider_natural_key,
	validate_ico,
)

__all__ = [
	"PROVIDER_UPSERTED_V1_DATASCHEMA_PATTERN",
	"PROVIDER_UPSERTED_V1_DATASCHEMA_TEMPLATE",
	"PROVIDER_UPSERTED_V1_TYPE",
	"CloudEvent",
	"ContentHash",
	"GeoPoint",
	"Ico",
	"NaturalKey",
	"NonEmptyStr",
	"PlaceOfCareId",
	"PostalCode",
	"ProviderAddress",
	"ProviderContacts",
	"ProviderRecord",
	"ProviderUpsertedData",
	"ProviderUpsertedEvent",
	"RecordVersion",
	"SourceAttribution",
	"make_provider_natural_key",
	"provider_upserted_dataschema",
	"validate_ico",
]
