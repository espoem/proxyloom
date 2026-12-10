"""crawl.finished.v1: one hostile table against Pydantic and python-jsonschema, plus the tag-pinned URL helpers."""

import copy
import json
from pathlib import Path
from typing import Any

import pytest
from pydantic import ValidationError

from proxyloom_contracts import (
	CRAWL_FINISHED_V1_TYPE,
	CrawlFinishedEvent,
	crawl_finished_dataschema,
	medicine_record_dataschema,
	provider_record_dataschema,
)
from scripts.validate_examples import load_validator

ROOT = Path(__file__).parent.parent
EXAMPLE = json.loads((ROOT / "examples/crawl.finished.v1/valid/actor-run.json").read_text(encoding="utf-8"))
CASES: list[tuple[str, dict[str, Any], bool]] = [
	("base event", {}, True),
	("crawl id with a trailing newline", {"data.crawl_id": "run-1\n"}, False),
	("crawl id that is only whitespace", {"data.crawl_id": "   "}, False),
	("crawl id with a control character", {"data.crawl_id": "run\u00851"}, False),
	("crawl id with a capital (an Apify run id)", {"data.crawl_id": "HG7ml7Z0aEXAMPLE"}, False),
	("crawl id with a leading dash", {"data.crawl_id": "-run"}, False),
	("crawl id at the maximum length", {"data.crawl_id": "a" * 63}, True),
	("crawl id one character over the maximum", {"data.crawl_id": "a" * 64}, False),
	("negative count", {"data.providers_sent": -1}, False),
	("count as a string", {"data.medicines_sent": "1"}, False),
	("count as a boolean", {"data.medicines_sent": True}, False),
	("finished before it was crawled", {"data.finished_at": "2026-12-09T09:59:59Z"}, False),
	("time with a space separator", {"data.finished_at": "2026-12-09 10:05:00Z"}, False),
	("time without an offset", {"data.crawled_at": "2026-12-09T10:00:00"}, False),
	(
		"dataschema on the main branch",
		{
			"dataschema": "https://raw.githubusercontent.com/espoem/proxyloom/main/packages/contracts/schema/crawl.finished.v1.json"
		},
		False,
	),
	(
		"dataschema with a leading-zero version",
		{
			"dataschema": "https://raw.githubusercontent.com/espoem/proxyloom/contracts-v01.2.0/packages/contracts/schema/crawl.finished.v1.json"
		},
		False,
	),
	("an unknown field in the data", {"data.records": 3}, False),
]


def build(overrides: dict[str, Any]) -> dict[str, Any]:
	event: dict[str, Any] = copy.deepcopy(EXAMPLE)
	for dotted, value in overrides.items():
		node = event
		*parents, leaf = dotted.split(".")
		for part in parents:
			node = node[part]
		node[leaf] = value
	return event


@pytest.mark.parametrize(("name", "overrides", "valid"), CASES, ids=[case[0] for case in CASES])
def test_pydantic_agrees_with_the_table(name: str, overrides: dict[str, Any], valid: bool) -> None:
	event = build(overrides)
	if valid:
		assert CrawlFinishedEvent.model_validate(event).type == CRAWL_FINISHED_V1_TYPE
		return
	with pytest.raises(ValidationError):
		CrawlFinishedEvent.model_validate(event)


@pytest.mark.parametrize(("name", "overrides", "valid"), CASES, ids=[case[0] for case in CASES])
def test_python_jsonschema_agrees_with_the_table(name: str, overrides: dict[str, Any], valid: bool) -> None:
	errors = list(load_validator(ROOT / "schema/crawl.finished.v1.json").iter_errors(build(overrides)))
	# The unknown field and the date order are model rules; the published schema is tolerant and carries no order check.
	if name in {"an unknown field in the data", "finished before it was crawled"}:
		return
	assert (not errors) is valid, [error.message for error in errors]


def test_event_is_frozen_and_ignores_later_caller_mutation() -> None:
	payload = build({})
	parsed = CrawlFinishedEvent.model_validate(payload)
	payload["data"]["providers_sent"] = 0
	assert parsed.data.providers_sent == 20
	with pytest.raises(ValidationError):
		parsed.data.providers_sent = 0  # type: ignore[misc]


@pytest.mark.parametrize("version", ["v0.2.0", "latest", "01.2.3", "0.2", "0.2.0.1", "0.2.0\n"])
def test_dataschema_helpers_reject_non_release_versions(version: str) -> None:
	for helper in (crawl_finished_dataschema, provider_record_dataschema, medicine_record_dataschema):
		with pytest.raises(ValueError):
			helper(version)


def test_record_dataschema_helpers_name_the_published_record_schemas() -> None:
	assert provider_record_dataschema("0.2.0") == (
		"https://raw.githubusercontent.com/espoem/proxyloom/contracts-v0.2.0/packages/contracts/schema/provider.record.v1.json"
	)
	assert medicine_record_dataschema("0.2.0").endswith(
		"/contracts-v0.2.0/packages/contracts/schema/medicine.record.v1.json"
	)
	for stem in ("provider.record.v1", "medicine.record.v1"):
		assert (ROOT / "schema" / f"{stem}.json").is_file()
