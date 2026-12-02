"""Fixture excerpts of the real file formats and the hostile-row tables."""

from __future__ import annotations

import io
import json
import time
import tracemalloc
import xml.etree.ElementTree as ET
import zipfile
from pathlib import Path
from typing import Any, cast

import pytest
from pydantic import TypeAdapter

from proxyloom_accuracy_eval import ema, nrpzs
from proxyloom_accuracy_eval.nrpzs import GroundTruthFormatError, ParseStats
from proxyloom_contracts.medicine import MedicineRecord, make_medicine_natural_key
from proxyloom_contracts.types import PlaceOfCareId, make_provider_natural_key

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
		"nrpzs:22161872:P1",
	]
	assert (stats.rows, stats.rejected) == (5, 0)


def test_ema_fixture_parses_the_header_at_row_nine() -> None:
	stats = ParseStats()
	with (TABLE_DIR / "fixtures" / "ema-medicines.xlsx").open("rb") as stream:
		rows = list(ema.parse_ema_xlsx(stream, stats))
	assert [ema.natural_key(row) for row in rows] == [
		"ema:EMEA/H/C/001038",
		"ema:EMEA/H/C/006327",
		"ema:EMEA/H/C/000743",
		"ema:EMEA/H/C/000232",
		"ema:EMEA/H/C/009999",
	]
	assert rows[0][ema.DATE_COLUMN] == "02/08/2009"
	assert ema.DATE_COLUMN not in rows[-1]
	assert (stats.rows, stats.rejected) == (5, 0)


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


_PLACE_ADAPTER = TypeAdapter(PlaceOfCareId)
_MAIN_NS = "http://schemas.openxmlformats.org/spreadsheetml/2006/main"
_REL_NS = "http://schemas.openxmlformats.org/package/2006/relationships"


def test_truth_keys_use_the_contract_helpers_and_place_ids_match_exactly() -> None:
	row = {nrpzs.ICO_COLUMN: "22161872", nrpzs.PLACE_COLUMN: "P1"}
	assert nrpzs.natural_key(row) == make_provider_natural_key("22161872", "P1") == "nrpzs:22161872:P1"
	assert ema.natural_key({ema.PRODUCT_NUMBER_COLUMN: "EMEA/H/C/001038"}) == make_medicine_natural_key(
		"EMEA/H/C/001038"
	)
	for place in ("P1", "000000", "1111111111111111", "a" * 64, "a_b-C-Z"):
		_PLACE_ADAPTER.validate_python(place)
		payload = nrpzs_header() + f'"22161872","{place}","Name","Type","City","12345","District","Region"\r\n'
		assert len(list(nrpzs.parse_nrpzs_csv(io.BytesIO(payload.encode("utf-8")), ParseStats()))) == 1, place
	for place in ("", "P 1", "Příbram", "a" * 65, "P.1"):
		with pytest.raises(ValueError):
			_PLACE_ADAPTER.validate_python(place)
		payload = nrpzs_header() + f'"22161872","{place}","Name","Type","City","12345","District","Region"\r\n'
		assert not list(nrpzs.parse_nrpzs_csv(io.BytesIO(payload.encode("utf-8")), ParseStats())), place


def nrpzs_header() -> str:
	return ",".join(f'"{name}"' for name in nrpzs.REQUIRED_COLUMNS) + "\r\n"


def ema_cell(column: str, row: int, value: str) -> str:
	return f'<c r="{column}{row}" t="inlineStr"><is><t>{value}</t></is></c>'


def ema_header_row(row: int) -> str:
	cells = {
		"A": ema.NAME_COLUMN,
		"B": ema.PRODUCT_NUMBER_COLUMN,
		"C": ema.STATUS_COLUMN,
		"G": ema.INN_COLUMN,
		"Z": ema.HOLDER_COLUMN,
		"AF": ema.DATE_COLUMN,
	}
	return f'<row r="{row}">' + "".join(ema_cell(column, row, value) for column, value in cells.items()) + "</row>"


def ema_data_row(row: int, product_number: str) -> str:
	cells = {
		"A": "Name",
		"B": product_number,
		"C": "Authorised",
		"G": "substance",
		"Z": "Holder",
	}
	return f'<row r="{row}">' + "".join(ema_cell(column, row, value) for column, value in cells.items()) + "</row>"


def generated_workbook(sheets: list[tuple[str, str]]) -> bytes:
	"""Build a small XLSX in memory; `sheets` is (name, inner sheetData XML), Medicine resolved by relationship."""
	book_sheets = "".join(
		f'<sheet name="{name}" sheetId="{index}" r:id="rId{index}"/>'
		for index, (name, _body) in enumerate(sheets, start=1)
	)
	book = (
		f'<workbook xmlns="{_MAIN_NS}" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">'
		f"<sheets>{book_sheets}</sheets></workbook>"
	)
	relations = "".join(
		f'<Relationship Id="rId{index}" Type="http://schemas.openxmlformats.org/officeDocument/2006/'
		f'relationships/worksheet" Target="worksheets/sheet{index}.xml"/>'
		for index in range(1, len(sheets) + 1)
	)
	rels = f'<Relationships xmlns="{_REL_NS}">{relations}</Relationships>'
	output = io.BytesIO()
	with zipfile.ZipFile(output, "w", zipfile.ZIP_DEFLATED) as archive:
		archive.writestr("xl/workbook.xml", book)
		archive.writestr("xl/_rels/workbook.xml.rels", rels)
		for index, (_name, body) in enumerate(sheets, start=1):
			archive.writestr(
				f"xl/worksheets/sheet{index}.xml",
				f'<worksheet xmlns="{_MAIN_NS}"><sheetData>{body}</sheetData></worksheet>',
			)
	return output.getvalue()


def test_medicine_sheet_is_resolved_by_name_and_relationship() -> None:
	header = ema_header_row(9)
	cover = '<row r="1">' + ema_cell("A", 1, "Cover page, not a report") + "</row>"
	data = ema_data_row(10, "EMEA/H/C/001038")
	payload = generated_workbook([("Cover", cover), ("Medicine", header + data)])
	stats = ParseStats()
	assert [ema.natural_key(row) for row in ema.parse_ema_xlsx(io.BytesIO(payload), stats)] == ["ema:EMEA/H/C/001038"]
	assert (stats.rows, stats.rejected) == (1, 0)


def test_optional_authorisation_date_compares_as_absent_on_both_sides() -> None:
	record = MedicineRecord(
		product_number="EMEA/H/C/009999",
		name="Refused medicine",
		active_substance="novel substance",
		authorisation_status="refused",
		marketing_authorisation_holder="Novartis Europharm Limited",
		epar_url="https://www.ema.europa.eu/en/medicines/human/EPAR/refused-medicine",
		acknowledgement={
			"source": "ema",
			"licence": "EMA legal notice",
			"notice_url": "https://www.ema.europa.eu/en/about-us/legal-notice",
			"credited_to": "European Medicines Agency",
		},
	)
	assert record.authorised_on is None
	from proxyloom_accuracy_eval.normalization import calendar_date, equals

	assert equals(calendar_date(None), calendar_date(""))
	assert equals(calendar_date(None), calendar_date(None))
	assert not equals(calendar_date(None), calendar_date("2009-08-02"))


def test_large_sheet_does_not_retain_rows_and_uses_bounded_memory(
	monkeypatch: pytest.MonkeyPatch,
) -> None:
	real_iterparse = ET.iterparse
	worksheet_roots: list[Any] = []

	def spy(source: Any, events: Any) -> Any:
		for event, element in real_iterparse(source, events):
			if event == "start" and element.tag.endswith("}worksheet"):
				worksheet_roots.append(element)
			yield event, element

	monkeypatch.setattr(ET, "iterparse", spy)
	header = ema_header_row(9)
	rows = "".join(ema_data_row(index + 10, f"EMEA/H/C/{index + 1:06d}") for index in range(20_000))
	payload = generated_workbook([("Medicine", header + rows)])
	tracemalloc.start()
	stats = ParseStats()
	parsed = sum(1 for _ in ema.parse_ema_xlsx(io.BytesIO(payload), stats))
	_peak = tracemalloc.get_traced_memory()[1]
	tracemalloc.stop()
	assert (stats.rows, parsed) == (20_000, 20_000)
	assert worksheet_roots
	row_tag = f"{{{_MAIN_NS}}}row"
	assert sum(len(list(root.iter(row_tag))) for root in worksheet_roots) == 0
	# With no row retention the parse peak stays under 1 MiB even for 20,000 rows; retaining the empty
	# elements uses about 2 MiB and is what this assertion catches.
	assert _peak < 1024 * 1024
