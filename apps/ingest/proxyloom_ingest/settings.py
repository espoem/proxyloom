"""Runtime configuration for the ingest service."""

from functools import lru_cache

from pydantic import Field
from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
	model_config = SettingsConfigDict(env_prefix="", case_sensitive=False)

	aws_endpoint_url: str | None = Field(default=None, description="Local floci endpoint URL.")
	aws_region: str = Field(default="eu-north-1")
	s3_bucket: str = Field(default="proxyloom-raw")
	event_bus_name: str = Field(default="default")
	ssm_parameter_name: str = Field(default="/proxyloom/ingest-token")
	ingest_token: str | None = Field(default=None, description="Direct token override for tests.")
	rate_limit_per_minute: int = Field(default=60, ge=1)
	trusted_proxy_hops: int = Field(
		default=0,
		ge=0,
		le=10,
		description=(
			"Number of trusted reverse proxies in front of the service. 0 keys the rate limit on the TCP peer and "
			"ignores X-Forwarded-For; n takes the n-th entry from the right, which the nearest trusted proxy appended."
		),
	)
	max_clock_skew_seconds: int = Field(
		default=300,
		ge=0,
		le=86_400,
		description="How far ahead of this clock a batch's crawled_at may be.",
	)
	token_cache_ttl_seconds: int = Field(default=300, ge=0, le=3600, description="How long the SSM token is cached.")
	# One CloudEvent per record must fit the 256 KB EventBridge entry limit, so the body is capped below it.
	max_body_bytes: int = Field(default=200_000, ge=1, le=5_000_000)


@lru_cache(maxsize=1)
def get_settings() -> Settings:
	return Settings()
