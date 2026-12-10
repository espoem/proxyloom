"""Definitions shared by the two streaming ground-truth parsers."""

from __future__ import annotations

import re
from dataclasses import dataclass

from proxyloom_contracts.types import CONTROL_CHARACTERS

# The contracts package owns the control-character set; C0, DEL and C1 must never reach a comparison.
CONTROL = re.compile(rf"[{CONTROL_CHARACTERS}]")


class GroundTruthFormatError(ValueError):
	"""The retrieved file does not have the expected official format."""


@dataclass
class ParseStats:
	rows: int = 0
	rejected: int = 0
