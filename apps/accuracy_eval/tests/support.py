"""Loopback HTTP server for the recorded ground-truth excerpts, shared by unit and seam tests."""

from __future__ import annotations

import threading
from collections.abc import Iterator
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import ClassVar

FIXTURES = Path(__file__).parent / "fixtures"
CSV_CONTENT_TYPE = "text/csv"
XLSX_CONTENT_TYPE = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"


class Handler(BaseHTTPRequestHandler):
	protocol_version = "HTTP/1.1"
	flaky_calls: ClassVar[int] = 0
	paths: ClassVar[list[str]] = []
	lock: ClassVar[threading.Lock] = threading.Lock()

	def log_message(self, format: str, *args: object) -> None:
		return

	def _send(self, body: bytes, content_type: str) -> None:
		self.send_response(200)
		self.send_header("Content-Type", content_type)
		self.send_header("Content-Length", str(len(body)))
		self.end_headers()
		self.wfile.write(body)

	def do_GET(self) -> None:
		with type(self).lock:
			type(self).paths.append(self.path)
		if self.path == "/nrpzs.csv":
			self._send((FIXTURES / "nrpzs-places.csv").read_bytes(), CSV_CONTENT_TYPE)
		elif self.path == "/ema.xlsx":
			self._send((FIXTURES / "ema-medicines.xlsx").read_bytes(), XLSX_CONTENT_TYPE)
		elif self.path == "/wrong-type":
			self._send((FIXTURES / "nrpzs-places.csv").read_bytes(), "text/plain")
		elif self.path == "/stream-no-length":
			# Close-delimited body: the declared-size pre-check cannot fire, only the streaming cap can.
			self.send_response(200)
			self.send_header("Content-Type", CSV_CONTENT_TYPE)
			self.send_header("Connection", "close")
			self.end_headers()
			self.wfile.write((FIXTURES / "nrpzs-places.csv").read_bytes())
			self.close_connection = True
		elif self.path in ("/not-found", "/forbidden"):
			self.send_error(404 if self.path == "/not-found" else 403)
		elif self.path == "/redirect":
			self.send_response(301)
			self.send_header("Location", "/nrpzs.csv")
			self.send_header("Content-Length", "0")
			self.end_headers()
		elif self.path == "/flaky":
			with type(self).lock:
				type(self).flaky_calls += 1
				first = type(self).flaky_calls == 1
			if first:
				self.send_response(503)
				self.send_header("Content-Length", "0")
				self.end_headers()
				return
			self._send((FIXTURES / "nrpzs-places.csv").read_bytes(), CSV_CONTENT_TYPE)
		else:
			self.send_error(404)


@contextmanager
def ground_truth_server() -> Iterator[str]:
	"""Start the fixture site on a free loopback port and yield its origin."""
	Handler.flaky_calls = 0
	Handler.paths = []
	server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
	thread = threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.005}, daemon=True)
	thread.start()
	try:
		yield f"http://127.0.0.1:{server.server_address[1]}"
	finally:
		server.shutdown()
		server.server_close()
		thread.join(timeout=5)
