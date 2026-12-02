"""Shared contracts release lookup used to pin event ``dataschema`` URLs."""

from __future__ import annotations

from functools import cache
from importlib.metadata import version as installed_version


@cache
def contracts_version() -> str:
	"""Version of the installed ``proxyloom-contracts`` distribution (``0.0.0`` in a dev workspace)."""
	return installed_version("proxyloom-contracts")
