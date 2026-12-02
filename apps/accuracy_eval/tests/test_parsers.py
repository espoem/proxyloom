"""Fixture excerpts of the real file formats and the hostile-row tables."""

from __future__ import annotations

import io
import json
import time
from pathlib import Path
from typing import Any, cast

import pytest

from proxyloom_accuracy_eval import ema, nrpzs
from proxyloom_accuracy_eval.nrpzs import GroundTruthFormatError, ParseStats

TABLE_DIR = Path(__file__).parent


def read_csv_cases() -> list[dict[str, Any]]:
	table = json.loads((TABLE_DIR / "hostile_nrpzs_rows.json").read_text(encoding="utf-8"))
	header = ",".join(f'"{name}"' for name in table["header"]) + "\r\n"
	for case in table["cases"]:
		case["csv"] = header + case["row"] + "\r\n"
	return cast("list[dict[str, Any]]", table["cases"])


CSV_CASES = read_csv_cases()
EMA_CASES = json.loads((TABLE_DIR / "hostile_ema_rows.json").read_text(encoding="utf-8"))["cases"]


@pytest.mark.parametrize("case", CSV_CASES, ids=lambda case: case["name"])
def test_nrpzs_hostile_rows(case: dict[str, Any]) -> None:
	stats = ParseStats()
	rows = list(nrpzs.parse_nrpzs_csv(io.BytesIO(case["csv"].encode("utf-8")), stats))
	assert bool(rows) is case["accepted"], case["reason"]
	assert stats.rows == 1
	assert stats.rejected == (0 if case["accepted"] else 1)


@pytest.mark.parametrize("case", EMA_CASES, ids=lambda case: case["name"])
def test_ema_hostile_rows(case: dict[str, Any]) -> None:
	row = {key: value for key, value in case["row"].items() if value is not None}
	assert ema.is_valid_row(row) is case["accepted"]


def test_nrpzs_fixture_is_the_real_header_and_two_rows() -> None:
	payload = (TABLE_DIR / "fixtures" / "nrpzs-places.csv").read_bytes()
	assert b"\r\n" in payload
	stats = ParseStats()
	rows = list(nrpzs.parse_nrpzs_csv(io.BytesIO(payload), stats))
	assert [nrpzs.natural_key(row) for row in rows] == [
		"nrpzs:22161872:263864",
		"nrpzs:00849197:140538",
		"nrpzs:00830577:151331",
		"nrpzs:00666262:167225",
	]
	assert (stats.rows, stats.rejected) == (4, 0)


def test_ema_fixture_parses_the_header_at_row_nine() -> None:
	stats = ParseStats()
	with (TABLE_DIR / "fixtures" / "ema-medicines.xlsx").open("rb") as stream:
		rows = list(ema.parse_ema_xlsx(stream, stats))
	assert [ema.natural_key(row) for row in rows] == [
		"ema:EMEA/H/C/001038",
		"ema:EMEA/H/C/006327",
		"ema:EMEA/H/C/000743",
		"ema:EMEA/H/C/000232",
	]
	assert rows[0][ema.DATE_COLUMN] == "02/08/2009"
	assert (stats.rows, stats.rejected) == (4, 0)


def test_nrpzs_parser_refuses_a_missing_header() -> None:
	with pytest.raises(GroundTruthFormatError, match="missing NRPZS columns"):
		list(nrpzs.parse_nrpzs_csv(io.BytesIO(b'"ICO","name"\r\n1,"x"\r\n'), ParseStats()))


@pytest.mark.parametrize("value", ["x" * 50_000, "9" * 50_000])
def test_untrusted_row_scanners_finish_under_200_ms(value: str) -> None:
	header = ",".join(f'"{name}"' for name in nrpzs.REQUIRED_COLUMNS) + "\r\n"
	started = time.perf_counter()
	list(nrpzs.parse_nrpzs_csv(io.BytesIO((header + value + "\r\n").encode("utf-8")), ParseStats()))
	assert time.perf_counter() - started < 0.2
	started = time.perf_counter()
	ema.is_valid_row({ema.PRODUCT_NUMBER_COLUMN: value})
	assert time.perf_counter() - started < 0.2


def test_both_parsers_share_one_format_error_and_control_pattern() -> None:
	from proxyloom_accuracy_eval.ground_truth_format import CONTROL, GroundTruthFormatError

	assert ema.GroundTruthFormatError is nrpzs.GroundTruthFormatError is GroundTruthFormatError
	assert ema.CONTROL is nrpzs.CONTROL is CONTROL


@pytest.mark.parametrize("delimiter", [";", ""])
def test_wrong_delimiter_has_a_clear_error(delimiter: str) -> None:
	columns = '"' + ('";"'.join(nrpzs.REQUIRED_COLUMNS) if delimiter == ";" else nrpzs.REQUIRED_COLUMNS[0]) + '"'
	with pytest.raises(GroundTruthFormatError, match=r"delimiter|one column"):
		list(nrpzs.parse_nrpzs_csv(io.BytesIO((columns + "\r\n").encode("utf-8")), ParseStats()))
