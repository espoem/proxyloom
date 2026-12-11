#!/usr/bin/env bash
# Builds the directory that `apify push` uploads, docs/adr/0009-aws-and-apify-deploy.md: $ACTOR_PLATFORM_DIR, by
# default proxyloom-actor-platform under $RUNNER_TEMP (or $TMPDIR). It must lie outside the repository: inside it,
# `apify push` asks git which files are ignored, and the repository's `dist/` rule drops every package's dist/
# (domhandler's main is dist/index.js; the platform run failed with ERR_MODULE_NOT_FOUND, 2026-12-11).
#
# `apify push` never uploads a directory named node_modules (apify-cli ACTOR_FILES_HARDCODED_IGNORE), and the Actor
# depends on two workspace packages that the platform cannot install. So the production dependencies are deployed with
# the hoisted linker (plain files, no symlinks but .bin, which is dropped), moved to `vendor/`, and the platform
# Dockerfile copies them back to node_modules. The local bundle (`nx run actor:bundle`) is unchanged.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."

out="${ACTOR_PLATFORM_DIR:-${RUNNER_TEMP:-${TMPDIR:-/tmp}}/proxyloom-actor-platform}"
if git -C "$(dirname "${out}")" rev-parse --is-inside-work-tree >/dev/null 2>&1; then
	echo "The platform bundle must lie outside any git repository: ${out}" >&2
	exit 1
fi
rm -rf "${out}"
pnpm nx run actor:build
pnpm_config_supported_architectures='{"os":["linux"],"cpu":["x64","arm64"],"libc":["musl"]}' \
	pnpm --filter @proxyloom/actor deploy --prod --config.node-linker=hoisted "${out}"
rm -rf "${out}/node_modules/.bin"
mv "${out}/node_modules" "${out}/vendor"
cp -R apps/actor/.actor "${out}/.actor"
# The sources, tests and fixtures are not needed by the image, and each one is a file the build uploads.
rm -rf "${out}/src" "${out}/fixtures" "${out}/out-tsc" "${out}"/tsconfig*.json "${out}"/vitest*.mts "${out}/pnpm-workspace.yaml"
python3 - "${out}/.actor/Dockerfile" <<'PY'
import pathlib
import sys

path = pathlib.Path(sys.argv[1])
text = path.read_text()
old = "COPY --chown=myuser:myuser node_modules ./node_modules"
if old not in text:
    sys.exit("The Dockerfile no longer copies node_modules: update scripts/actor-platform-bundle.sh")
path.write_text(text.replace(old, "COPY --chown=myuser:myuser vendor ./node_modules"))
PY
if find "${out}" -type l | grep -q .; then
	echo "The platform bundle holds symlinks:" >&2
	find "${out}" -type l >&2
	exit 1
fi
[[ -f "${out}/dist/main.js" ]] || {
	echo "The platform bundle has no dist/main.js" >&2
	exit 1
}
# A dependency that ships its code in dist/ (domhandler, for one) must still have it.
[[ -n "$(find "${out}/vendor" -path '*/domhandler/dist/index.js' -print -quit)" ]] || {
	echo "The platform bundle lost a dependency's dist/" >&2
	exit 1
}
echo "Platform bundle: ${out} ($(find "${out}" -type f | wc -l | tr -d ' ') files)"
