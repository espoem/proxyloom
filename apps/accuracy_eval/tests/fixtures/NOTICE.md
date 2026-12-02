# Ground-truth fixtures

`nrpzs-places.csv` is a small recorded excerpt of the header and four rows of the NRPZS open-data CSV
(`poskytovatel_ICO`, `ZZ_misto_poskytovani_ID` and the compared address columns). Source: ÚZIS ČR,
data.gov.cz dataset 00024341 / aa4c99d9f1480cca59807389cf88d4dc, licensed CC BY 4.0
(<https://creativecommons.org/licenses/by/4.0/>). Credit: ÚZIS ČR.

`ema-medicines.xlsx` is a small recorded excerpt of the "Medicine" sheet of the official EMA human medicines
report (<https://www.ema.europa.eu/en/documents/report/medicines-output-medicines-report_en.xlsx>): its real
header names, including the row-9 position, and four rows. EMA's legal notice permits reproduction with
acknowledgement: <https://www.ema.europa.eu/en/about-us/legal-notice>. Credit: European Medicines Agency.

Neither fixture is a live crawl; the real files are downloaded only by a deployed run (deploy slice 24). Tests
and CI serve these excerpts over loopback HTTP.
