"""Shared Postgres connection helper for the services that read or write the normalized state.

The argument is duck-typed: anything exposing ``hosts()``, ``query_params()`` and ``path`` as Pydantic's
``PostgresDsn`` does. Each app keeps its own ``Settings`` type without duplicating the driver wiring.
"""

from __future__ import annotations

import ssl
from functools import cache
from typing import Any, Final
from urllib.parse import unquote

import boto3  # type: ignore[import-untyped]
import pg8000  # type: ignore[import-untyped]

# The SSM SecureString names a service may read its database password from. The regex engine anchors `$` at the very
# end of the text, so a trailing newline does not match.
PASSWORD_PARAMETER_PATTERN: Final = r"^/proxyloom/[A-Za-z0-9_.-]{1,100}$"

_PLAINTEXT_SSLMODES = {"disable", "allow", "prefer"}
_VERIFYING_SSLMODES = {"verify-ca", "verify-full"}


def _ssl_context(params: dict[str, str]) -> ssl.SSLContext | bool | None:
	"""The TLS setting of a DSN: none, the system trust store, or a pinned CA file (RDS signs with its own CA)."""
	sslmode = params.get("sslmode", "disable")
	if sslmode in _PLAINTEXT_SSLMODES:
		return None
	root = params.get("sslrootcert")
	if root is None:
		if sslmode in _VERIFYING_SSLMODES:
			raise ValueError(f"sslmode={sslmode} needs sslrootcert")
		return True
	context = ssl.create_default_context(cafile=root)
	# verify-ca checks the chain only; verify-full also checks the host name.
	context.check_hostname = sslmode == "verify-full"
	return context


def connect(database_url: Any, *, password: str | None = None) -> Any:
	"""Open a pg8000 connection from a Postgres DSN.

	`password` replaces the DSN's password. It is for a secret that is read from SSM at start-up, so it never sits in an
	environment variable or in a DSN string.
	"""
	host = database_url.hosts()[0]
	return pg8000.connect(
		user=unquote(host["username"] or ""),
		password=password if password is not None else unquote(host["password"] or ""),
		host=host["host"] or "localhost",
		port=host["port"] or 5432,
		database=(database_url.path or "/").lstrip("/"),
		ssl_context=_ssl_context(dict(database_url.query_params())),
	)


@cache
def read_password(region: str, endpoint_url: str | None, parameter: str) -> str:
	"""The SecureString value, read once per execution environment (a rotated password needs a cold start)."""
	kwargs: dict[str, Any] = {"region_name": region}
	if endpoint_url:
		kwargs["endpoint_url"] = endpoint_url
	response = boto3.client("ssm", **kwargs).get_parameter(Name=parameter, WithDecryption=True)
	# A value stored from a file ends in a newline; RDS never accepts one in a master password, so it is not part of it.
	return str(response["Parameter"]["Value"]).rstrip("\r\n")


def connect_with_ssm_password(
	database_url: Any, *, parameter: str | None, region: str, endpoint_url: str | None = None
) -> Any:
	"""Open the connection, taking the password from the SSM SecureString `parameter` when one is named.

	Lambda cannot take an `ssm-secure` value in its environment, so a function reads it when it starts. Unset: the
	password in the DSN is used (a local database).
	"""
	if parameter is None:
		return connect(database_url)
	return connect(database_url, password=read_password(region, endpoint_url, parameter))
