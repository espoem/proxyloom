"""Streaming parser for the NRPZS open-data CSV (UTF-8, comma, CRLF, quoted fields — checked against the real file).

Header names are the ones in the official file: ``poskytovatel_ICO`` and ``ZZ_misto_poskytovani_ID`` are the
natural key. Only the compared columns are required; a short, wide or control-character row is rejected and
counted, not silently skipped by the metrics.
"""

from __future__ import annotations

import csv
import io
from collections.abc import Iterator
from typing import IO, Any

from proxyloom_accuracy_eval.ground_truth_format import (
	CONTROL as CONTROL,
)
from proxyloom_accuracy_eval.ground_truth_format import (
	GroundTruthFormatError as GroundTruthFormatError,
)
from proxyloom_accuracy_eval.ground_truth_format import (
	ParseStats as ParseStats,
)
from proxyloom_contracts.types import make_provider_natural_key, validate_ico, validate_place_of_care_id

ICO_COLUMN = "poskytovatel_ICO"
PLACE_COLUMN = "ZZ_misto_poskytovani_ID"
NAME_COLUMN = "ZZ_nazev"
PROVIDER_TYPE_COLUMN = "ZZ_druh_nazev"
MUNICIPALITY_COLUMN = "ZZ_obec"
POSTAL_CODE_COLUMN = "ZZ_PSC"
DISTRICT_COLUMN = "ZZ_okres_nazev"
REGION_COLUMN = "ZZ_kraj_nazev"

REQUIRED_COLUMNS: tuple[str, ...] = (
	ICO_COLUMN,
	PLACE_COLUMN,
	NAME_COLUMN,
	PROVIDER_TYPE_COLUMN,
	MUNICIPALITY_COLUMN,
	POSTAL_CODE_COLUMN,
	DISTRICT_COLUMN,
	REGION_COLUMN,
)


def natural_key(row: dict[str, str]) -> str:
	"""The same key builder the normalizer uses, so a matched record is the same entity on both sides."""
	return make_provider_natural_key(row[ICO_COLUMN], row[PLACE_COLUMN])


def _clean(value: Any) -> str | None:
	if not isinstance(value, str) or CONTROL.search(value):
		return None
	return value


def parse_nrpzs_csv(stream: IO[bytes], stats: ParseStats) -> Iterator[dict[str, str]]:
	"""Yield valid rows. Increment ``stats`` for every row seen and every row rejected."""
	stream.seek(0)
	reader = csv.DictReader(io.TextIOWrapper(stream, encoding="utf-8-sig", newline=""), restkey="_extra", restval=None)
	header = reader.fieldnames or []
	if len(header) == 1:
		message = (
			"NRPZS CSV uses a comma delimiter; the header is semicolon-delimited"
			if ";" in header[0]
			else "NRPZS CSV header has one column; expected the comma-delimited official header"
		)
		raise GroundTruthFormatError(message)
	missing = [column for column in REQUIRED_COLUMNS if column not in header]
	if missing:
		raise GroundTruthFormatError(f"missing NRPZS columns: {', '.join(missing)}")
	for row in reader:
		stats.rows += 1
		if "_extra" in row or any(value is None for value in row.values()):
			stats.rejected += 1
			continue
		values = {column: _clean(row[column]) for column in REQUIRED_COLUMNS}
		ico, place = values[ICO_COLUMN], values[PLACE_COLUMN]
		if ico is None or place is None:
			stats.rejected += 1
			continue
		try:
			validate_ico(ico)
			validate_place_of_care_id(place)
		except ValueError:
			stats.rejected += 1
			continue
		if any(value is None for value in values.values()):
			stats.rejected += 1
			continue
		yield {column: str(value) for column, value in values.items()}
