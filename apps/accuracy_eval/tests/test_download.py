"""Bounded, checked downloads over loopback HTTP: content type, size cap, hash and stamina retry."""

from __future__ import annotations

import hashlib

import httpx
import pytest

from proxyloom_accuracy_eval.ground_truth import (
	CSV_CONTENT_TYPE,
	XLSX_CONTENT_TYPE,
	GroundTruthError,
	download,
)
from proxyloom_accuracy_eval.nrpzs import ParseStats, parse_nrpzs_csv

from .support import FIXTURES, Handler, ground_truth_server


def test_csv_download_is_hashed_and_parsable(origin: str) -> None:
	file = download(
		f"{origin}/nrpzs.csv",
		source="nrpzs",
		content_type=CSV_CONTENT_TYPE,
		max_bytes=1024 * 1024,
		timeout_seconds=5,
		attempts=1,
	)
	try:
		payload = (FIXTURES / "nrpzs-places.csv").read_bytes()
		assert file.size_bytes == len(payload)
		assert file.sha256 == "sha256:" + hashlib.sha256(payload).hexdigest()
		stats = ParseStats()
		assert len(list(parse_nrpzs_csv(file.stream, stats))) == 5
		assert stats.rejected == 0
	finally:
		file.stream.close()


def test_xlsx_download_checks_the_office_content_type(origin: str) -> None:
	file = download(
		f"{origin}/ema.xlsx",
		source="ema",
		content_type=XLSX_CONTENT_TYPE,
		max_bytes=1024 * 1024,
		timeout_seconds=5,
		attempts=1,
	)
	try:
		assert file.size_bytes == (FIXTURES / "ema-medicines.xlsx").stat().st_size
		assert file.content_type == XLSX_CONTENT_TYPE
	finally:
		file.stream.close()


@pytest.mark.parametrize("path", ["/not-found", "/forbidden"])
def test_permanent_4xx_is_requested_once(origin: str, path: str) -> None:
	with pytest.raises(httpx.HTTPStatusError):
		download(
			f"{origin}{path}",
			source="nrpzs",
			content_type=CSV_CONTENT_TYPE,
			max_bytes=1024 * 1024,
			timeout_seconds=5,
			attempts=3,
		)
	assert Handler.paths.count(path) == 1, Handler.paths


def test_redirect_is_refused_without_a_retry(origin: str) -> None:
	with pytest.raises(GroundTruthError, match="redirect refused"):
		download(
			f"{origin}/redirect",
			source="nrpzs",
			content_type=CSV_CONTENT_TYPE,
			max_bytes=1024 * 1024,
			timeout_seconds=5,
			attempts=3,
		)
	assert Handler.paths.count("/redirect") == 1
	assert Handler.paths.count("/nrpzs.csv") == 0, Handler.paths


@pytest.mark.parametrize("attempts", [1, 2])
def test_wrong_content_type_is_refused_without_a_retry(origin: str, attempts: int) -> None:
	with pytest.raises(GroundTruthError, match="unexpected content type"):
		download(
			f"{origin}/wrong-type",
			source="nrpzs",
			content_type=CSV_CONTENT_TYPE,
			max_bytes=1024 * 1024,
			timeout_seconds=5,
			attempts=attempts,
		)
	assert Handler.paths.count("/wrong-type") == 1, Handler.paths


def test_size_limit_is_enforced_while_streaming(origin: str) -> None:
	with pytest.raises(GroundTruthError, match="exceeds"):
		download(
			f"{origin}/nrpzs.csv",
			source="nrpzs",
			content_type=CSV_CONTENT_TYPE,
			max_bytes=10,
			timeout_seconds=5,
			attempts=1,
		)


def test_size_limit_is_enforced_without_a_content_length(origin: str) -> None:
	with pytest.raises(GroundTruthError, match="body exceeds"):
		download(
			f"{origin}/stream-no-length",
			source="nrpzs",
			content_type=CSV_CONTENT_TYPE,
			max_bytes=10,
			timeout_seconds=5,
			attempts=1,
		)
	assert Handler.paths.count("/stream-no-length") == 1, Handler.paths


def test_a_transient_503_is_retried(origin: str) -> None:
	file = download(
		f"{origin}/flaky",
		source="nrpzs",
		content_type=CSV_CONTENT_TYPE,
		max_bytes=1024 * 1024,
		timeout_seconds=5,
		attempts=2,
	)
	file.stream.close()


@pytest.fixture
def origin() -> object:
	with ground_truth_server() as url:
		yield url
