"""accuracy.evaluated.v1: the measured result of comparing normalized state with official ground truth.

The metrics are structural values: a ratio is a number in [0, 1] or ``None`` when the denominator is zero
(``n/a``). ADR 0007 defines the comparison and bucket rules. The Pydantic models are the source of the generated
JSON Schemas, so a producer cannot emit an out-of-range ratio or an unacknowledged Source.
"""

from __future__ import annotations

import math
import re
from collections.abc import Mapping
from types import MappingProxyType
from typing import Annotated, Any, Final, Literal, Self, TypeVar

from pydantic import (
	AfterValidator,
	AnyUrl,
	AwareDatetime,
	BaseModel,
	BeforeValidator,
	ConfigDict,
	Field,
	PlainSerializer,
	WrapValidator,
	field_validator,
	model_validator,
)

from proxyloom_contracts.acknowledgement import EmaAcknowledgement, NrpzsAcknowledgement
from proxyloom_contracts.cloudevent import CleanUrl, CloudEvent, reject_non_rfc3339_separator
from proxyloom_contracts.medicine import CalendarDate
from proxyloom_contracts.types import CONTROL_CHARACTERS

ACCURACY_EVALUATED_V1_TYPE: Final = "cz.espoem.proxyloom.accuracy.evaluated.v1"
ACCURACY_EVALUATED_V1_DATASCHEMA_TEMPLATE: Final = (
	"https://raw.githubusercontent.com/espoem/proxyloom/contracts-v{version}/"
	"packages/contracts/schema/accuracy.evaluated.v1.json"
)
ACCURACY_EVALUATED_V1_DATASCHEMA_PATTERN: Final = (
	r"^https://raw\.githubusercontent\.com/espoem/proxyloom/"
	r"contracts-v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)/"
	r"packages/contracts/schema/accuracy\.evaluated\.v1\.json$"
)
_SEMVER_RE: Final = re.compile(r"^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$")
_DATASCHEMA_RE: Final = re.compile(ACCURACY_EVALUATED_V1_DATASCHEMA_PATTERN)

SOURCE_NAMES: Final = ("nrpzs", "ema")
SourceName = Literal["nrpzs", "ema"]
GroundTruthFormat = Literal["nrpzs-csv", "ema-xlsx"]
GroundTruthContentType = Literal[
	"text/csv",
	"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
]

# `(?![\s\S])` is end-of-string in both Python's re and ECMA-262. A bare `$` in a published pattern would also
# match before a trailing newline in python-jsonschema (review checklist C).
RunId = Annotated[
	str,
	Field(
		pattern=r"^[a-z0-9][a-z0-9-]{0,62}$",
		json_schema_extra={"pattern": r"^[a-z0-9][a-z0-9-]{0,62}(?![\s\S])"},
		description="Identifier of the crawl run this evaluation belongs to.",
	),
]
FIELD_NAME_PATTERN: Final = r"^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)*(?![\s\S])"
_FIELD_NAME_RE: Final = re.compile(r"^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)*$")


def _require_count(value: object) -> object:
	"""Reject booleans and numeric strings: both validate as `integer` in Pydantic but not in JSON Schema."""
	if isinstance(value, bool) or not isinstance(value, int):
		raise ValueError("a count must be an integer")
	return value


Count = Annotated[
	int, Field(ge=0, description="A non-negative count of records or keys."), BeforeValidator(_require_count)
]

_Key = TypeVar("_Key")
_Value = TypeVar("_Value")


def _freeze_mapping(value: Any, handler: Any) -> Any:
	"""Validate the mapping as usual, then hand callers an immutable view with the same JSON shape."""
	result = handler(value)
	return MappingProxyType(result) if isinstance(result, dict) else result


# A dict on the wire, a read-only mapping in Python. `frozen=True` on the models alone leaves nested dicts mutable.
FrozenDict = Annotated[
	dict[_Key, _Value],
	WrapValidator(_freeze_mapping),
	PlainSerializer(lambda value: dict(value), return_type=dict[_Key, _Value]),
]


def _require_number(value: object) -> object:
	"""Reject strings, booleans and out-of-range numbers that JSON Schema calls not a number."""
	if isinstance(value, bool) or not isinstance(value, (int, float)):
		raise ValueError("a ratio must be a number")
	try:
		number = float(value)
	except OverflowError as error:
		raise ValueError("a ratio must be a finite number") from error
	if not math.isfinite(number):
		raise ValueError("a ratio must be a finite number")
	return number


Ratio = Annotated[
	float,
	Field(ge=0, le=1, description="A share in [0, 1]; null means n/a because the denominator was zero."),
	BeforeValidator(_require_number),
]
Rfc3339DateTime = Annotated[AwareDatetime, BeforeValidator(reject_non_rfc3339_separator)]


def _require_http_scheme(value: AnyUrl) -> AnyUrl:
	"""Only http(s) ground-truth URLs are meaningful; the schema pattern says the same to other validators."""
	if value.scheme.lower() not in ("http", "https"):
		raise ValueError("ground-truth URL must use http or https")
	return value


# Restricted to accuracy.evaluated.v1's new field: tightening already-published `uri` fields would not be additive.
GroundTruthUrl = Annotated[
	CleanUrl,
	AfterValidator(_require_http_scheme),
	# Character classes rather than (?i): the pattern must mean the same in Pydantic's Rust regex, Python re and Ajv.
	# It must refuse the control and whitespace characters that CleanUrl's validator refuses, because Ajv's `uri`
	# format alone accepts a trailing newline or a C0 character inside an otherwise valid URL.
	Field(
		json_schema_extra={
			"pattern": rf"^[Hh][Tt][Tt][Pp][Ss]?://[^\s{CONTROL_CHARACTERS}]+(?![\s\S])",
		}
	),
]
Sha256Digest = Annotated[
	str,
	Field(
		pattern=r"^sha256:[0-9a-f]{64}$",
		json_schema_extra={"pattern": r"^sha256:[0-9a-f]{64}(?![\s\S])"},
		description="SHA-256 of the retrieved ground-truth bytes.",
	),
]


def accuracy_evaluated_dataschema(version: str) -> str:
	"""Return the immutable tag-pinned dataschema URL for a contracts release version."""
	if not _SEMVER_RE.fullmatch(version):
		raise ValueError(f"Contract version must be MAJOR.MINOR.PATCH, got {version!r}.")
	return ACCURACY_EVALUATED_V1_DATASCHEMA_TEMPLATE.format(version=version)


def _validate_accuracy_dataschema(value: object) -> object:
	if not _DATASCHEMA_RE.fullmatch(str(value)):
		raise ValueError(
			"dataschema must match "
			"'https://raw.githubusercontent.com/espoem/proxyloom/contracts-v<semver>/"
			"packages/contracts/schema/accuracy.evaluated.v1.json'."
		)
	return value


AccuracyEvaluatedV1DataSchema = Annotated[
	CleanUrl,
	Field(
		description="Immutable tag-pinned schema URL for accuracy.evaluated v1.",
		json_schema_extra={"pattern": ACCURACY_EVALUATED_V1_DATASCHEMA_PATTERN},
	),
	AfterValidator(_validate_accuracy_dataschema),
]


class Freshness(BaseModel):
	"""Age distribution of ``crawled_at`` against the evaluation time, with disjoint buckets."""

	model_config = ConfigDict(frozen=True, extra="forbid")

	records: Count = Field(description="Records of this Source present in the normalized database.")
	within_run_window: Count = Field(description="Records crawled inside the run window (the first bucket).")
	under_one_hour: Count = Field(description="Records older than the window but less than one hour old.")
	under_one_day: Count = Field(description="Records at least one hour old but less than one day old.")
	older: Count = Field(description="Records at least one day old.")
	# Required, not defaulted: n/a is a JSON null the producer always emits, never an absent key (ADR 0007).
	within_run_window_share: Ratio | None = Field(
		description="within_run_window / records, or null (n/a) when there are no records.",
	)

	@model_validator(mode="after")
	def _check_buckets(self) -> Self:
		total = self.within_run_window + self.under_one_hour + self.under_one_day + self.older
		if total != self.records:
			raise ValueError("freshness buckets must sum to records")
		if self.records == 0 and self.within_run_window_share is not None:
			raise ValueError("within_run_window_share must be null (n/a) when there are no records")
		return self


class SourceMetrics(BaseModel):
	"""Completeness, field accuracy and freshness for one Source."""

	model_config = ConfigDict(frozen=True, extra="forbid")

	source: SourceName
	ground_truth_keys: Count = Field(description="Distinct natural keys in the ground-truth file.")
	matched_keys: Count = Field(description="Ground-truth keys also present in the normalized database.")
	missing_keys: Count = Field(description="Ground-truth keys absent from the normalized database.")
	extra_keys: Count = Field(description="Database keys absent from the ground-truth file.")
	duplicate_ground_truth_keys: Count = Field(
		description="Extra occurrences beyond the first for repeated ground-truth keys."
	)
	duplicate_stored_keys: Count = Field(description="Extra occurrences beyond the first for repeated database keys.")
	completeness: Ratio | None = Field(description="matched / ground truth, or null (n/a) when empty.")
	# Additive v1 field: truth rows the parser rejected and therefore excluded from every count above.
	rejected_truth_rows: Count = Field(
		default=0, description="Ground-truth rows rejected by the parser and excluded from this comparison."
	)
	field_accuracy: FrozenDict[str, Ratio | None] = Field(
		default_factory=dict,
		description="Per-field share of matched records whose normalized values agree.",
		json_schema_extra={"propertyNames": {"pattern": FIELD_NAME_PATTERN}},
	)
	freshness: Freshness

	@field_validator("field_accuracy")
	@classmethod
	def _check_field_names(cls, values: Mapping[str, object]) -> Mapping[str, object]:
		"""Pydantic drops a key annotation's pattern from propertyNames, so check the keys here as well."""
		for name in values:
			if not _FIELD_NAME_RE.fullmatch(name):
				raise ValueError(f"invalid compared field name {name!r}")
		return values

	@model_validator(mode="after")
	def _check_counts(self) -> Self:
		if self.matched_keys + self.missing_keys != self.ground_truth_keys:
			raise ValueError("matched_keys + missing_keys must equal ground_truth_keys")
		if self.ground_truth_keys == 0 and self.completeness is not None:
			raise ValueError("completeness must be null (n/a) when ground truth is empty")
		return self


class GroundTruthFile(BaseModel):
	"""Identity and licence acknowledgement of one retrieved ground-truth file."""

	model_config = ConfigDict(frozen=True, extra="forbid")

	source: SourceName
	format: GroundTruthFormat
	url: GroundTruthUrl = Field(description="Pinned URL of the official file, from settings.")
	retrieved_at: Rfc3339DateTime = Field(description="RFC 3339 time the file was retrieved.")
	sha256: Sha256Digest
	size_bytes: Count = Field(description="Number of bytes downloaded and hashed.")
	content_type: GroundTruthContentType
	acknowledgement: NrpzsAcknowledgement | EmaAcknowledgement

	@model_validator(mode="after")
	def _check_source(self) -> Self:
		expected = {"nrpzs": "nrpzs-csv", "ema": "ema-xlsx"}[self.source]
		if self.format != expected:
			raise ValueError(f"format for {self.source} must be {expected!r}")
		if self.acknowledgement.source != self.source:
			raise ValueError("the acknowledgement must belong to this Source")
		return self


class AccuracyEvaluatedData(BaseModel):
	"""Event data for cz.espoem.proxyloom.accuracy.evaluated.v1."""

	model_config = ConfigDict(frozen=True, extra="forbid")

	run_id: RunId
	run_date: CalendarDate = Field(description="Crawl run date (YYYY-MM-DD) the README table renders.")
	run_window_start: Rfc3339DateTime = Field(description="Inclusive start of the crawl window.")
	run_window_end: Rfc3339DateTime = Field(description="Inclusive end of the crawl window.")
	evaluated_at: Rfc3339DateTime = Field(description="Time the evaluation was computed.")
	sources: FrozenDict[SourceName, SourceMetrics] = Field(min_length=2, description="Metrics for NRPZS and EMA.")
	ground_truth: FrozenDict[SourceName, GroundTruthFile] = Field(
		min_length=2, description="Retrieved file identity and licence acknowledgement per Source."
	)

	@model_validator(mode="after")
	def _check_sources(self) -> Self:
		expected = set(SOURCE_NAMES)
		if set(self.sources) != expected or set(self.ground_truth) != expected:
			raise ValueError("sources and ground_truth must each contain exactly nrpzs and ema")
		for name in SOURCE_NAMES:
			if self.sources[name].source != name or self.ground_truth[name].source != name:
				raise ValueError("the Source key must match the metrics and file identity it holds")
		if self.run_window_end < self.run_window_start:
			raise ValueError("run_window_end must not precede run_window_start")
		return self


class AccuracyEvaluatedEvent(CloudEvent[AccuracyEvaluatedData]):
	"""CloudEvents 1.0 envelope for the accuracy evaluation of one crawl run."""

	type: Literal["cz.espoem.proxyloom.accuracy.evaluated.v1"] = Field(
		default=ACCURACY_EVALUATED_V1_TYPE,
		description="Versioned CloudEvent type for accuracy.evaluated v1.",
	)
	dataschema: AccuracyEvaluatedV1DataSchema
