"""CloudEvents 1.0 envelope (structured JSON mode) that every proxyloom event uses.

Spec: https://github.com/cloudevents/spec/blob/v1.0.2/cloudevents/spec.md
"""

import re
from typing import Annotated, Literal

from pydantic import AfterValidator, AnyUrl, AwareDatetime, BaseModel, ConfigDict, Field


def validate_traceparent(value: str | None) -> str | None:
	"""Validate the W3C Trace Context ``traceparent`` value (or ``None``)."""
	if value is None:
		return None
	if not re.fullmatch(r"^[0-9a-f]{2}-[0-9a-f]{32}-[0-9a-f]{16}-[0-9a-f]{2}$", value):
		raise ValueError("traceparent must match the W3C Trace Context format.")
	version, trace_id, parent_id, _flags = value.split("-")
	if version == "ff":
		raise ValueError("traceparent version 'ff' is reserved.")
	if trace_id == "0" * 32:
		raise ValueError("traceparent trace-id must not be all zeros.")
	if parent_id == "0" * 16:
		raise ValueError("traceparent parent-id must not be all zeros.")
	return value


class CloudEvent[DataT](BaseModel):
	"""Required context attributes plus the optional ones proxyloom always sets."""

	model_config = ConfigDict(frozen=True, extra="forbid")

	specversion: Literal["1.0"] = "1.0"
	id: str = Field(min_length=1)
	source: str = Field(
		min_length=1,
		pattern=r"^[^\s\x00-\x1f\x7f-\x9f]+$",
		description="URI-reference of the producer.",
		# Python's re (used by python-jsonschema) lets `$` match before a trailing newline;
		# `(?![\s\S])` is end-of-string in ECMA-262 and Python alike. Pydantic's Rust regex
		# has no lookaheads, but its `$` is already end-of-string, so the model keeps `$`.
		json_schema_extra={"pattern": r"^[^\s\x00-\x1f\x7f-\x9f]+(?![\s\S])"},
	)
	type: str = Field(
		pattern=r"^[a-z0-9]+(\.[a-z0-9_]+)+\.v[0-9]+$",
		description="Reverse-DNS event type ending in a major version, e.g. cz.espoem.proxyloom.provider.upserted.v1.",
	)
	time: AwareDatetime = Field(description="RFC 3339 timestamp; a timezone offset is required.")
	datacontenttype: Literal["application/json"] = "application/json"
	dataschema: AnyUrl
	traceparent: Annotated[str | None, AfterValidator(validate_traceparent)] = Field(
		default=None,
		pattern=r"^[0-9a-f]{2}-[0-9a-f]{32}-[0-9a-f]{16}-[0-9a-f]{2}$",
		description="W3C trace context (distributed tracing extension).",
		json_schema_extra={
			"pattern": r"^(?!ff)[0-9a-f]{2}-(?!0{32})[0-9a-f]{32}-(?!0{16})[0-9a-f]{16}-[0-9a-f]{2}(?![\s\S])"
		},
	)
	data: DataT
