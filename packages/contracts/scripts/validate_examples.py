"""Validate JSON example events against a generated JSON Schema (draft 2020-12).

Used locally (`pnpm nx run contracts:validate-examples`) and in CI for both proxyloom's own
examples and teleward's consumer-driven contract examples.
"""

from __future__ import annotations

import argparse
import json
import re
import sys
from datetime import datetime
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit

from jsonschema import Draft202012Validator, FormatChecker, validators
from jsonschema.exceptions import ValidationError

from proxyloom_contracts.types import validate_ico

CONTRACTS_ROOT = Path(__file__).resolve().parent.parent
DEFAULT_SCHEMA = CONTRACTS_ROOT / "schema" / "provider.upserted.v1.json"
# RFC 3339 section 5.6: full-date "T" full-time with a mandatory offset (Z or ±hh:mm).
RFC3339_DATE_TIME = re.compile(r"\d{4}-\d{2}-\d{2}[Tt]\d{2}:\d{2}:\d{2}(\.\d+)?([Zz]|[+-]\d{2}:\d{2})")


def build_format_checker() -> FormatChecker:
	"""Create a FormatChecker validating RFC 3339 date-time (with timezone) and URI formats."""
	checker = FormatChecker()

	@checker.checks("date-time", ValueError)
	def _check_datetime(instance: object) -> bool:
		if not isinstance(instance, str):
			return True
		if not RFC3339_DATE_TIME.fullmatch(instance):
			return False
		datetime.fromisoformat(instance.upper())  # rejects out-of-range values such as month 13
		return True

	@checker.checks("uri", ValueError)
	def _check_uri(instance: object) -> bool:
		if not isinstance(instance, str):
			return True
		if any(ch.isspace() or ord(ch) < 0x20 or ord(ch) == 0x7F or 0x80 <= ord(ch) <= 0x9F for ch in instance):
			return False
		parts = urlsplit(instance)
		return bool(parts.scheme and (parts.netloc or parts.path))

	return checker


def _x_checksum(validator: Any, kind: object, instance: object, schema: object) -> Any:
	"""The `x-checksum` keyword the schema uses for rules a pattern cannot express (the IČO modulo-11 check)."""
	if kind == "ico-mod11" and isinstance(instance, str):
		try:
			validate_ico(instance)
		except ValueError as error:
			yield ValidationError(str(error))


ContractValidator: type[Draft202012Validator] = validators.extend(  # type: ignore[no-untyped-call]
	Draft202012Validator, {"x-checksum": _x_checksum}
)


def load_validator(schema_path: Path) -> Draft202012Validator:
	"""Load and self-check a Draft 2020-12 JSON Schema file."""
	schema: dict[str, Any] = json.loads(schema_path.read_text(encoding="utf-8"))
	Draft202012Validator.check_schema(schema)
	validator: Draft202012Validator = ContractValidator(schema, format_checker=build_format_checker())
	return validator


def validate_example(validator: Draft202012Validator, example_path: Path) -> list[str]:
	"""Return a list of validation error messages for an example JSON file."""
	payload: Any = json.loads(example_path.read_text(encoding="utf-8"))
	errors = sorted(validator.iter_errors(payload), key=lambda err: list(err.absolute_path))
	return [f"{'/'.join(str(part) for part in err.absolute_path) or '<root>'}: {err.message}" for err in errors]


def _collect_json_files(directory: Path) -> list[Path]:
	return sorted(path for path in directory.glob("*.json") if path.is_file())


def main(argv: list[str] | None = None) -> int:
	parser = argparse.ArgumentParser(description=__doc__)
	parser.add_argument("--schema", type=Path, default=DEFAULT_SCHEMA, help="Path to JSON Schema file.")
	parser.add_argument("--valid-dir", type=Path, action="append", default=[], help="Directory of valid *.json events.")
	parser.add_argument(
		"--invalid-dir", type=Path, action="append", default=[], help="Directory of invalid *.json events."
	)
	parser.add_argument(
		"--allow-empty",
		action="store_true",
		help="Allow a --valid-dir to contain zero JSON files without failing.",
	)
	args = parser.parse_args(argv)

	validator = load_validator(args.schema)
	failures: list[str] = []
	checked_valid = 0
	checked_invalid = 0

	for valid_dir in args.valid_dir:
		files = _collect_json_files(valid_dir)
		if not files and not args.allow_empty:
			failures.append(f"No valid example JSON files found in {valid_dir}.")
			continue
		for example in files:
			checked_valid += 1
			errors = validate_example(validator, example)
			if errors:
				failures.append(f"VALID example failed ({example}):\n  " + "\n  ".join(errors))

	for invalid_dir in args.invalid_dir:
		files = _collect_json_files(invalid_dir)
		if not files:
			failures.append(f"No invalid example JSON files found in {invalid_dir}.")
			continue
		for example in files:
			checked_invalid += 1
			errors = validate_example(validator, example)
			if not errors:
				failures.append(f"INVALID example unexpectedly passed ({example}).")

	if failures:
		for failure in failures:
			print(failure, file=sys.stderr)
		return 1

	print(f"Validated {checked_valid} valid and {checked_invalid} invalid example(s) against {args.schema.name}.")
	return 0


if __name__ == "__main__":
	raise SystemExit(main())
