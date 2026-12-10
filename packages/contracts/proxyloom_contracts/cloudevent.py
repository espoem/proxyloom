"""CloudEvents 1.0 envelope (structured JSON mode) that every proxyloom event uses.

Spec: https://github.com/cloudevents/spec/blob/v1.0.2/cloudevents/spec.md
"""

import re
from typing import Annotated, Any, Literal

from pydantic import AfterValidator, AnyUrl, AwareDatetime, BaseModel, BeforeValidator, ConfigDict, Field

from proxyloom_contracts.types import CONTROL_CHARACTERS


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


_UNCLEAN = re.compile(rf"[\s{CONTROL_CHARACTERS}]")


def reject_unclean_url(value: Any) -> Any:
	"""Refuse whitespace and control characters in the raw string, before ``AnyUrl`` strips or rewrites them."""
	if isinstance(value, str) and _UNCLEAN.search(value):
		raise ValueError("URL must not contain whitespace or control characters.")
	return value


def reject_non_rfc3339_separator(value: Any) -> Any:
	"""RFC 3339 separates date and time with ``T`` (or ``t``); Pydantic would also take a space."""
	if isinstance(value, str) and (len(value) < 11 or value[10] not in "Tt"):
		raise ValueError("time must be an RFC 3339 date-time with a 'T' separator.")
	return value


# A strict, unnormalized URL: what the model accepts is what the schema pattern accepts.
CleanUrl = Annotated[AnyUrl, BeforeValidator(reject_unclean_url)]


_TRACEPARENT_SCHEMA_PATTERN = r"^(?!ff)[0-9a-f]{2}-(?!0{32})[0-9a-f]{32}-(?!0{16})[0-9a-f]{16}-[0-9a-f]{2}(?![\s\S])"


def _strict_traceparent_schema(schema: dict[str, Any]) -> None:
	"""Keep the pattern on the string branch, where `type` is set, so a strict Ajv compiles the schema."""
	schema.pop("pattern", None)
	for branch in schema["anyOf"]:
		if branch.get("type") == "string":
			branch["pattern"] = _TRACEPARENT_SCHEMA_PATTERN


class CloudEvent[DataT](BaseModel):
	"""Required context attributes plus the optional ones proxyloom always sets."""

	model_config = ConfigDict(frozen=True, extra="forbid")

	specversion: Literal["1.0"] = "1.0"
	id: str = Field(min_length=1)
	source: str = Field(
		min_length=1,
		pattern=rf"^[^\s{CONTROL_CHARACTERS}]+$",
		description="URI-reference of the producer.",
		# Python's re (used by python-jsonschema) lets `$` match before a trailing newline;
		# `(?![\s\S])` is end-of-string in ECMA-262 and Python alike. Pydantic's Rust regex
		# has no lookaheads, but its `$` is already end-of-string, so the model keeps `$`.
		json_schema_extra={"pattern": rf"^[^\s{CONTROL_CHARACTERS}]+(?![\s\S])"},
	)
	type: str = Field(
		pattern=r"^[a-z0-9]+(\.[a-z0-9_]+)+\.v[0-9]+$",
		description="Reverse-DNS event type ending in a major version, e.g. cz.espoem.proxyloom.provider.upserted.v1.",
	)
	time: Annotated[AwareDatetime, BeforeValidator(reject_non_rfc3339_separator)] = Field(
		description="RFC 3339 timestamp; a timezone offset is required."
	)
	datacontenttype: Literal["application/json"] = "application/json"
	dataschema: CleanUrl
	traceparent: Annotated[str | None, AfterValidator(validate_traceparent)] = Field(
		default=None,
		pattern=r"^[0-9a-f]{2}-[0-9a-f]{32}-[0-9a-f]{16}-[0-9a-f]{2}$",
		description="W3C trace context (distributed tracing extension).",
		json_schema_extra=_strict_traceparent_schema,
	)
	data: DataT
