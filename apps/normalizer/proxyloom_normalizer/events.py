"""Build the provider.upserted.v1 and medicine.upserted.v1 CloudEvents that the outbox carries."""

from datetime import datetime
from functools import cache
from importlib.metadata import version as installed_version

from proxyloom_contracts.acknowledgement import NrpzsAcknowledgement
from proxyloom_contracts.events import (
	MEDICINE_UPSERTED_V1_TYPE,
	PROVIDER_UPSERTED_V1_TYPE,
	MedicineUpsertedData,
	MedicineUpsertedEvent,
	ProviderUpsertedData,
	ProviderUpsertedEvent,
	medicine_upserted_dataschema,
	provider_upserted_dataschema,
)
from proxyloom_contracts.medicine import MedicineRecord
from proxyloom_contracts.provider import ProviderRecord
from proxyloom_contracts.types import SourceAttribution

SOURCE = "https://proxyloom/normalizer"


@cache
def contracts_version() -> str:
	"""Version of the installed proxyloom-contracts package; the dataschema URL pins that release tag."""
	return installed_version("proxyloom-contracts")


def build_upserted_event(
	*,
	event_id: str,
	natural_key: str,
	version: int,
	content_hash: str,
	record: ProviderRecord,
	observed_at: datetime,
	traceparent: str | None,
) -> ProviderUpsertedEvent:
	"""Construct and thereby validate the event against the published contract model."""
	return ProviderUpsertedEvent(
		id=event_id,
		source=SOURCE,
		type=PROVIDER_UPSERTED_V1_TYPE,
		time=observed_at,
		dataschema=provider_upserted_dataschema(contracts_version()),
		traceparent=traceparent,
		data=ProviderUpsertedData(
			natural_key=natural_key,
			version=version,
			content_hash=content_hash,
			provider=record,
			attribution=SourceAttribution(
				source_name="NRPZS (ÚZIS ČR)",
				source_url=None,
				licence="CC BY 4.0",
				retrieved_at=observed_at,
			),
			acknowledgement=NrpzsAcknowledgement(),
		),
	)


def build_medicine_upserted_event(
	*,
	event_id: str,
	natural_key: str,
	version: int,
	content_hash: str,
	record: MedicineRecord,
	observed_at: datetime,
	traceparent: str | None,
) -> MedicineUpsertedEvent:
	"""Construct and thereby validate the event against the published contract model."""
	return MedicineUpsertedEvent(
		id=event_id,
		source=SOURCE,
		type=MEDICINE_UPSERTED_V1_TYPE,
		time=observed_at,
		dataschema=medicine_upserted_dataschema(contracts_version()),
		traceparent=traceparent,
		data=MedicineUpsertedData(
			natural_key=natural_key,
			version=version,
			content_hash=content_hash,
			medicine=record,
			retrieved_at=observed_at,
		),
	)
