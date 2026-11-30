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

	source: Literal["nrpzs"] = Field(default="nrpzs", description="The Source the data comes from.")
	licence: Literal["CC BY 4.0"] = Field(default="CC BY 4.0", description="Licence of the Source.")
	notice_url: Literal["https://creativecommons.org/licenses/by/4.0/"] = Field(
		default=CC_BY_4_URL, description="Where the licence text is published."
	)
	credited_to: Literal["ÚZIS ČR"] = Field(default="ÚZIS ČR", description="Who must be credited.")


class EmaAcknowledgement(BaseModel):
	"""The EMA legal notice: reproduction is allowed provided the source is acknowledged."""

	model_config = ConfigDict(frozen=True, extra="forbid")

	source: Literal["ema"] = Field(default="ema", description="The Source the data comes from.")
	licence: Literal["EMA legal notice"] = Field(
		default="EMA legal notice", description="Terms of reuse of the Source."
	)
	notice_url: Literal["https://www.ema.europa.eu/en/about-us/legal-notice"] = Field(
		default=EMA_LEGAL_NOTICE_URL, description="Where the legal notice is published."
	)
	credited_to: Literal["European Medicines Agency"] = Field(
		default="European Medicines Agency", description="Who must be credited."
	)
