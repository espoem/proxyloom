"""CloudEvents 1.0 envelope (structured JSON mode) that every proxyloom event uses.

Spec: https://github.com/cloudevents/spec/blob/v1.0.2/cloudevents/spec.md
"""

from typing import Literal

from pydantic import AnyUrl, AwareDatetime, BaseModel, ConfigDict, Field


class CloudEvent[DataT](BaseModel):
	"""Required context attributes plus the optional ones proxyloom always sets."""

	model_config = ConfigDict(frozen=True, extra="forbid")

	specversion: Literal["1.0"] = "1.0"
	id: str = Field(min_length=1)
	source: str = Field(min_length=1, description="URI-reference of the producer.")
	type: str = Field(
		pattern=r"^[a-z0-9]+(\.[a-z0-9_]+)+\.v[0-9]+$",
		description="Reverse-DNS event type ending in a major version, e.g. cz.espoem.proxyloom.provider.upserted.v1.",
	)
	time: AwareDatetime = Field(description="RFC 3339 timestamp; a timezone offset is required.")
	datacontenttype: Literal["application/json"] = "application/json"
	dataschema: AnyUrl
	traceparent: str | None = Field(default=None, description="W3C trace context (distributed tracing extension).")
	data: DataT
