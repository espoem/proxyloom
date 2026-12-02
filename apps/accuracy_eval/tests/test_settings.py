"""The overridable ground-truth URLs are host- and scheme-restricted, with one explicit test-only exception."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import pytest
from pydantic import ValidationError

from proxyloom_accuracy_eval.settings import EMA_GROUND_TRUTH_URL, NRPZS_GROUND_TRUTH_URL, Settings

TABLE = json.loads((Path(__file__).parent / "hostile_settings_urls.json").read_text(encoding="utf-8"))
CASES = TABLE["cases"]


@pytest.mark.parametrize("case", CASES, ids=lambda case: case["name"])
@pytest.mark.parametrize("field", ["nrpzs_ground_truth_url", "ema_ground_truth_url"])
def test_ground_truth_url_hostile_table(case: dict[str, Any], field: str, monkeypatch: pytest.MonkeyPatch) -> None:
	for name in (
		"NRPZS_GROUND_TRUTH_URL",
		"EMA_GROUND_TRUTH_URL",
		"ALLOW_LOOPBACK_HTTP_FOR_TESTS",
		"AWS_LAMBDA_FUNCTION_NAME",
	):
		monkeypatch.delenv(name, raising=False)
	values = {
		"nrpzs_ground_truth_url": NRPZS_GROUND_TRUTH_URL,
		"ema_ground_truth_url": EMA_GROUND_TRUTH_URL,
		field: case["url"],
	}
	if case.get("test_only"):
		values["allow_loopback_http_for_tests"] = True
	if case["valid"]:
		Settings(**values)
	else:
		with pytest.raises(ValidationError):
			Settings(**values)


def test_pinned_defaults_are_valid(monkeypatch: pytest.MonkeyPatch) -> None:
	for name in (
		"NRPZS_GROUND_TRUTH_URL",
		"EMA_GROUND_TRUTH_URL",
		"ALLOW_LOOPBACK_HTTP_FOR_TESTS",
		"AWS_LAMBDA_FUNCTION_NAME",
	):
		monkeypatch.delenv(name, raising=False)
	settings = Settings()
	assert str(settings.nrpzs_ground_truth_url) == NRPZS_GROUND_TRUTH_URL
	assert str(settings.ema_ground_truth_url) == EMA_GROUND_TRUTH_URL
	assert not settings.allow_loopback_http_for_tests


def test_loopback_switch_is_refused_in_lambda(monkeypatch: pytest.MonkeyPatch) -> None:
	monkeypatch.delenv("NRPZS_GROUND_TRUTH_URL", raising=False)
	monkeypatch.delenv("EMA_GROUND_TRUTH_URL", raising=False)
	monkeypatch.setenv("AWS_LAMBDA_FUNCTION_NAME", "accuracy-eval")
	with pytest.raises(ValidationError, match="must never be enabled in Lambda"):
		Settings(allow_loopback_http_for_tests=True)
	# The programmatic override stays available outside Lambda, which is how the seam uses it.
	monkeypatch.delenv("AWS_LAMBDA_FUNCTION_NAME", raising=False)
	assert Settings(allow_loopback_http_for_tests=True).allow_loopback_http_for_tests
