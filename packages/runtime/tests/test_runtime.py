"""Tests for the shared runtime helpers."""

from __future__ import annotations

from pathlib import Path
from unittest.mock import MagicMock, patch

import pytest

from proxyloom_runtime import db
from proxyloom_runtime.eventbridge import PutEventsError, put_events_checked
from proxyloom_runtime.telemetry import build_tracer_provider, context_from_traceparent, current_traceparent

TRACE_ID = "0af7651916cd43dd8448eb211c80319c"

# A throwaway self-signed certificate (CN=test-ca), only so ssl can load a CA file.
_SELF_SIGNED_CA = """-----BEGIN CERTIFICATE-----
MIIC5jCCAc6gAwIBAgIUa8DVRBg6ny5p+AZa2E1gZiYFPuUwDQYJKoZIhvcNAQEL
BQAwEjEQMA4GA1UEAwwHdGVzdC1jYTAgFw0yNjEyMDQyMTA5NTRaGA8yMTI2MTEx
MDIxMDk1NFowEjEQMA4GA1UEAwwHdGVzdC1jYTCCASIwDQYJKoZIhvcNAQEBBQAD
ggEPADCCAQoCggEBALr0y6QznHoCtwlNH3T0VCNOKBBojw0z56oTijEzYLkdWt21
aGchcn2Z8RVIBLfXGwAA8Ls4wJuG4NyQNbqOgA6cW9zo7sb20I6n9IbA7twDRnP0
4H1W4AbCg7DVAStyq3sneg64JWfgWaGt3tbIertgkVpbPGQX//0i8M/OSDPoxvpF
Jtxm/mUQ+oHc4eSM4dLAmjsL+dk4wROcqvVJTbVKqAtsAJNRn/y9kDHaxNfYnAsj
XR4uegJAzPFEH/j5mr8i89DMQbdkvmHAcTmdO1ExJesbVZI5Fno9LL6UkQmHKNA9
hXSW6G32wfM4FR3H3yOPesGmLZ2PlvaltOW/Yc0CAwEAAaMyMDAwHQYDVR0OBBYE
FICmtnPQ3v78lsMwJn4Zj92dYMNXMA8GA1UdEwEB/wQFMAMBAf8wDQYJKoZIhvcN
AQELBQADggEBAIrmccB3iE6vtUGU1Fr5xsG82FGv5R3UowFxuKsqzI3e9qHDOgJ6
S7xTUoTHx39amGO/MCEvPK8USbDzX8930kw7Xm32TbqEkKG+e0b0+iVFYFnMAbyN
XQXNfef5hOPYKIHkgLqcLKezvdilXSy4QdA3D4njnnFyvY9k4mvF5oWCrrIyG8GS
Yz10yrM7YjP2BhIl09vRsfNtmZfQ29sNCb8k7JZVmmmn3Ng4glJJTkqJieC6mVKf
NVDXLmSwAiOJfYwGfotRhmx3ZHIJ6d6es4cydVlMeKsLr5528zRsU9yDab1hHGVs
lbjKIKyfacB4o+oXD59OrgdHXRfULLFz20U=
-----END CERTIFICATE-----
"""


def _entries(count: int) -> list[dict[str, str]]:
	return [{"Detail": str(n)} for n in range(count)]


def test_put_events_is_chunked_by_ten_in_order() -> None:
	client = MagicMock()
	client.put_events.return_value = {"FailedEntryCount": 0}
	put_events_checked(client, _entries(25))
	sizes = [len(call.kwargs["Entries"]) for call in client.put_events.call_args_list]
	assert sizes == [10, 10, 5]
	sent = [e["Detail"] for call in client.put_events.call_args_list for e in call.kwargs["Entries"]]
	assert sent == [str(n) for n in range(25)]


def test_no_entries_makes_no_call() -> None:
	client = MagicMock()
	put_events_checked(client, [])
	client.put_events.assert_not_called()


def test_failed_entry_count_raises_and_stops() -> None:
	client = MagicMock()
	client.put_events.return_value = {"FailedEntryCount": 1}
	with pytest.raises(PutEventsError):
		put_events_checked(client, _entries(15))
	assert client.put_events.call_count == 1


def test_traceparent_round_trip_keeps_the_trace_id() -> None:
	tracer = build_tracer_provider("test").get_tracer("test")
	incoming = f"00-{TRACE_ID}-b7ad6b7169203331-01"
	with tracer.start_as_current_span("s", context=context_from_traceparent(incoming)):
		outgoing = current_traceparent()
	assert outgoing is not None
	assert outgoing.split("-")[1] == TRACE_ID
	assert outgoing != incoming


def test_absent_or_malformed_traceparent_yields_no_parent() -> None:
	assert context_from_traceparent(None) is None
	tracer = build_tracer_provider("test").get_tracer("test")
	with tracer.start_as_current_span("s", context=context_from_traceparent("garbage")):
		emitted = current_traceparent()
	assert emitted is not None
	assert emitted.split("-")[1] != TRACE_ID


def test_exporter_is_attached_only_when_configured(monkeypatch: pytest.MonkeyPatch) -> None:
	for name in ("OTEL_EXPORTER_OTLP_ENDPOINT", "OTEL_EXPORTER_OTLP_TRACES_ENDPOINT"):
		monkeypatch.delenv(name, raising=False)
	assert not build_tracer_provider("x")._active_span_processor._span_processors
	monkeypatch.setenv("OTEL_EXPORTER_OTLP_ENDPOINT", "http://127.0.0.1:1")
	provider = build_tracer_provider("x")
	assert len(provider._active_span_processor._span_processors) == 1
	provider.shutdown()


def test_connect_maps_a_postgres_dsn_once_for_every_service() -> None:
	from unittest.mock import patch

	from proxyloom_runtime.db import connect

	dsn = MagicMock()
	dsn.hosts.return_value = [{"username": "user%40x", "password": "p%3A", "host": "db", "port": 5433}]
	dsn.query_params.return_value = [("sslmode", "require")]
	dsn.path = "/proxyloom"
	with patch("proxyloom_runtime.db.pg8000.connect", return_value="connection") as pg_connect:
		assert connect(dsn) == "connection"
	assert pg_connect.call_args.kwargs == {
		"user": "user@x",
		"password": "p:",
		"host": "db",
		"port": 5433,
		"database": "proxyloom",
		"ssl_context": True,
	}


def test_contracts_version_reads_the_installed_distribution() -> None:
	from importlib.metadata import version

	from proxyloom_runtime.contracts import contracts_version

	assert contracts_version() == version("proxyloom-contracts")


def test_connect_replaces_the_dsn_password_with_the_one_given() -> None:
	from unittest.mock import patch

	from proxyloom_runtime.db import connect

	dsn = MagicMock()
	dsn.hosts.return_value = [{"username": "user", "password": None, "host": "db", "port": None}]
	dsn.query_params.return_value = []
	dsn.path = "/proxyloom"
	with patch("proxyloom_runtime.db.pg8000.connect", return_value="connection") as pg_connect:
		connect(dsn, password="se:cret/ pass")
	assert pg_connect.call_args.kwargs["password"] == "se:cret/ pass"
	assert pg_connect.call_args.kwargs["ssl_context"] is None


def test_connect_pins_the_ca_file_and_verifies_the_host_only_for_verify_full(tmp_path: Path) -> None:
	import ssl
	from unittest.mock import patch

	from proxyloom_runtime.db import connect

	pem = tmp_path / "ca.pem"
	pem.write_text(_SELF_SIGNED_CA)
	seen: dict[str, ssl.SSLContext] = {}
	for mode in ("verify-full", "verify-ca"):
		dsn = MagicMock()
		dsn.hosts.return_value = [{"username": "u", "password": "p", "host": "db", "port": 5432}]
		dsn.query_params.return_value = [("sslmode", mode), ("sslrootcert", str(pem))]
		dsn.path = "/proxyloom"
		with patch("proxyloom_runtime.db.pg8000.connect", return_value="connection") as pg_connect:
			connect(dsn)
		seen[mode] = pg_connect.call_args.kwargs["ssl_context"]
	assert seen["verify-full"].check_hostname is True
	assert seen["verify-full"].verify_mode == ssl.CERT_REQUIRED
	assert seen["verify-ca"].check_hostname is False
	assert seen["verify-ca"].verify_mode == ssl.CERT_REQUIRED


@pytest.mark.parametrize("mode", ["verify-ca", "verify-full"])
def test_connect_refuses_a_verifying_sslmode_without_a_ca_file(mode: str) -> None:
	from unittest.mock import patch

	from proxyloom_runtime.db import connect

	dsn = MagicMock()
	dsn.hosts.return_value = [{"username": "u", "password": "p", "host": "db", "port": 5432}]
	dsn.query_params.return_value = [("sslmode", mode)]
	dsn.path = "/proxyloom"
	with patch("proxyloom_runtime.db.pg8000.connect") as pg_connect, pytest.raises(ValueError, match="sslrootcert"):
		connect(dsn)
	pg_connect.assert_not_called()


@pytest.fixture
def fresh_password_cache() -> None:
	db.read_password.cache_clear()


def test_the_password_comes_from_the_ssm_parameter_once_per_environment(fresh_password_cache: None) -> None:
	ssm = MagicMock()
	ssm.get_parameter.return_value = {"Parameter": {"Value": "s3cret/:@\n"}}
	url = MagicMock()
	with (
		patch("proxyloom_runtime.db.boto3.client", return_value=ssm) as client,
		patch("proxyloom_runtime.db.connect", return_value="connection") as connect,
	):
		for _ in range(2):
			assert db.connect_with_ssm_password(
				url, parameter="/proxyloom/database-password", region="eu-north-1", endpoint_url="http://127.0.0.1:4566"
			)
	client.assert_called_once_with("ssm", region_name="eu-north-1", endpoint_url="http://127.0.0.1:4566")
	ssm.get_parameter.assert_called_once_with(Name="/proxyloom/database-password", WithDecryption=True)
	assert connect.call_args.kwargs == {"password": "s3cret/:@"}


def test_without_a_parameter_the_dsn_password_is_used_and_no_aws_call_is_made(fresh_password_cache: None) -> None:
	with patch("proxyloom_runtime.db.boto3.client") as client, patch("proxyloom_runtime.db.connect") as connect:
		db.connect_with_ssm_password(MagicMock(), parameter=None, region="eu-north-1")
	client.assert_not_called()
	assert connect.call_args.kwargs == {}
