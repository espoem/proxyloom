"""Request and response schemas for /ingest."""

from pydantic import BaseModel, ConfigDict, Field

from proxyloom_contracts.provider import ProviderRecord


class IngestBatch(BaseModel):
	model_config = ConfigDict(frozen=True, extra="forbid")

	records: list[ProviderRecord] = Field(min_length=1)


IngestPayload = list[ProviderRecord] | IngestBatch
