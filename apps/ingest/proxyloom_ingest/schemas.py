"""Request schemas for /ingest and /ingest/medicines."""

from typing import Annotated, Final

from pydantic import AwareDatetime, BaseModel, BeforeValidator, ConfigDict, Field

from proxyloom_contracts.cloudevent import reject_non_rfc3339_separator
from proxyloom_contracts.medicine import MedicineRecord
from proxyloom_contracts.provider import ProviderRecord

MAX_RECORDS: Final = 100
# A position is a 12-digit counter in the event id, which sorts as text.
MAX_POSITION: Final = 10**12 - 1 - MAX_RECORDS


class RecordBatch[RecordT](BaseModel):
	"""A batch of records from one Actor run.

	`crawled_at` (the run's crawl time, timezone required) and the record position `sequence_start + index` are the
	producer-side ordering key. The ingesting instance's clock plays no part in it.
	"""

	model_config = ConfigDict(frozen=True, extra="forbid")

	crawled_at: Annotated[AwareDatetime, BeforeValidator(reject_non_rfc3339_separator)]
	sequence_start: int = Field(default=0, ge=0, le=MAX_POSITION)
	records: tuple[RecordT, ...] = Field(min_length=1, max_length=MAX_RECORDS)


class IngestBatch(RecordBatch[ProviderRecord]):
	"""A batch of provider.record.v1 records (NRPZS)."""


class MedicineIngestBatch(RecordBatch[MedicineRecord]):
	"""A batch of medicine.record.v1 records (EMA)."""
