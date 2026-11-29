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
	host: str = Field(default="0.0.0.0")
	port: int = Field(default=8080)


@lru_cache(maxsize=1)
def get_settings() -> Settings:
	return Settings()
