"""The explicit field-by-field comparison rules for each Source (ADR 0007)."""

from __future__ import annotations

from collections.abc import Callable
from dataclasses import dataclass

from proxyloom_accuracy_eval import normalization
from proxyloom_accuracy_eval.ema import (
	ATC_COLUMN,
	DATE_COLUMN,
	HOLDER_COLUMN,
	INN_COLUMN,
	STATUS_COLUMN,
	THERAPEUTIC_AREA_COLUMN,
)
from proxyloom_accuracy_eval.ema import (
	NAME_COLUMN as EMA_NAME_COLUMN,
)
from proxyloom_accuracy_eval.nrpzs import (
	DISTRICT_COLUMN,
	MUNICIPALITY_COLUMN,
	POSTAL_CODE_COLUMN,
	PROVIDER_TYPE_COLUMN,
	REGION_COLUMN,
)
from proxyloom_accuracy_eval.nrpzs import (
	NAME_COLUMN as NRPZS_NAME_COLUMN,
)

Normalizer = Callable[[object], normalization.Normalized]


@dataclass(frozen=True)
class FieldSpec:
	name: str
	ground_truth_column: str
	stored_path: str
	normalize: Normalizer


def _area_part(value: object, normalize: Normalizer = normalization.text_casefold) -> normalization.Normalized:
	"""Strip one therapeutic-area part before normalizing it; EMA semicolon lists may pad every part."""
	return normalize(value.strip() if isinstance(value, str) else value)


def _areas(value: object, normalize: Normalizer = normalization.text_casefold) -> normalization.Normalized:
	"""Therapeutic areas are a semicolon list in EMA and an array in a normalized record."""
	parts: list[object]
	if isinstance(value, str):
		parts = list(value.split(";"))
	elif isinstance(value, (list, tuple)):
		parts = list(value)
	else:
		return normalization.Normalized(None, False)
	normalized = [_area_part(part, normalize) for part in parts]
	if any(not item.valid or item.value is None or not item.value for item in normalized):
		return normalization.Normalized(None, False)
	return normalization.Normalized("|".join(sorted(item.value or "" for item in normalized)))


NRPZS_FIELDS: tuple[FieldSpec, ...] = (
	FieldSpec("name", NRPZS_NAME_COLUMN, "name", normalization.text_diacritic_insensitive),
	FieldSpec("provider_type", PROVIDER_TYPE_COLUMN, "provider_type", normalization.text_diacritic_insensitive),
	FieldSpec(
		"address.municipality", MUNICIPALITY_COLUMN, "address.municipality", normalization.text_diacritic_insensitive
	),
	FieldSpec("address.postal_code", POSTAL_CODE_COLUMN, "address.postal_code", normalization.code),
	FieldSpec("address.district", DISTRICT_COLUMN, "address.district", normalization.text_diacritic_insensitive),
	FieldSpec("address.region", REGION_COLUMN, "address.region", normalization.text_diacritic_insensitive),
)

EMA_FIELDS: tuple[FieldSpec, ...] = (
	FieldSpec("name", EMA_NAME_COLUMN, "name", normalization.text_diacritic_insensitive),
	FieldSpec("active_substance", INN_COLUMN, "active_substance", normalization.text_casefold),
	FieldSpec("authorisation_status", STATUS_COLUMN, "authorisation_status", normalization.enum),
	FieldSpec("authorised_on", DATE_COLUMN, "authorised_on", normalization.calendar_date),
	FieldSpec(
		"marketing_authorisation_holder",
		HOLDER_COLUMN,
		"marketing_authorisation_holder",
		normalization.text_diacritic_insensitive,
	),
	FieldSpec("atc_code", ATC_COLUMN, "atc_code", normalization.code),
	FieldSpec("therapeutic_areas", THERAPEUTIC_AREA_COLUMN, "therapeutic_areas", _areas),
)
