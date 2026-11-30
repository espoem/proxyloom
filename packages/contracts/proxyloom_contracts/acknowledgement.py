"""Source acknowledgements: the licence notice each Source requires, as fixed structured values.

Both Sources demand credit when their data is reused. NRPZS is published under CC BY 4.0 and the EMA legal notice
allows reproduction provided the source is acknowledged. A record or event carries the acknowledgement of its own
Source, so a consumer can render the credit without knowing the licence rules. Each field is a one-value enum
(a JSON Schema `const`), never free text, so a producer cannot put a wrong notice on a record.
"""

from typing import Final, Literal

from pydantic import BaseModel, ConfigDict, Field

CC_BY_4_URL: Final = "https://creativecommons.org/licenses/by/4.0/"
EMA_LEGAL_NOTICE_URL: Final = "https://www.ema.europa.eu/en/about-us/legal-notice"


class NrpzsAcknowledgement(BaseModel):
	"""The NRPZS (ÚZIS ČR) CC BY 4.0 notice."""

	model_config = ConfigDict(frozen=True, extra="forbid")

	source: Literal["nrpzs"] = Field(description="The Source the data comes from.")
	licence: Literal["CC BY 4.0"] = Field(description="Licence of the Source.")
	notice_url: Literal["https://creativecommons.org/licenses/by/4.0/"] = Field(
		description="Where the licence text is published."
	)
	credited_to: Literal["ÚZIS ČR"] = Field(description="Who must be credited.")


class EmaAcknowledgement(BaseModel):
	"""The EMA legal notice: reproduction is allowed provided the source is acknowledged."""

	model_config = ConfigDict(frozen=True, extra="forbid")

	source: Literal["ema"] = Field(description="The Source the data comes from.")
	licence: Literal["EMA legal notice"] = Field(description="Terms of reuse of the Source.")
	notice_url: Literal["https://www.ema.europa.eu/en/about-us/legal-notice"] = Field(
		description="Where the legal notice is published."
	)
	credited_to: Literal["European Medicines Agency"] = Field(description="Who must be credited.")


# The notices as values, so a producer states them explicitly instead of relying on a model default.
NRPZS_ACKNOWLEDGEMENT: Final = NrpzsAcknowledgement(
	source="nrpzs", licence="CC BY 4.0", notice_url=CC_BY_4_URL, credited_to="ÚZIS ČR"
)
EMA_ACKNOWLEDGEMENT: Final = EmaAcknowledgement(
	source="ema",
	licence="EMA legal notice",
	notice_url=EMA_LEGAL_NOTICE_URL,
	credited_to="European Medicines Agency",
)
