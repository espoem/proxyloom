"""Generate JSON Schema (draft 2020-12) and TypeScript contracts from Pydantic models.

Pydantic models in proxyloom_contracts are the single source of truth. Run through Nx:
	pnpm nx run contracts:generate
"""

from __future__ import annotations

import json
import subprocess
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from pydantic import BaseModel

from proxyloom_contracts import (
	AccuracyEvaluatedData,
	AccuracyEvaluatedEvent,
	CrawlFinishedData,
	CrawlFinishedEvent,
	MedicineRecord,
	MedicineUpsertedData,
	MedicineUpsertedEvent,
	ProviderRecord,
	ProviderUpsertedData,
	ProviderUpsertedEvent,
)

DRAFT_2020_12 = "https://json-schema.org/draft/2020-12/schema"
SCHEMA_ID_BASE = "https://raw.githubusercontent.com/espoem/proxyloom/main/packages/contracts/schema"

CONTRACTS_ROOT = Path(__file__).resolve().parent.parent
WORKSPACE_ROOT = CONTRACTS_ROOT.parent.parent
SCHEMA_DIR = CONTRACTS_ROOT / "schema"
TS_ROOT = CONTRACTS_ROOT / "ts"


@dataclass(frozen=True)
class ContractSpec:
	stem: str
	model: type[BaseModel]


CONTRACTS: tuple[ContractSpec, ...] = (
	ContractSpec(stem="accuracy.evaluated.data.v1", model=AccuracyEvaluatedData),
	ContractSpec(stem="accuracy.evaluated.v1", model=AccuracyEvaluatedEvent),
	ContractSpec(stem="crawl.finished.data.v1", model=CrawlFinishedData),
	ContractSpec(stem="crawl.finished.v1", model=CrawlFinishedEvent),
	ContractSpec(stem="provider.record.v1", model=ProviderRecord),
	ContractSpec(stem="provider.upserted.data.v1", model=ProviderUpsertedData),
	ContractSpec(stem="provider.upserted.v1", model=ProviderUpsertedEvent),
	ContractSpec(stem="medicine.record.v1", model=MedicineRecord),
	ContractSpec(stem="medicine.upserted.data.v1", model=MedicineUpsertedData),
	ContractSpec(stem="medicine.upserted.v1", model=MedicineUpsertedEvent),
)


def _require_const_fields(node: Any) -> None:
	"""Ensure fixed discriminator/const fields (specversion, type, licence, etc.) are required on the wire."""
	if isinstance(node, dict):
		properties = node.get("properties")
		if isinstance(properties, dict):
			required: list[str] = list(node.get("required", []))
			for prop_name, prop_schema in properties.items():
				if isinstance(prop_schema, dict) and "const" in prop_schema and prop_name not in required:
					required.append(prop_name)
			if required:
				node["required"] = required
		for value in node.values():
			_require_const_fields(value)
	elif isinstance(node, list):
		for item in node:
			_require_const_fields(item)


def _open_for_consumers(node: Any) -> None:
	"""Drop `additionalProperties: false` so consumers read tolerantly.

	The Pydantic models forbid unknown fields, which keeps the producer honest. The published
	schemas must not: ADR 0002 makes an added optional field a non-breaking minor release, so a
	consumer validating with an older pinned schema has to accept fields it does not know yet.
	"""
	if isinstance(node, dict):
		if node.get("additionalProperties") is False:
			del node["additionalProperties"]
		for value in node.values():
			_open_for_consumers(value)
	elif isinstance(node, list):
		for item in node:
			_open_for_consumers(item)


_END_ANCHOR = "$"
_END_OF_STRING = r"(?![\s\S])"


def _anchor_patterns(node: Any) -> None:
	"""Replace a trailing `$` in every `pattern` with `(?![\\s\\S])`.

	Python's `re` (used by python-jsonschema) lets `$` match before a trailing newline, so `^[0-9]{8}$` would accept
	"00064165\\n". `(?![\\s\\S])` is end-of-string in ECMA-262 and Python alike. Pydantic's Rust regex has no
	lookaheads and its `$` is already end-of-string, so the models keep `$` and only the published schema changes.
	"""
	if isinstance(node, dict):
		pattern = node.get("pattern")
		if isinstance(pattern, str) and pattern.endswith(_END_ANCHOR) and not pattern.endswith("\\" + _END_ANCHOR):
			node["pattern"] = pattern[: -len(_END_ANCHOR)] + _END_OF_STRING
		for value in node.values():
			_anchor_patterns(value)
	elif isinstance(node, list):
		for item in node:
			_anchor_patterns(item)


def build_schema(spec: ContractSpec) -> dict[str, Any]:
	"""Build a draft 2020-12 JSON Schema dictionary from a Pydantic model."""
	raw = spec.model.model_json_schema(mode="validation")
	_require_const_fields(raw)
	_open_for_consumers(raw)
	_anchor_patterns(raw)
	return {
		"$schema": DRAFT_2020_12,
		"$id": f"{SCHEMA_ID_BASE}/{spec.stem}.json",
		**raw,
	}


def write_json(path: Path, payload: dict[str, Any]) -> None:
	path.parent.mkdir(parents=True, exist_ok=True)
	path.write_text(json.dumps(payload, indent="\t", ensure_ascii=False) + "\n", encoding="utf-8")


def generate_ts_package() -> None:
	"""Run the Node generator to refresh untracked TypeScript modules and schema copies from `schema/*.json`."""
	result = subprocess.run(
		["pnpm", "--dir", str(TS_ROOT), "run", "generate"],
		cwd=WORKSPACE_ROOT,
		check=False,
		capture_output=True,
		text=True,
	)
	if result.returncode != 0:
		raise RuntimeError(f"contracts-ts generate failed:\n{result.stdout}\n{result.stderr}")


def format_generated_files(paths: list[Path]) -> None:
	"""Format committed JSON Schema files with oxfmt so generate matches hk check --all."""
	result = subprocess.run(
		["pnpm", "exec", "oxfmt", *[str(path) for path in paths]],
		cwd=WORKSPACE_ROOT,
		check=False,
		capture_output=True,
		text=True,
	)
	if result.returncode != 0:
		raise RuntimeError(f"oxfmt failed:\n{result.stdout}\n{result.stderr}")


def main() -> None:
	SCHEMA_DIR.mkdir(parents=True, exist_ok=True)

	generated_files: list[Path] = []
	for spec in CONTRACTS:
		schema = build_schema(spec)
		schema_path = SCHEMA_DIR / f"{spec.stem}.json"
		write_json(schema_path, schema)
		generated_files.append(schema_path)

	format_generated_files(generated_files)
	generate_ts_package()
	print(f"Generated {len(CONTRACTS)} JSON Schemas and TypeScript contract modules.")


if __name__ == "__main__":
	main()
