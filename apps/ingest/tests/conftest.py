"""Shared fixtures for ingest tests."""

from __future__ import annotations

from collections.abc import Iterator
from dataclasses import dataclass
from unittest.mock import MagicMock

import pytest
from fastapi.testclient import TestClient

from proxyloom_ingest import main
from proxyloom_ingest import settings as settings_module
from proxyloom_ingest.settings import Settings


@dataclass(frozen=True)
class FakeAws:
	s3: MagicMock
	events: MagicMock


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
	main._rate_buckets.clear()
	yield
	main._rate_buckets.clear()


@pytest.fixture
def aws(monkeypatch: pytest.MonkeyPatch) -> FakeAws:
	"""Stand-ins for S3 and EventBridge: boto3 is a third party and the pipeline seam test uses real floci."""
	s3 = MagicMock()
	events = MagicMock()
	events.put_events.return_value = {"FailedEntryCount": 0}
	monkeypatch.setattr(main, "s3_client", lambda _s: s3)
	monkeypatch.setattr(main, "events_client", lambda _s: events)
	return FakeAws(s3=s3, events=events)


@pytest.fixture
def client(aws: FakeAws) -> TestClient:
	return TestClient(main.app)
