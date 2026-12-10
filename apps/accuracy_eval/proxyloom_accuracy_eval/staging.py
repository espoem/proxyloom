"""Carry the ground-truth files from the function that reaches the internet to the one that reaches the database.

The database sits in isolated subnets with no NAT gateway, so the function that reads it cannot download the official
files. A function outside the VPC downloads them, writes them to the raw bucket under `ground-truth/<run_id>/` and
starts the evaluating function with a description of each file. The evaluating function reads them back through the S3
gateway endpoint. The description carries the official URL, the retrieval time and the digest, so the event still names
the file the metrics were computed against, not an S3 object (ADR 0013).
"""

from __future__ import annotations

import hashlib
import tempfile
from typing import Any, Final, Literal

from pydantic import BaseModel, ConfigDict, Field

from proxyloom_accuracy_eval.ground_truth import (
	CSV_CONTENT_TYPE,
	MEMORY_LIMIT_BYTES,
	XLSX_CONTENT_TYPE,
	DownloadedFile,
	GroundTruthError,
	download,
)
from proxyloom_accuracy_eval.settings import Settings
from proxyloom_contracts.accuracy import Count, Rfc3339DateTime, RunId, Sha256Digest

STAGING_PREFIX: Final = "ground-truth"
CHUNK_BYTES: Final = 64 * 1024
SourceName = Literal["nrpzs", "ema"]
SOURCES: Final[tuple[tuple[SourceName, str], ...]] = (("nrpzs", CSV_CONTENT_TYPE), ("ema", XLSX_CONTENT_TYPE))


class StagedFile(BaseModel):
	"""One ground-truth file in S3, and what the evaluation needs to say about it."""

	model_config = ConfigDict(frozen=True, extra="forbid")

	source: SourceName
	key: str = Field(pattern=r"^ground-truth/[a-z0-9][a-z0-9-]{0,62}/(nrpzs|ema)$")
	url: str = Field(min_length=1, max_length=2048)
	content_type: str
	sha256: Sha256Digest
	size_bytes: Count
	retrieved_at: Rfc3339DateTime


def staging_key(run_id: RunId, source: str) -> str:
	return f"{STAGING_PREFIX}/{run_id}/{source}"


def stage_ground_truth(
	settings: Settings, s3: Any, bucket: str, run_id: RunId, *, fetch: Any = download
) -> dict[str, StagedFile]:
	"""Download both official files and put them in S3. Each spool is closed whatever happens."""
	common = {
		"max_bytes": settings.max_download_bytes,
		"timeout_seconds": settings.download_timeout_seconds,
		"attempts": settings.retry_attempts,
	}
	urls = {"nrpzs": settings.nrpzs_ground_truth_url, "ema": settings.ema_ground_truth_url}
	staged: dict[str, StagedFile] = {}
	for source, content_type in SOURCES:
		file: DownloadedFile = fetch(str(urls[source]), source=source, content_type=content_type, **common)
		try:
			key = staging_key(run_id, source)
			s3.upload_fileobj(file.stream, bucket, key, ExtraArgs={"ContentType": content_type})
			staged[source] = StagedFile(
				source=source,
				key=key,
				url=file.url,
				content_type=content_type,
				sha256=file.sha256,
				size_bytes=file.size_bytes,
				retrieved_at=file.retrieved_at,
			)
		finally:
			file.stream.close()
	return staged


def staged_fetch(s3: Any, bucket: str, staged: dict[str, StagedFile]) -> Any:
	"""A `fetch` for `evaluate` that reads the staged object instead of the internet, and checks its digest."""

	def fetch(url: str, *, source: str, content_type: str, **_limits: Any) -> DownloadedFile:
		entry = staged.get(source)
		if entry is None or entry.url != url or entry.content_type != content_type:
			raise GroundTruthError(f"no staged {source} file for the configured URL")
		spool = tempfile.SpooledTemporaryFile(max_size=MEMORY_LIMIT_BYTES, mode="w+b")  # noqa: SIM115
		try:
			body = s3.get_object(Bucket=bucket, Key=entry.key)["Body"]
			digest = hashlib.sha256()
			total = 0
			for chunk in body.iter_chunks(chunk_size=CHUNK_BYTES):
				digest.update(chunk)
				total += len(chunk)
				spool.write(chunk)
			if "sha256:" + digest.hexdigest() != entry.sha256 or total != entry.size_bytes:
				raise GroundTruthError(f"the staged {source} file is not the file that was downloaded")
		except BaseException:
			spool.close()
			raise
		spool.seek(0)
		return DownloadedFile(
			source=source,
			url=entry.url,
			content_type=entry.content_type,
			size_bytes=entry.size_bytes,
			sha256=entry.sha256,
			retrieved_at=entry.retrieved_at,
			stream=spool,
		)

	return fetch
