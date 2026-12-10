"""Runtime configuration for accuracy-eval. The ground-truth URLs and limits are pinned here (issue 11)."""

from __future__ import annotations

import os
from functools import lru_cache
from pathlib import Path
from typing import Annotated, Any, Self
from urllib.parse import urlsplit

from pydantic import AnyUrl, BeforeValidator, Field, PostgresDsn, TypeAdapter, model_validator
from pydantic_settings import BaseSettings, SettingsConfigDict

from proxyloom_accuracy_eval.result import DEFAULT_RESULT_PATH
from proxyloom_contracts.cloudevent import CleanUrl
from proxyloom_runtime.db import PASSWORD_PARAMETER_PATTERN

NRPZS_GROUND_TRUTH_URL = (
	"https://datanzis.uzis.gov.cz/data/NR-01-NRPZS/NR-01-06/"
	"Otevrena-data-NR-01-06-nrpzs-mista-poskytovani-zdravotnich-sluzeb.csv"
)
EMA_GROUND_TRUTH_URL = "https://www.ema.europa.eu/en/documents/report/medicines-output-medicines-report_en.xlsx"
# Only these official hosts (and their subdomains) may be fetched and have their identity published.
_GROUND_TRUTH_HOSTS = ("uzis.gov.cz", "ema.europa.eu")
_LOOPBACK_HOSTS = {"127.0.0.1", "localhost", "::1"}
_CLEAN_URL = TypeAdapter(CleanUrl)


def _clean_url_string(value: object) -> str:
	"""Refuse whitespace/control characters exactly as the event's `GroundTruthUrl` does, and keep the raw text.

	Keeping the raw text matters: `AnyUrl` decodes a percent-encoded host, applies IDNA and lowercases a name, so
	checking the parsed object alone would let a lookalike through.
	"""
	if isinstance(value, AnyUrl):
		value = str(value)
	if not isinstance(value, str):
		raise ValueError("ground-truth URL must be a string")
	_CLEAN_URL.validate_python(value)
	return value


CleanUrlString = Annotated[str, BeforeValidator(_clean_url_string)]


class Settings(BaseSettings):
	model_config = SettingsConfigDict(env_prefix="", case_sensitive=False, validate_default=True)

	aws_endpoint_url: str | None = Field(default=None)
	aws_region: str = Field(default="eu-north-1")
	event_bus_name: str = Field(default="default")
	database_url: PostgresDsn = Field(
		default=PostgresDsn("postgresql://proxyloom:proxyloom@localhost:5432/proxyloom"),
		description="Postgres holding the normalized provider and medicine state.",
	)
	database_password_parameter: str | None = Field(
		default=None,
		pattern=PASSWORD_PARAMETER_PATTERN,
		description=(
			"SSM SecureString holding the database password, read when the function starts exactly as the "
			"normalizer does. Unset: the password in DATABASE_URL is used."
		),
	)
	result_bucket: str | None = Field(
		default=None,
		pattern=r"^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$",
		description=(
			"S3 bucket that holds one object per evaluation (`accuracy/<run_id>.json`) and, for the two-function "
			"deployment, the staged ground-truth files (`ground-truth/<run_id>/`). Unset: nothing is stored there."
		),
	)
	evaluator_function_name: str | None = Field(
		default=None,
		pattern=r"^proxyloom-[a-z0-9-]{1,64}$",
		description="The evaluating function the staging function starts once the files are in S3.",
	)
	nrpzs_ground_truth_url: CleanUrlString = Field(default=NRPZS_GROUND_TRUTH_URL)
	ema_ground_truth_url: CleanUrlString = Field(default=EMA_GROUND_TRUTH_URL)
	max_download_bytes: int = Field(default=64 * 1024 * 1024, ge=1)
	download_timeout_seconds: float = Field(default=30.0, gt=0)
	retry_attempts: int = Field(default=3, ge=1, le=10)
	run_window_minutes: int = Field(default=15, ge=1)
	result_path: Path = Field(
		default=DEFAULT_RESULT_PATH,
		description=(
			"Append-only JSONL of emitted results, read by scripts/evidence.ts. "
			"Defaults to a Lambda-writable path; best-effort when it cannot be written."
		),
	)
	allow_loopback_http_for_tests: bool = Field(
		default=False,
		description="Test-only: permit an http:// URL on a loopback fixture server. Never set for a published run.",
	)

	@model_validator(mode="after")
	def _check_ground_truth_urls(self) -> Self:
		"""Official https on the allow-listed hosts and the default port only; loopback is a test-only exception."""
		if self.allow_loopback_http_for_tests and os.environ.get("AWS_LAMBDA_FUNCTION_NAME"):
			raise ValueError("allow_loopback_http_for_tests must never be enabled in Lambda")
		for name in ("nrpzs_ground_truth_url", "ema_ground_truth_url"):
			raw: Any = getattr(self, name)
			parts = urlsplit(str(raw))
			host = (parts.hostname or "").lower()
			if not host or parts.username is not None or parts.password is not None:
				raise ValueError(f"{name} must not carry userinfo")
			if "%" in parts.netloc or "xn--" in host or any(ord(character) > 127 for character in str(raw)):
				raise ValueError(f"{name} must use a plain ASCII host, not an encoded or international name")
			if self.allow_loopback_http_for_tests and host in _LOOPBACK_HOSTS:
				if parts.scheme not in ("http", "https"):
					raise ValueError(f"{name} must use http(s) on loopback")
				continue
			if parts.scheme != "https":
				raise ValueError(f"{name} must use https; set allow_loopback_http_for_tests for a loopback fixture")
			if parts.port not in (None, 443):
				raise ValueError(f"{name} must use the default https port 443")
			if not any(host == allowed or host.endswith("." + allowed) for allowed in _GROUND_TRUTH_HOSTS):
				raise ValueError(f"{name} host {host!r} is not an allow-listed ground-truth host")
		return self


@lru_cache(maxsize=1)
def get_settings() -> Settings:
	return Settings()
