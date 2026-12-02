"""Streaming parser for the official EMA medicines XLSX report.

The report is a ZIP of XML: this reads ``sharedStrings.xml`` and then walks rows of ``sheet1.xml`` with
``ElementTree.iterparse``, clearing each row as it is consumed. The header is row 9 in the current report, but the
parser finds the row containing the product-number heading instead of hard-coding that position.
"""

from __future__ import annotations

import re
import xml.etree.ElementTree as ET
import zipfile
from collections.abc import Iterator
from typing import IO

from proxyloom_accuracy_eval.ground_truth_format import (
	CONTROL as CONTROL,
)
from proxyloom_accuracy_eval.ground_truth_format import (
	GroundTruthFormatError as GroundTruthFormatError,
)
from proxyloom_accuracy_eval.ground_truth_format import (
	ParseStats as ParseStats,
)

PRODUCT_NUMBER_COLUMN = "EMA product number"
NAME_COLUMN = "Name of medicine"
INN_COLUMN = "International non-proprietary name (INN) / common name"
STATUS_COLUMN = "Medicine status"
DATE_COLUMN = "Marketing authorisation date"
HOLDER_COLUMN = "Marketing authorisation developer / applicant / holder"
ATC_COLUMN = "ATC code (human)"
THERAPEUTIC_AREA_COLUMN = "Therapeutic area (MeSH)"
REQUIRED_COLUMNS: tuple[str, ...] = (
	PRODUCT_NUMBER_COLUMN,
	NAME_COLUMN,
	INN_COLUMN,
	STATUS_COLUMN,
	DATE_COLUMN,
	HOLDER_COLUMN,
)
_PRODUCT_NUMBER = re.compile(r"EMEA/H/C/[0-9]{6}")
_SHEET = "xl/worksheets/sheet1.xml"
_STRINGS = "xl/sharedStrings.xml"


def natural_key(row: dict[str, str]) -> str:
	return f"ema:{row[PRODUCT_NUMBER_COLUMN]}"


def _column_index(reference: str) -> int:
	index = 0
	for character in reference:
		if not character.isalpha():
			break
		index = index * 26 + ord(character.upper()) - ord("A") + 1
	return index - 1


def _shared_strings(workbook: zipfile.ZipFile) -> list[str]:
	if _STRINGS not in workbook.namelist():
		return []
	strings: list[str] = []
	with workbook.open(_STRINGS) as source:
		for _event, element in ET.iterparse(source, events=("end",)):
			if element.tag.endswith("}si"):
				strings.append("".join(node.text or "" for node in element.iter() if node.tag.endswith("}t")))
				element.clear()
	return strings


def _row_cells(row: ET.Element, strings: list[str]) -> dict[int, str]:
	cells: dict[int, str] = {}
	for cell in row:
		if not cell.tag.endswith("}c"):
			continue
		value_node = cell.find("{http://schemas.openxmlformats.org/spreadsheetml/2006/main}v")
		inline = cell.find("{http://schemas.openxmlformats.org/spreadsheetml/2006/main}is")
		if inline is not None:
			value = "".join(node.text or "" for node in inline.iter() if node.tag.endswith("}t"))
		elif value_node is not None and value_node.text is not None:
			value = strings[int(value_node.text)] if cell.get("t") == "s" else value_node.text
		else:
			continue
		cells[_column_index(cell.get("r", ""))] = value
	return cells


def is_valid_row(row: dict[str, str]) -> bool:
	"""Check the shape of one parsed EMA row; a hostile row is counted, never compared."""
	product_number = row.get(PRODUCT_NUMBER_COLUMN, "")
	return bool(
		_PRODUCT_NUMBER.fullmatch(product_number)
		and product_number.removeprefix("EMEA/H/C/") != "000000"
		and all(column in row for column in REQUIRED_COLUMNS)
		and not any(CONTROL.search(value) for value in row.values())
	)


def parse_ema_xlsx(stream: IO[bytes], stats: ParseStats) -> Iterator[dict[str, str]]:
	"""Yield valid medicine rows, counting every row seen and rejected in ``stats``."""
	stream.seek(0)
	with zipfile.ZipFile(stream) as workbook:
		if _SHEET not in workbook.namelist():
			raise GroundTruthFormatError(f"workbook has no {_SHEET}")
		strings = _shared_strings(workbook)
		header: dict[int, str] = {}
		with workbook.open(_SHEET) as sheet:
			for _event, element in ET.iterparse(sheet, events=("end",)):
				if not element.tag.endswith("}row"):
					continue
				cells = _row_cells(element, strings)
				element.clear()
				if not header:
					if PRODUCT_NUMBER_COLUMN in cells.values():
						header = {index: name for index, name in cells.items()}
					continue
				stats.rows += 1
				row = {name: cells[index] for index, name in header.items() if index in cells}
				if not is_valid_row(row):
					stats.rejected += 1
					continue
				yield row
		if not header:
			raise GroundTruthFormatError("workbook has no EMA product number header")
