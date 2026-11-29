"""Request schema for /ingest."""

from typing import Any, Final

from pydantic import BaseModel, ConfigDict, Field, model_validator

from proxyloom_contracts.provider import ProviderRecord

MAX_RECORDS: Final = 100


class IngestBatch(BaseModel):
	"""A batch of provider.record.v1 records. A bare JSON array is accepted as shorthand for `{"records": [...]}`."""

	model_config = ConfigDict(frozen=True, extra="forbid")

	records: list[ProviderRecord] = Field(min_length=1, max_length=MAX_RECORDS)

	@model_validator(mode="before")
	@classmethod
	def _wrap_bare_array(cls, data: Any) -> Any:
		if isinstance(data, list):
			return {"records": data}
		return data
