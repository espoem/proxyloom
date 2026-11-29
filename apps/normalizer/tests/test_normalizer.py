"""Unit tests for the normalizer."""

from __future__ import annotations

import json
from typing import Any
from unittest.mock import MagicMock

import pytest

from proxyloom_contracts.provider import ProviderRecord
from proxyloom_normalizer import handler, upsert


def _record() -> dict[str, Any]:
	return {
		"ico": "27082512",
		"place_of_care_id": "P1",
		"name": "Nemocnice",
		"provider_type": "nemocnice",
		"specialties": ["interní"],
		"address": {
			"region": "Hlavní město Praha",
			"district": "Praha",
			"municipality": "Praha",
			"postal_code": "15000",
		},
	}


def test_content_hash_stable() -> None:
	record = ProviderRecord.model_validate(_record())
	h1 = upsert.compute_content_hash(record)
	h2 = upsert.compute_content_hash(record)
	assert h1 == h2
	assert h1.startswith("sha256:")


def test_content_hash_changes_with_content() -> None:
	r1 = ProviderRecord.model_validate(_record())
	r2 = ProviderRecord.model_validate({**_record(), "name": "Jiné"})
	assert upsert.compute_content_hash(r1) != upsert.compute_content_hash(r2)


def test_handler_partial_batch_failure(monkeypatch: pytest.MonkeyPatch) -> None:
	# First message succeeds, second fails.
	msg1 = {
		"messageId": "m1",
		"body": json.dumps({"detail": {"data": _record()}}),
	}
	msg2 = {"messageId": "m2", "body": "{not json"}

	class FakeResult:
		changed = True
		natural_key = "nrpzs:27082512:P1"
		version = 1
		content_hash = "sha256:" + "0" * 64

	monkeypatch.setattr(handler, "upsert_provider", lambda _s, _r: FakeResult())
	monkeypatch.setattr(handler, "_emit_upserted", lambda _r, _rec: None)

	result = handler.handler({"Records": [msg1, msg2]}, None)
	assert result["batchItemFailures"] == [{"itemIdentifier": "m2"}]


def test_handler_no_op_does_not_emit(monkeypatch: pytest.MonkeyPatch) -> None:
	msg = {"messageId": "m1", "body": json.dumps({"detail": {"data": _record()}})}

	class FakeResult:
		changed = False
		natural_key = "nrpzs:27082512:P1"
		version = 1
		content_hash = "sha256:" + "0" * 64

	emit = MagicMock()
	monkeypatch.setattr(handler, "upsert_provider", lambda _s, _r: FakeResult())
	monkeypatch.setattr(handler, "_emit_upserted", emit)

	handler.handler({"Records": [msg]}, None)
	emit.assert_not_called()
