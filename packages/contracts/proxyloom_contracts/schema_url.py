"""Tag-pinned schema URLs: the immutable `dataschema` of an event, named by a contracts release version."""

import re
from typing import Final

_SEMVER_RE: Final = re.compile(r"^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$")
_TEMPLATE: Final = (
	"https://raw.githubusercontent.com/espoem/proxyloom/contracts-v{version}/packages/contracts/schema/{stem}.json"
)


def tag_pinned_schema_url(stem: str, version: str) -> str:
	"""The URL of schema file `<stem>.json` at the tag of a contracts release version (`MAJOR.MINOR.PATCH`)."""
	if not _SEMVER_RE.fullmatch(version):
		raise ValueError(f"Contract version must be MAJOR.MINOR.PATCH, got {version!r}.")
	return _TEMPLATE.format(version=version, stem=stem)


def tag_pinned_schema_pattern(stem: str) -> str:
	"""A regular expression that accepts exactly the URLs `tag_pinned_schema_url` builds for `stem`."""
	return (
		r"^https://raw\.githubusercontent\.com/espoem/proxyloom/"
		r"contracts-v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)/"
		rf"packages/contracts/schema/{re.escape(stem)}\.json$"
	)
