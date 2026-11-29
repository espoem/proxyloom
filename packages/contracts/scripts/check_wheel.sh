#!/usr/bin/env bash
# Verify the proxyloom-contracts wheel ships its type marker and schemas, then
# smoke-import it from a fresh virtual environment.
set -euo pipefail

cd "$(dirname "$0")/.."
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

uv build --out-dir "$tmp/dist"

wheel="$(find "$tmp/dist" -maxdepth 1 -name '*.whl' | head -n 1)"
if [ -z "$wheel" ]; then
	echo "No wheel produced" >&2
	exit 1
fi

python3 - "$wheel" schema/*.json <<'PY'
import sys
import zipfile

wheel = sys.argv[1]
names = zipfile.ZipFile(wheel).namelist()
missing = []
if "proxyloom_contracts/py.typed" not in names:
	missing.append("proxyloom_contracts/py.typed")
schemas = [n for n in names if n.startswith("schema/") and n.endswith(".json")]
# Every schema in the source tree must ship; a dropped file fails the check.
expected = sys.argv[2:]
if not expected:
	missing.append("schema/*.json (none in the source tree)")
missing.extend(sorted(set(expected) - set(schemas)))
if missing:
	print("Missing in wheel:", ", ".join(missing), file=sys.stderr)
	print("Wheel contents:", file=sys.stderr)
	for name in names:
		print("  " + name, file=sys.stderr)
	sys.exit(1)
print(f"Wheel OK: py.typed present, {len(schemas)} schema JSON files present")
PY

uv venv "$tmp/venv"
uv pip install --python "$tmp/venv/bin/python" "$wheel"
"$tmp/venv/bin/python" -c "import proxyloom_contracts; print('import proxyloom_contracts: OK')"
