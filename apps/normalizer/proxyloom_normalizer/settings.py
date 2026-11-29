"""Runtime configuration for the normalizer."""

from functools import lru_cache

from pydantic import Field
from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
	model_config = SettingsConfigDict(env_prefix="", case_sensitive=False)

	aws_endpoint_url: str | None = Field(default=None)
	aws_region: str = Field(default="eu-north-1")
	event_bus_name: str = Field(default="default")
	database_url: str | None = Field(default=None)
	pg_host: str = Field(default="localhost")
	pg_port: int = Field(default=5432)
	pg_user: str = Field(default="proxyloom")
	pg_password: str = Field(default="proxyloom")
	pg_database: str = Field(default="proxyloom")

	@property
	def db_dsn(self) -> str:
		if self.database_url:
			return self.database_url
		return (
			f"host={self.pg_host} port={self.pg_port} user={self.pg_user} "
			f"password={self.pg_password} dbname={self.pg_database}"
		)


@lru_cache(maxsize=1)
def get_settings() -> Settings:
	return Settings()
