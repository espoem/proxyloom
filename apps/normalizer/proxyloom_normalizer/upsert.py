"""Content-hash upsert logic for normalized provider records."""

from __future__ import annotations

import hashlib
import json
from dataclasses import dataclass

from proxyloom_contracts.provider import ProviderRecord
from proxyloom_contracts.types import make_provider_natural_key
from proxyloom_normalizer.db import connect, ensure_schema
from proxyloom_normalizer.settings import Settings


@dataclass(frozen=True)
class UpsertResult:
	natural_key: str
	version: int
	content_hash: str
	changed: bool


def compute_content_hash(record: ProviderRecord) -> str:
	canonical = json.dumps(record.model_dump(mode="json"), sort_keys=True, separators=(",", ":"))
	return "sha256:" + hashlib.sha256(canonical.encode("utf-8")).hexdigest()


def upsert_provider(settings: Settings, record: ProviderRecord) -> UpsertResult:
	natural_key = make_provider_natural_key(record.ico, record.place_of_care_id)
	content_hash = compute_content_hash(record)
	conn = connect(settings)
	try:
		ensure_schema(conn)
		with conn.cursor() as cur:
			cur.execute(
				"SELECT current_content_hash, current_version FROM providers WHERE natural_key = %s FOR UPDATE",
				(natural_key,),
			)
			row = cur.fetchone()
			if row is not None and row[0] == content_hash:
				return UpsertResult(
					natural_key=natural_key, version=int(row[1]), content_hash=content_hash, changed=False
				)

			cur.execute(
				"SELECT COALESCE(MAX(version), 0) FROM provider_versions WHERE natural_key = %s",
				(natural_key,),
			)
			max_version = int(cur.fetchone()[0])
			new_version = max_version + 1

			provider_json = json.dumps(record.model_dump(mode="json"))
			cur.execute(
				"INSERT INTO provider_versions "
				"(natural_key, version, content_hash, provider_json) "
				"VALUES (%s, %s, %s, %s)",
				(natural_key, new_version, content_hash, provider_json),
			)
			cur.execute(
				"INSERT INTO providers (natural_key, ico, place_of_care_id, "
				"current_version, current_content_hash, provider_json, updated_at) "
				"VALUES (%s, %s, %s, %s, %s, %s, now()) "
				"ON CONFLICT (natural_key) DO UPDATE SET "
				"current_version = EXCLUDED.current_version, "
				"current_content_hash = EXCLUDED.current_content_hash, "
				"provider_json = EXCLUDED.provider_json, "
				"updated_at = now()",
				(natural_key, record.ico, record.place_of_care_id, new_version, content_hash, provider_json),
			)
		conn.commit()
		return UpsertResult(natural_key=natural_key, version=new_version, content_hash=content_hash, changed=True)
	finally:
		conn.close()
