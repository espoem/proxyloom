"""Streaming parser for the official EMA medicines XLSX report.

The report is a ZIP of XML: this resolves the sheet named ``Medicine`` through ``xl/workbook.xml`` and its
relationship file, reads ``sharedStrings.xml``, then walks that worksheet with ``ElementTree.iterparse``. Each
row is removed from its parent as it is consumed, so the parsed root does not retain one empty element per row.
The header is row 9 in the current report, but the parser finds the row containing the product-number heading
instead of hard-coding that position.
"""

from __future__ import annotations

import posixpath
import xml.etree.ElementTree as ET
import zipfile
from collections.abc import Iterator
from typing import IO

from pydantic import TypeAdapter

from proxyloom_accuracy_eval.ground_truth_format import (
	CONTROL as CONTROL,
)
from proxyloom_accuracy_eval.ground_truth_format import (
	GroundTruthFormatError as GroundTruthFormatError,
)
from proxyloom_accuracy_eval.ground_truth_format import (
	ParseStats as ParseStats,
)
from proxyloom_contracts.medicine import ProductNumber, make_medicine_natural_key

PRODUCT_NUMBER_COLUMN = "EMA product number"
NAME_COLUMN = "Name of medicine"
INN_COLUMN = "International non-proprietary name (INN) / common name"
STATUS_COLUMN = "Medicine status"
DATE_COLUMN = "Marketing authorisation date"
HOLDER_COLUMN = "Marketing authorisation developer / applicant / holder"
ATC_COLUMN = "ATC code (human)"
THERAPEUTIC_AREA_COLUMN = "Therapeutic area (MeSH)"
# The marketing authorisation date is optional in MedicineRecord: a refused or withdrawn medicine may have none.
REQUIRED_COLUMNS: tuple[str, ...] = (
	PRODUCT_NUMBER_COLUMN,
	NAME_COLUMN,
	INN_COLUMN,
	STATUS_COLUMN,
	HOLDER_COLUMN,
)
_PRODUCT_NUMBER_ADAPTER = TypeAdapter(ProductNumber)
_WORKBOOK = "xl/workbook.xml"
_WORKBOOK_RELS = "xl/_rels/workbook.xml.rels"
_SHEET_NAME = "Medicine"
_MAIN_NS = "{http://schemas.openxmlformats.org/spreadsheetml/2006/main}"
_REL_NS = "{http://schemas.openxmlformats.org/package/2006/relationships}"
_OFFICE_REL_ID = "{http://schemas.openxmlformats.org/officeDocument/2006/relationships}id"
_STRINGS = "xl/sharedStrings.xml"


def natural_key(row: dict[str, str]) -> str:
	"""Build the same key the normalizer stores, using the contract helper."""
	return make_medicine_natural_key(row[PRODUCT_NUMBER_COLUMN])


def _column_index(reference: str) -> int:
	index = 0
	for character in reference:
		if not character.isalpha():
			break
		index = index * 26 + ord(character.upper()) - ord("A") + 1
	return index - 1


def _medicine_sheet(workbook: zipfile.ZipFile) -> str:
	"""Resolve the worksheet named ``Medicine`` from the workbook and its relationships, not by position."""
	names = workbook.namelist()
	for required in (_WORKBOOK, _WORKBOOK_RELS):
		if required not in names:
			raise GroundTruthFormatError(f"workbook has no {required}")
	book = ET.fromstring(workbook.read(_WORKBOOK))
	sheet_id: str | None = None
	for sheet in book.iter(f"{_MAIN_NS}sheet"):
		if sheet.get("name") == _SHEET_NAME:
			sheet_id = sheet.get(_OFFICE_REL_ID)
			break
	if sheet_id is None:
		raise GroundTruthFormatError(f"workbook has no sheet named {_SHEET_NAME!r}")
	rels = ET.fromstring(workbook.read(_WORKBOOK_RELS))
	for relation in rels.iter(f"{_REL_NS}Relationship"):
		if relation.get("Id") != sheet_id or not relation.get("Type", "").endswith("/worksheet"):
			continue
		target = relation.get("Target", "")
		path = target.lstrip("/") if target.startswith("/") else posixpath.normpath(posixpath.join("xl", target))
		if path not in names:
			raise GroundTruthFormatError(f"the {_SHEET_NAME!r} sheet target {path!r} is missing from the workbook")
		return path
	raise GroundTruthFormatError(f"workbook has no relationship for the {_SHEET_NAME!r} sheet")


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
		value_node = cell.find(f"{_MAIN_NS}v")
		inline = cell.find(f"{_MAIN_NS}is")
		if inline is not None:
			value = "".join(node.text or "" for node in inline.iter() if node.tag.endswith("}t"))
		elif value_node is not None and value_node.text is not None:
			value = strings[int(value_node.text)] if cell.get("t") == "s" else value_node.text
		else:
			continue
		cells[_column_index(cell.get("r", ""))] = value
	return cells


def is_valid_row(row: dict[str, str]) -> bool:
	"""Check the shape of one parsed EMA row; a hostile row is counted, never compared.

	The date is optional: its absence means ``authorised_on=None`` on both sides of the comparison.
	"""
	product_number = row.get(PRODUCT_NUMBER_COLUMN, "")
	try:
		_PRODUCT_NUMBER_ADAPTER.validate_python(product_number)
	except ValueError:
		return False
	return all(column in row for column in REQUIRED_COLUMNS) and not any(
		CONTROL.search(value) for value in row.values()
	)


def parse_ema_xlsx(stream: IO[bytes], stats: ParseStats) -> Iterator[dict[str, str]]:
	"""Yield valid medicine rows, counting every row seen and rejected in ``stats``."""
	stream.seek(0)
	with zipfile.ZipFile(stream) as workbook:
		sheet_path = _medicine_sheet(workbook)
		strings = _shared_strings(workbook)
		header: dict[int, str] = {}
		with workbook.open(sheet_path) as source:
			ancestors: list[ET.Element] = []
			for event, element in ET.iterparse(source, events=("start", "end")):
				if event == "start":
					ancestors.append(element)
					continue
				parent = ancestors[-2] if len(ancestors) >= 2 else None
				ancestors.pop()
				if not element.tag.endswith("}row"):
					continue
				cells = _row_cells(element, strings)
				# Remove the consumed row from `sheetData` before clearing it, so iterparse does not retain one
				# empty <row> element per row of a large report.
				if parent is not None:
					parent.remove(element)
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
