"""Runtime configuration for the normalizer."""

from functools import lru_cache

from pydantic import Field, PostgresDsn
from pydantic_settings import BaseSettings, SettingsConfigDict

from proxyloom_runtime.db import PASSWORD_PARAMETER_PATTERN


class Settings(BaseSettings):
	model_config = SettingsConfigDict(env_prefix="", case_sensitive=False)

	aws_endpoint_url: str | None = Field(default=None)
	aws_region: str = Field(default="eu-north-1")
	event_bus_name: str = Field(default="default")
	database_url: PostgresDsn = Field(
		default=PostgresDsn("postgresql://proxyloom:proxyloom@localhost:5432/proxyloom"),
		description=(
			"Postgres connection URL. On RDS use ?sslmode=verify-full&sslrootcert=<RDS CA bundle> and leave the "
			"password out: DATABASE_PASSWORD_PARAMETER supplies it."
		),
	)
	database_password_parameter: str | None = Field(
		default=None,
		pattern=PASSWORD_PARAMETER_PATTERN,
		description=(
			"SSM SecureString holding the database password. Lambda cannot take an ssm-secure value in its "
			"environment, so the function reads it when it starts. Unset: the password in DATABASE_URL is used."
		),
	)


@lru_cache(maxsize=1)
def get_settings() -> Settings:
	return Settings()
