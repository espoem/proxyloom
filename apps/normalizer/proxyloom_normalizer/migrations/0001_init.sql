-- Current state of each provider, keyed by the NRPZS natural key (ico + place of care id).
-- (source_event_time, source_event_id) is the ordering key of the ingest event that produced the stored state.
CREATE TABLE providers (
	natural_key TEXT PRIMARY KEY,
	ico TEXT NOT NULL,
	place_of_care_id TEXT NOT NULL,
	current_version INTEGER NOT NULL CHECK (current_version >= 1),
	current_content_hash TEXT NOT NULL,
	provider_json JSONB NOT NULL,
	source_event_time TIMESTAMPTZ NOT NULL,
	source_event_id TEXT NOT NULL,
	updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
	UNIQUE (ico, place_of_care_id)
);

-- One row per distinct content, never rewritten.
CREATE TABLE provider_versions (
	natural_key TEXT NOT NULL REFERENCES providers (natural_key),
	version INTEGER NOT NULL CHECK (version >= 1),
	content_hash TEXT NOT NULL,
	provider_json JSONB NOT NULL,
	source_event_time TIMESTAMPTZ NOT NULL,
	source_event_id TEXT NOT NULL,
	created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
	PRIMARY KEY (natural_key, version)
);

-- Transactional outbox: provider.upserted events are written with the state change and sent afterwards.
CREATE TABLE outbox (
	id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
	natural_key TEXT NOT NULL,
	version INTEGER NOT NULL,
	event_id TEXT NOT NULL UNIQUE,
	event_json JSONB NOT NULL,
	created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
	sent_at TIMESTAMPTZ,
	UNIQUE (natural_key, version)
);

CREATE INDEX outbox_unsent_idx ON outbox (natural_key) WHERE sent_at IS NULL;
