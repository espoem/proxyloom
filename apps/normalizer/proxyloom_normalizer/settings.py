"""Runtime configuration for the normalizer."""

from functools import lru_cache

from pydantic import Field, PostgresDsn
from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
	model_config = SettingsConfigDict(env_prefix="", case_sensitive=False)

	aws_endpoint_url: str | None = Field(default=None)
	aws_region: str = Field(default="eu-north-1")
	event_bus_name: str = Field(default="default")
	database_url: PostgresDsn = Field(
		default=PostgresDsn("postgresql://proxyloom:proxyloom@localhost:5432/proxyloom"),
		description="Postgres connection URL. Add ?sslmode=require for RDS.",
	)


@lru_cache(maxsize=1)
def get_settings() -> Settings:
	return Settings()
