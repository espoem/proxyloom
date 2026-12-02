"""The explicit normalization rules: whitespace, case, diacritics and dates."""

from __future__ import annotations

import time
from datetime import date

import pytest

from proxyloom_accuracy_eval import normalization


@pytest.mark.parametrize(
	("rule", "left", "right", "agree"),
	[
		(normalization.collapse_whitespace, "  Nemocnice  ", "Nemocnice", True),
		(normalization.collapse_whitespace, "Nemocnice\t1", "Nemocnice 1", True),
		(normalization.collapse_whitespace, "Nemocnice\u00a01", "Nemocnice 1", True),
		(normalization.collapse_whitespace, "Nemocnice", "nemocnice", False),
		(normalization.text_casefold, "OZEMPIC", "ozempic", True),
		(normalization.text_casefold, "Třeboň", "Trebon", False),
		(normalization.text_diacritic_insensitive, "Třeboň", "Trebon", True),
		(normalization.text_diacritic_insensitive, "Hlavní město Praha", "Hlavni mesto Praha", True),
		(normalization.text_diacritic_insensitive, "Praha", "Brno", False),
		(normalization.code, " a10bj06 ", "A10BJ06", True),
		(normalization.enum, " Authorised ", "authorised", True),
		(normalization.calendar_date, "2018-02-08", "08.02.2018", True),
		(normalization.calendar_date, "08/02/2018", "2018-02-08", True),
		(normalization.calendar_date, "08/02/18", "2018-02-08", False),
		(normalization.calendar_date, "31.02.2026", "2026-02-28", False),
		(normalization.calendar_date, None, None, True),
		(normalization.collapse_whitespace, 42, 42, False),
		(normalization.calendar_date, True, 1, False),
	],
)
def test_rules_agree_only_when_they_should(rule: object, left: object, right: object, agree: bool) -> None:
	assert normalization.equals(rule(left), rule(right)) is agree  # type: ignore[operator]


def test_excel_serial_dates_are_converted() -> None:
	serial = (date(2009, 8, 2) - date(1899, 12, 30)).days
	assert normalization.calendar_date(serial).value == "2009-08-02"
	assert normalization.calendar_date(str(serial)).value == "2009-08-02"


def test_invalid_values_never_agree_with_each_other() -> None:
	assert not normalization.equals(
		normalization.collapse_whitespace(
			None,
		),
		normalization.collapse_whitespace(0),
	)
	assert not normalization.equals(normalization.calendar_date("not a date"), normalization.calendar_date("still not"))


@pytest.mark.parametrize("value", ["a" * 50_000, "\u00a0" * 50_000, "9" * 50_000])
def test_untrusted_scanners_finish_under_200_ms(value: str) -> None:
	started = time.perf_counter()
	normalization.collapse_whitespace(value)
	assert time.perf_counter() - started < 0.2
	started = time.perf_counter()
	normalization.calendar_date(value)
	assert time.perf_counter() - started < 0.2
