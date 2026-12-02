"""Bounded-memory download of the official ground-truth files, with httpx and stamina.

The bytes are hashed as they arrive and spooled to disk above 1 MiB. Neither parser ever holds a whole 28 MB CSV
or the EMA workbook in memory. A wrong content type, an oversized body or a redirect is refused, not retried.
"""

from __future__ import annotations

import hashlib
import tempfile
from dataclasses import dataclass
from datetime import UTC, datetime
from typing import IO, Any, Final, Literal

import httpx
import stamina

CSV_CONTENT_TYPE: Final[Literal["text/csv"]] = "text/csv"
XLSX_CONTENT_TYPE: Final[Literal["application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"]] = (
	"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
)
MEMORY_LIMIT_BYTES = 1024 * 1024
CHUNK_BYTES = 64 * 1024


class GroundTruthError(RuntimeError):
	"""The retrieved file is not the expected official ground truth."""


class TransientStatusError(GroundTruthError):
	"""A 429 or 5xx response; the only HTTP status failure stamina is allowed to retry."""


@dataclass(frozen=True)
class DownloadedFile:
	source: str
	url: str
	content_type: str
	size_bytes: int
	sha256: str
	retrieved_at: datetime
	stream: IO[bytes]


def download(
	url: str,
	*,
	source: str,
	content_type: str,
	max_bytes: int,
	timeout_seconds: float,
	attempts: int,
) -> DownloadedFile:
	"""Fetch one pinned URL with a retry budget, checking the content type and the byte limit while streaming."""

	def fetch_once() -> DownloadedFile:
		# The caller owns and closes the returned stream, so it cannot be a `with` local here.
		spool = tempfile.SpooledTemporaryFile(max_size=MEMORY_LIMIT_BYTES, mode="w+b")  # noqa: SIM115
		retrieved_at = datetime.now(UTC)
		try:
			with (
				httpx.Client(timeout=timeout_seconds, follow_redirects=False, trust_env=False) as client,
				client.stream("GET", url) as response,
			):
				if response.is_redirect:
					raise GroundTruthError(f"redirect refused for {source} (status {response.status_code})")
				try:
					response.raise_for_status()
				except httpx.HTTPStatusError as error:
					status = error.response.status_code
					if status == 429 or 500 <= status < 600:
						raise TransientStatusError(str(error)) from error
					raise
				actual = response.headers.get("content-type", "").split(";", 1)[0].strip().lower()
				if actual != content_type:
					raise GroundTruthError(f"unexpected content type {actual!r} for {source}")
				declared = response.headers.get("content-length")
				if declared is not None and int(declared) > max_bytes:
					raise GroundTruthError(f"declared size {declared} exceeds the {max_bytes}-byte limit")
				digest = hashlib.sha256()
				total = 0
				for chunk in response.iter_bytes(chunk_size=CHUNK_BYTES):
					total += len(chunk)
					if total > max_bytes:
						raise GroundTruthError(f"body exceeds the {max_bytes}-byte limit")
					digest.update(chunk)
					spool.write(chunk)
		except BaseException:
			spool.close()
			raise
		spool.seek(0)
		return DownloadedFile(
			source=source,
			url=url,
			content_type=content_type,
			size_bytes=total,
			sha256="sha256:" + digest.hexdigest(),
			retrieved_at=retrieved_at,
			stream=spool,
		)

	retry: Any = stamina.retry(
		on=(httpx.TransportError, httpx.StreamError, TransientStatusError),
		attempts=attempts,
		timeout=None,
	)
	result: DownloadedFile = retry(fetch_once)()
	return result
