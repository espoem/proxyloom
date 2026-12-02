"""Explicit, tested normalization rules for the compared fields (ADR 0007).

Every rule maps a ground-truth or normalized value to a comparable string. The rules are deliberately narrow:
case folding and diacritic removal are applied only to human-readable names and addresses, never to codes or dates.
Invalid input does not compare equal to another invalid input.
"""

from __future__ import annotations

import re
import unicodedata
from dataclasses import dataclass
from datetime import date, timedelta

_WHITESPACE = re.compile(r"\s+")
_ISO_DATE = re.compile(r"[0-9]{4}-[0-9]{2}-[0-9]{2}")
_EUROPEAN_DATE = re.compile(r"([0-9]{2})\.([0-9]{2})\.([0-9]{4})")
_EMA_DATE = re.compile(r"([0-9]{2})/([0-9]{2})/([0-9]{4})")
_SERIAL = re.compile(r"[0-9]{1,7}")
_EXCEL_EPOCH = date(1899, 12, 30)
_MAX_EXCEL_SERIAL = 2_958_465


@dataclass(frozen=True)
class Normalized:
	value: str | None
	valid: bool = True


def equals(left: Normalized, right: Normalized) -> bool:
	"""Two absent values agree; an invalid value never agrees, even with another invalid value."""
	return left.valid and right.valid and left.value == right.value


def collapse_whitespace(value: object) -> Normalized:
	"""Trim and collapse every whitespace run (including NBSP) to one ASCII space."""
	if value is None:
		return Normalized(None)
	if not isinstance(value, str):
		return Normalized(None, False)
	return Normalized(_WHITESPACE.sub(" ", value).strip())


def strip_diacritics(value: str) -> str:
	"""Drop combining marks after NFD: 'Hlavní' and 'Hlavni' compare the same."""
	decomposed = unicodedata.normalize("NFD", value)
	return "".join(character for character in decomposed if not unicodedata.combining(character))


def text(value: object) -> Normalized:
	"""Human-readable text: whitespace-insensitive, case- and diacritic-sensitive."""
	return collapse_whitespace(value)


def text_casefold(value: object) -> Normalized:
	"""Human-readable text compared case-insensitively, keeping diacritics."""
	normalized = collapse_whitespace(value)
	return Normalized(
		normalized.value.casefold() if normalized.valid and normalized.value is not None else normalized.value,
		normalized.valid,
	)


def text_diacritic_insensitive(value: object) -> Normalized:
	"""Human-readable text compared case- and diacritic-insensitively."""
	normalized = collapse_whitespace(value)
	if not normalized.valid or normalized.value is None:
		return normalized
	return Normalized(strip_diacritics(normalized.value).casefold())


def code(value: object) -> Normalized:
	"""Identifiers and codes: whitespace-insensitive and case-insensitive, diacritics kept."""
	normalized = collapse_whitespace(value)
	if not normalized.valid or normalized.value is None:
		return normalized
	return Normalized(normalized.value.upper())


def enum(value: object) -> Normalized:
	"""A closed-set word such as an authorisation status: trim, collapse and casefold."""
	return text_casefold(value)


def calendar_date(value: object) -> Normalized:
	"""Accept ``YYYY-MM-DD``, ``DD.MM.YYYY``, ``DD/MM/YYYY`` and an Excel serial; emit ``YYYY-MM-DD``.

	Two-digit years are rejected. An absent value stays absent; anything else unparseable is invalid.
	"""
	if value is None:
		return Normalized(None)
	if isinstance(value, bool):
		return Normalized(None, False)
	if isinstance(value, int):
		candidate = str(value)
	elif isinstance(value, str):
		candidate = collapse_whitespace(value).value or ""
	else:
		return Normalized(None, False)
	if _ISO_DATE.fullmatch(candidate):
		try:
			return Normalized(date.fromisoformat(candidate).isoformat())
		except ValueError:
			return Normalized(None, False)
	for pattern in (_EUROPEAN_DATE, _EMA_DATE):
		match = pattern.fullmatch(candidate)
		if match is not None:
			day, month, year = (int(part) for part in match.groups())
			try:
				return Normalized(date(year, month, day).isoformat())
			except ValueError:
				return Normalized(None, False)
	if _SERIAL.fullmatch(candidate) and 1 <= int(candidate) <= _MAX_EXCEL_SERIAL:
		return Normalized((_EXCEL_EPOCH + timedelta(days=int(candidate))).isoformat())
	return Normalized(None, False)
