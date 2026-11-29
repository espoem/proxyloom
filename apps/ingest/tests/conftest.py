"""Shared fixtures for ingest tests."""

from __future__ import annotations

from collections.abc import Iterator

import pytest
from fastapi.testclient import TestClient

from proxyloom_ingest import main
from proxyloom_ingest import settings as settings_module
from proxyloom_ingest.settings import Settings


@pytest.fixture(autouse=True)
def configure_settings(monkeypatch: pytest.MonkeyPatch) -> Iterator[None]:
	settings = Settings(
		ingest_token="secret-token",
		rate_limit_per_minute=1000,
		aws_endpoint_url=None,
	)
	monkeypatch.setattr(settings_module, "get_settings", lambda: settings)
	monkeypatch.setattr(main, "settings", settings)
	monkeypatch.setattr(main, "fetch_ingest_token", lambda _s: "secret-token")
	# Reset rate limiter buckets.
	main._rate_buckets.clear()
	yield


@pytest.fixture
def client() -> TestClient:
	from proxyloom_ingest.main import app

	return TestClient(app)
