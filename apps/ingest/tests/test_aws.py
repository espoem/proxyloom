"""Client reuse and token caching in the AWS helpers."""

from __future__ import annotations

from unittest.mock import MagicMock

import boto3  # type: ignore[import-untyped]
import pytest

from proxyloom_ingest import aws
from proxyloom_ingest.settings import Settings


@pytest.fixture(autouse=True)
def clean_caches() -> None:
	aws._token_cache.clear()
	aws._client.cache_clear()


def _settings(**overrides: object) -> Settings:
	return Settings(ingest_token=None, token_cache_ttl_seconds=60, **overrides)  # type: ignore[arg-type]


def _ssm(monkeypatch: pytest.MonkeyPatch, value: str = "from-ssm") -> MagicMock:
	ssm = MagicMock()
	ssm.get_parameter.return_value = {"Parameter": {"Value": value}}
	monkeypatch.setattr(aws, "ssm_client", lambda _s: ssm)
	return ssm


@pytest.mark.parametrize("stored", ["abc123\n", "abc123\r\n", " abc123\n\n"])
def test_token_stored_with_a_trailing_newline_is_trimmed(monkeypatch: pytest.MonkeyPatch, stored: str) -> None:
	_ssm(monkeypatch, stored)
	assert aws.fetch_ingest_token(_settings(), clock=lambda: 0.0) == "abc123"


def test_token_is_fetched_once_within_the_ttl(monkeypatch: pytest.MonkeyPatch) -> None:
	ssm = _ssm(monkeypatch)
	settings = _settings()
	assert aws.fetch_ingest_token(settings, clock=lambda: 0.0) == "from-ssm"
	assert aws.fetch_ingest_token(settings, clock=lambda: 59.9) == "from-ssm"
	assert ssm.get_parameter.call_count == 1


def test_token_is_refreshed_after_the_ttl(monkeypatch: pytest.MonkeyPatch) -> None:
	ssm = _ssm(monkeypatch)
	settings = _settings()
	aws.fetch_ingest_token(settings, clock=lambda: 0.0)
	ssm.get_parameter.return_value = {"Parameter": {"Value": "rotated"}}
	assert aws.fetch_ingest_token(settings, clock=lambda: 60.0) == "rotated"
	assert ssm.get_parameter.call_count == 2


def test_failed_refresh_does_not_serve_the_expired_token(monkeypatch: pytest.MonkeyPatch) -> None:
	ssm = _ssm(monkeypatch)
	settings = _settings()
	aws.fetch_ingest_token(settings, clock=lambda: 0.0)
	ssm.get_parameter.side_effect = RuntimeError("throttled")
	with pytest.raises(RuntimeError, match="throttled"):
		aws.fetch_ingest_token(settings, clock=lambda: 61.0)


def test_env_override_never_calls_ssm(monkeypatch: pytest.MonkeyPatch) -> None:
	ssm = _ssm(monkeypatch)
	assert aws.fetch_ingest_token(Settings(ingest_token="direct")) == "direct"
	ssm.get_parameter.assert_not_called()


def test_clients_are_created_once_per_target(monkeypatch: pytest.MonkeyPatch) -> None:
	created = MagicMock(side_effect=lambda service, **_kw: object())
	monkeypatch.setattr(boto3, "client", created)
	settings = _settings()
	assert aws.s3_client(settings) is aws.s3_client(settings)
	assert aws.events_client(settings) is aws.events_client(settings)
	assert aws.s3_client(settings) is not aws.events_client(settings)
	assert created.call_count == 2
