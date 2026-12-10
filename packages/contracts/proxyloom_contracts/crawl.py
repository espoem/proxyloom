"""crawl.finished.v1: the Actor says a crawl has delivered every record it will deliver.

The ingest service turns the Actor's call into this event, and the accuracy evaluation starts from it (ADR 0013).
It carries no records: the count lets a reader see what the crawl sent, nothing in it is compared with ground truth.
"""

import re
from typing import Annotated, Final, Literal, Self

from pydantic import AfterValidator, BaseModel, ConfigDict, Field, model_validator

from proxyloom_contracts.accuracy import Count, Rfc3339DateTime, RunId
from proxyloom_contracts.cloudevent import CleanUrl, CloudEvent
from proxyloom_contracts.schema_url import tag_pinned_schema_pattern, tag_pinned_schema_url

CRAWL_FINISHED_V1_TYPE: Final = "cz.espoem.proxyloom.crawl.finished.v1"
CRAWL_FINISHED_V1_STEM: Final = "crawl.finished.v1"
CRAWL_FINISHED_V1_DATASCHEMA_PATTERN: Final = tag_pinned_schema_pattern(CRAWL_FINISHED_V1_STEM)
_DATASCHEMA_RE: Final = re.compile(CRAWL_FINISHED_V1_DATASCHEMA_PATTERN)


def crawl_finished_dataschema(version: str) -> str:
	"""Return the immutable tag-pinned dataschema URL of crawl.finished v1 for a contracts release version."""
	return tag_pinned_schema_url(CRAWL_FINISHED_V1_STEM, version)


def _validate_dataschema(value: object) -> object:
	if not _DATASCHEMA_RE.fullmatch(str(value)):
		raise ValueError(
			"dataschema must match "
			"'https://raw.githubusercontent.com/espoem/proxyloom/contracts-v<semver>/"
			"packages/contracts/schema/crawl.finished.v1.json'."
		)
	return value


CrawlFinishedV1DataSchema = Annotated[
	CleanUrl,
	Field(
		description="Immutable tag-pinned schema URL for crawl.finished v1.",
		json_schema_extra={"pattern": CRAWL_FINISHED_V1_DATASCHEMA_PATTERN},
	),
	AfterValidator(_validate_dataschema),
]


class CrawlFinishedData(BaseModel):
	"""Event data for cz.espoem.proxyloom.crawl.finished.v1."""

	model_config = ConfigDict(frozen=True, extra="forbid")

	crawl_id: RunId = Field(
		description="Identifier of the crawl, chosen by the Actor. It names the accuracy evaluation."
	)
	crawled_at: Rfc3339DateTime = Field(description="The crawl time every record of this crawl carries.")
	finished_at: Rfc3339DateTime = Field(description="Time the Actor delivered its last record.")
	providers_sent: Count = Field(description="NRPZS records the Actor delivered.")
	medicines_sent: Count = Field(description="EMA records the Actor delivered.")

	@model_validator(mode="after")
	def _check_order(self) -> Self:
		if self.finished_at < self.crawled_at:
			raise ValueError("finished_at must not precede crawled_at")
		return self


class CrawlFinishedEvent(CloudEvent[CrawlFinishedData]):
	"""CloudEvents 1.0 envelope for the end of one crawl."""

	type: Literal["cz.espoem.proxyloom.crawl.finished.v1"] = Field(
		default=CRAWL_FINISHED_V1_TYPE,
		description="Versioned CloudEvent type for crawl.finished v1.",
	)
	dataschema: CrawlFinishedV1DataSchema
