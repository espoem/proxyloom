#!/usr/bin/env bash
# Proves a built normalizer image carries what the Lambda needs at the paths the code resolves at runtime:
# the SQL migrations next to the package, the handler and the migration entry points, the two accuracy-evaluation entry
# points, the pg8000 driver, and the pinned RDS CA bundle. Usage: scripts/image-layout-check.sh <image>   (podman or docker: set CONTAINER_ENGINE to choose)
set -euo pipefail
image=${1:?usage: image-layout-check.sh <image>}
if [[ ! ${image} =~ ^[A-Za-z0-9._/:@-]{1,200}$ ]]; then
	echo "refusing image name '${image}'" >&2
	exit 2
fi
engine=${CONTAINER_ENGINE:-$(command -v podman >/dev/null && echo podman || echo docker)}
"${engine}" run --rm --entrypoint python "${image}" -c '
import os
import pg8000
from proxyloom_accuracy_eval.handler import evaluate_handler, stage_handler
from proxyloom_normalizer.handler import handler
from proxyloom_normalizer.migrate import _migration_files, lambda_handler
names = [name for name, _ in _migration_files()]
assert names and names == sorted(names), names
assert "0001_init.sql" in names, names
assert os.path.getsize("/opt/rds-global-bundle.pem") > 100_000
print("image layout ok:", ", ".join(names))
'
