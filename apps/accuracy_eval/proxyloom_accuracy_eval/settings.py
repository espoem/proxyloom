"""Runtime configuration for accuracy-eval. The ground-truth URLs and limits are pinned here (issue 11)."""

from functools import lru_cache
from pathlib import Path
from typing import Self

from pydantic import AnyUrl, Field, PostgresDsn, model_validator
from pydantic_settings import BaseSettings, SettingsConfigDict

NRPZS_GROUND_TRUTH_URL = (
	"https://datanzis.uzis.gov.cz/data/NR-01-NRPZS/NR-01-06/"
	"Otevrena-data-NR-01-06-nrpzs-mista-poskytovani-zdravotnich-sluzeb.csv"
)
EMA_GROUND_TRUTH_URL = "https://www.ema.europa.eu/en/documents/report/medicines-output-medicines-report_en.xlsx"
# Only these official hosts (and their subdomains) may be fetched and have their identity published.
_GROUND_TRUTH_HOSTS = ("uzis.gov.cz", "ema.europa.eu")
_LOOPBACK_HOSTS = {"127.0.0.1", "localhost", "::1", "[::1]"}


class Settings(BaseSettings):
	model_config = SettingsConfigDict(env_prefix="", case_sensitive=False)

	aws_endpoint_url: str | None = Field(default=None)
	aws_region: str = Field(default="eu-north-1")
	event_bus_name: str = Field(default="default")
	database_url: PostgresDsn = Field(
		default=PostgresDsn("postgresql://proxyloom:proxyloom@localhost:5432/proxyloom"),
		description="Postgres holding the normalized provider and medicine state.",
	)
	nrpzs_ground_truth_url: AnyUrl = Field(default=AnyUrl(NRPZS_GROUND_TRUTH_URL))
	ema_ground_truth_url: AnyUrl = Field(default=AnyUrl(EMA_GROUND_TRUTH_URL))
	max_download_bytes: int = Field(default=64 * 1024 * 1024, ge=1)
	download_timeout_seconds: float = Field(default=30.0, gt=0)
	retry_attempts: int = Field(default=3, ge=1, le=10)
	run_window_minutes: int = Field(default=15, ge=1)
	result_path: Path = Field(
		default=Path("/tmp/accuracy-eval/accuracy.evaluated.v1.jsonl"),
		description=(
			"Append-only JSONL of emitted results, read by scripts/render_accuracy_table.py. "
			"Defaults to a Lambda-writable path; best-effort when it cannot be written."
		),
	)
	allow_loopback_http_for_tests: bool = Field(
		default=False,
		description="Test-only: permit an http:// URL on a loopback fixture server. Never set for a published run.",
	)

	@model_validator(mode="after")
	def _check_ground_truth_urls(self) -> Self:
		"""Refine AnyUrl: https on official hosts, or explicit test-only http on loopback."""
		for name in ("nrpzs_ground_truth_url", "ema_ground_truth_url"):
			url = getattr(self, name)
			host = (url.host or "").lower()
			if self.allow_loopback_http_for_tests and host in _LOOPBACK_HOSTS:
				if url.scheme not in ("http", "https"):
					raise ValueError(f"{name} must use http(s) on loopback")
				continue
			if url.scheme != "https":
				raise ValueError(f"{name} must use https; set allow_loopback_http_for_tests for a loopback fixture")
			if not any(host == allowed or host.endswith("." + allowed) for allowed in _GROUND_TRUTH_HOSTS):
				raise ValueError(f"{name} host {host!r} is not an allow-listed ground-truth host")
		return self


@lru_cache(maxsize=1)
def get_settings() -> Settings:
	return Settings()
