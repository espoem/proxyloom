"""Contracts shared by proxyloom and its consumers. Pydantic models here are the only source."""

from proxyloom_contracts.acknowledgement import (
	EMA_ACKNOWLEDGEMENT,
	NRPZS_ACKNOWLEDGEMENT,
	EmaAcknowledgement,
	NrpzsAcknowledgement,
)
from proxyloom_contracts.cloudevent import CloudEvent
from proxyloom_contracts.events import (
	MEDICINE_UPSERTED_V1_DATASCHEMA_PATTERN,
	MEDICINE_UPSERTED_V1_DATASCHEMA_TEMPLATE,
	MEDICINE_UPSERTED_V1_TYPE,
	PROVIDER_UPSERTED_V1_DATASCHEMA_PATTERN,
	PROVIDER_UPSERTED_V1_DATASCHEMA_TEMPLATE,
	PROVIDER_UPSERTED_V1_TYPE,
	MedicineUpsertedData,
	MedicineUpsertedEvent,
	ProviderUpsertedData,
	ProviderUpsertedEvent,
	medicine_upserted_dataschema,
	provider_upserted_dataschema,
)
from proxyloom_contracts.medicine import MedicineRecord, make_medicine_natural_key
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
	"EMA_ACKNOWLEDGEMENT",
	"MEDICINE_UPSERTED_V1_DATASCHEMA_PATTERN",
	"MEDICINE_UPSERTED_V1_DATASCHEMA_TEMPLATE",
	"MEDICINE_UPSERTED_V1_TYPE",
	"NRPZS_ACKNOWLEDGEMENT",
	"PROVIDER_UPSERTED_V1_DATASCHEMA_PATTERN",
	"PROVIDER_UPSERTED_V1_DATASCHEMA_TEMPLATE",
	"PROVIDER_UPSERTED_V1_TYPE",
	"CloudEvent",
	"ContentHash",
	"EmaAcknowledgement",
	"GeoPoint",
	"Ico",
	"MedicineRecord",
	"MedicineUpsertedData",
	"MedicineUpsertedEvent",
	"NaturalKey",
	"NonEmptyStr",
	"NrpzsAcknowledgement",
	"PlaceOfCareId",
	"PostalCode",
	"ProviderAddress",
	"ProviderContacts",
	"ProviderRecord",
	"ProviderUpsertedData",
	"ProviderUpsertedEvent",
	"RecordVersion",
	"SourceAttribution",
	"make_medicine_natural_key",
	"make_provider_natural_key",
	"medicine_upserted_dataschema",
	"provider_upserted_dataschema",
	"validate_ico",
]
