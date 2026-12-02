"""Definitions shared by the two streaming ground-truth parsers."""

from __future__ import annotations

import re
from dataclasses import dataclass

# One control-character pattern for both formats; C0, DEL and C1 must never reach a comparison.
CONTROL = re.compile(r"[\x00-\x1f\x7f-\x9f]")


class GroundTruthFormatError(ValueError):
	"""The retrieved file does not have the expected official format."""


@dataclass
class ParseStats:
	rows: int = 0
	rejected: int = 0
