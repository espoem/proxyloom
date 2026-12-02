"""Field comparison helpers strip and normalize every therapeutic-area part."""

from __future__ import annotations

from proxyloom_accuracy_eval import fields, normalization
from proxyloom_accuracy_eval.normalization import Normalized


def test_each_area_part_is_stripped_before_normalizing() -> None:
	# A strict normalizer that does not trim makes each part's padding visible to the assertion.
	def strict(value: object) -> Normalized:
		return Normalized(value if isinstance(value, str) else None)

	result = fields._areas(" Cardiology ;   Breast Neoplasms  ", strict)
	assert result == Normalized("Breast Neoplasms|Cardiology")


def test_area_parts_in_an_array_are_stripped_too() -> None:
	def strict(value: object) -> Normalized:
		return Normalized(value if isinstance(value, str) else None)

	assert fields._areas(["  Cardiology ", " Breast Neoplasms\t"], strict) == Normalized("Breast Neoplasms|Cardiology")


def test_dead_normalization_and_extract_wrappers_are_gone() -> None:
	assert not hasattr(normalization, "text")
	assert not hasattr(fields, "extract")
	assert not hasattr(fields, "_extract")
