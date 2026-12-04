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
		description=(
			"Postgres connection URL. On RDS use ?sslmode=verify-full&sslrootcert=<RDS CA bundle> and leave the "
			"password out: DATABASE_PASSWORD_PARAMETER supplies it."
		),
	)
	database_password_parameter: str | None = Field(
		default=None,
		# The regex engine anchors `$` at the very end of the text, so a trailing newline does not match.
		pattern=r"^/proxyloom/[A-Za-z0-9_.-]{1,100}$",
		description=(
			"SSM SecureString holding the database password. Lambda cannot take an ssm-secure value in its "
			"environment, so the function reads it when it starts. Unset: the password in DATABASE_URL is used."
		),
	)


@lru_cache(maxsize=1)
def get_settings() -> Settings:
	return Settings()
