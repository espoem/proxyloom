"""The database password comes from SSM when the function is configured so, and the setting rejects hostile names."""

from __future__ import annotations

from unittest.mock import MagicMock, patch

import pytest
from pydantic import ValidationError

from proxyloom_normalizer import db, migrate
from proxyloom_normalizer.settings import Settings, get_settings
from proxyloom_runtime import db as runtime_db

URL = "postgresql://proxyloom@db.example:5432/proxyloom?sslmode=require"


def _settings(**overrides: object) -> Settings:
	return Settings(database_url=URL, **overrides)  # type: ignore[arg-type]


@pytest.fixture(autouse=True)
def _fresh_password_cache() -> None:
	runtime_db.read_password.cache_clear()


def test_connect_reads_the_password_from_the_ssm_parameter_once_per_environment() -> None:
	ssm = MagicMock()
	ssm.get_parameter.return_value = {"Parameter": {"Value": "s3cret/:@"}}
	settings = _settings(database_password_parameter="/proxyloom/database-password")
	with (
		patch("proxyloom_runtime.db.boto3.client", return_value=ssm) as client,
		patch("proxyloom_runtime.db.connect", return_value="connection") as connect,
	):
		assert db.connect(settings) == "connection"
		assert db.connect(settings) == "connection"
	client.assert_called_once()
	ssm.get_parameter.assert_called_once_with(Name="/proxyloom/database-password", WithDecryption=True)
	assert connect.call_args.kwargs == {"password": "s3cret/:@"}


def test_a_password_stored_from_a_file_loses_its_trailing_newline_and_nothing_else() -> None:
	ssm = MagicMock()
	ssm.get_parameter.return_value = {"Parameter": {"Value": " s3cret/:@ \n"}}
	settings = _settings(database_password_parameter="/proxyloom/database-password")
	with (
		patch("proxyloom_runtime.db.boto3.client", return_value=ssm),
		patch("proxyloom_runtime.db.connect", return_value="connection") as connect,
	):
		db.connect(settings)
	assert connect.call_args.kwargs == {"password": " s3cret/:@ "}


def test_connect_without_a_parameter_uses_the_password_in_the_url_and_calls_no_aws() -> None:
	with (
		patch("proxyloom_runtime.db.boto3.client") as client,
		patch("proxyloom_runtime.db.connect", return_value="connection") as connect,
	):
		assert db.connect(_settings()) == "connection"
	client.assert_not_called()
	assert connect.call_args.kwargs == {}


@pytest.mark.parametrize(
	"name",
	[
		"",
		"/proxyloom/",
		"proxyloom/database-password",
		"/teleward/database-password",
		"/proxyloom/database-password\n",
		"/proxyloom/database\x01password",
		"/proxyloom/database\x7fpassword",
		"/proxyloom/database\x85password",
		"/proxyloom/ ",
		"/proxyloom/a/b",
		"/proxyloom/" + "a" * 101,
	],
)
def test_the_password_parameter_name_must_be_one_proxyloom_parameter(name: str) -> None:
	with pytest.raises(ValidationError):
		_settings(database_password_parameter=name)


def test_the_migration_lambda_applies_pending_migrations_and_reports_them(monkeypatch: pytest.MonkeyPatch) -> None:
	conn = MagicMock()
	monkeypatch.setenv("DATABASE_URL", URL)
	get_settings.cache_clear()
	with (
		patch("proxyloom_normalizer.migrate.connect", return_value=conn),
		patch("proxyloom_normalizer.migrate.apply_migrations", return_value=["0001_init.sql"]) as apply,
	):
		assert migrate.lambda_handler({}, None) == {"applied": ["0001_init.sql"]}
	apply.assert_called_once_with(conn)
	conn.close.assert_called_once()
	get_settings.cache_clear()
