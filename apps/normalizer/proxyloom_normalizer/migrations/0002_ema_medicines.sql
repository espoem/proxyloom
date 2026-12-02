-- EMA as the second Source (ticket 19). Additive only: nothing in 0001 is changed.

-- Current state of each medicine, keyed by the EMA natural key (ema: plus the product number).
-- (source_event_time, source_event_id) is the ordering key of the ingest event that produced the stored state.
-- The checks use PostgreSQL's `~`, whose `$` matches only at the end of the string, so a trailing newline fails.
CREATE TYPE medicine_authorisation_status AS ENUM ('authorised', 'withdrawn', 'suspended', 'refused');

CREATE TABLE medicines (
	natural_key TEXT PRIMARY KEY CHECK (natural_key ~ '^ema:EMEA/H/C/[0-9]{6}$' AND natural_key <> 'ema:EMEA/H/C/000000'),
	product_number TEXT NOT NULL UNIQUE CHECK (product_number ~ '^EMEA/H/C/[0-9]{6}$'),
	authorisation_status medicine_authorisation_status NOT NULL,
	authorised_on DATE,
	current_version INTEGER NOT NULL CHECK (current_version >= 1),
	current_content_hash TEXT NOT NULL CHECK (current_content_hash ~ '^sha256:[0-9a-f]{64}$'),
	medicine_json JSONB NOT NULL,
	acknowledgement JSONB NOT NULL CHECK (acknowledgement = '{"source": "ema", "licence": "EMA legal notice", "notice_url": "https://www.ema.europa.eu/en/about-us/legal-notice", "credited_to": "European Medicines Agency"}'::jsonb),
	source_event_time TIMESTAMPTZ NOT NULL,
	source_event_id TEXT NOT NULL,
	updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
	CHECK (natural_key = 'ema:' || product_number)
);

-- One row per distinct content, never rewritten.
CREATE TABLE medicine_versions (
	natural_key TEXT NOT NULL REFERENCES medicines (natural_key),
	version INTEGER NOT NULL CHECK (version >= 1),
	content_hash TEXT NOT NULL,
	authorisation_status medicine_authorisation_status NOT NULL,
	medicine_json JSONB NOT NULL,
	acknowledgement JSONB NOT NULL CHECK (acknowledgement = '{"source": "ema", "licence": "EMA legal notice", "notice_url": "https://www.ema.europa.eu/en/about-us/legal-notice", "credited_to": "European Medicines Agency"}'::jsonb),
	source_event_time TIMESTAMPTZ NOT NULL,
	source_event_id TEXT NOT NULL,
	created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
	PRIMARY KEY (natural_key, version)
);

-- The NRPZS notice is stored with every provider row. Every row that exists today comes from NRPZS, so the constant
-- default fills them without rewriting the table (PostgreSQL 11 and later keep it as metadata).
ALTER TABLE providers ADD COLUMN acknowledgement JSONB NOT NULL
	DEFAULT '{"source": "nrpzs", "licence": "CC BY 4.0", "notice_url": "https://creativecommons.org/licenses/by/4.0/", "credited_to": "ÚZIS ČR"}'::jsonb;
ALTER TABLE provider_versions ADD COLUMN acknowledgement JSONB NOT NULL
	DEFAULT '{"source": "nrpzs", "licence": "CC BY 4.0", "notice_url": "https://creativecommons.org/licenses/by/4.0/", "credited_to": "ÚZIS ČR"}'::jsonb;

-- The acknowledgement is a one-value enum per Source, so the database accepts exactly the fixed notice and nothing else.
-- NOT VALID skips the table scan (no long lock); every existing row holds the default by construction, and new
-- writes are checked.
ALTER TABLE providers ADD CONSTRAINT providers_acknowledgement_nrpzs
	CHECK (acknowledgement = '{"source": "nrpzs", "licence": "CC BY 4.0", "notice_url": "https://creativecommons.org/licenses/by/4.0/", "credited_to": "ÚZIS ČR"}'::jsonb) NOT VALID;
ALTER TABLE provider_versions ADD CONSTRAINT provider_versions_acknowledgement_nrpzs
	CHECK (acknowledgement = '{"source": "nrpzs", "licence": "CC BY 4.0", "notice_url": "https://creativecommons.org/licenses/by/4.0/", "credited_to": "ÚZIS ČR"}'::jsonb) NOT VALID;
