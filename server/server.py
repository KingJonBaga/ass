"""Starts the NURTURA server: static site + JSON API.
Run with: py server/server.py  (or double-click start.bat)
Uses port 3000 if it is free, otherwise the next free port, and opens the browser."""
import errno
import os
import socket
import sys
import threading
import webbrowser
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))  # lets the modules import each other

from app import MAX_BODY_BYTES, create_app  # noqa: E402
from db import open_database  # noqa: E402

FIRST_PORT = int(os.environ.get("PORT") or 3000)
TRIES = 10
HOST = "127.0.0.1"


class Server(ThreadingHTTPServer):
    daemon_threads = True  # one thread per connection, so an idle browser connection can't block the others
    # On Windows, the usual "reuse address" option lets a second server open a port that is already in use:
    # an old server and a new one then both listen on 3000, and the browser can reach the old one (missing
    # pages and API routes, "Not found"). Windows takes the port exclusively instead, so a busy port is
    # reported as busy and the next free port is used.
    allow_reuse_address = os.name != "nt"

    def server_bind(self):
        if os.name == "nt" and hasattr(socket, "SO_EXCLUSIVEADDRUSE"):
            self.socket.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
        super().server_bind()


class Handler(BaseHTTPRequestHandler):
    timeout = 15  # seconds to wait for a request before closing an idle connection

    def _dispatch(self, method):
        length = int(self.headers.get("Content-Length") or 0)
        if length > MAX_BODY_BYTES:
            self._send(413, "application/json; charset=utf-8", b'{"error": "Request body too large"}', {})
            return
        raw_body = self.rfile.read(length) if length else b""
        headers = {key.lower(): value for key, value in self.headers.items()}
        with self.server.lock:  # the database connection is shared, so run one request at a time
            status, content_type, body, extra = self.server.app.handle(method, self.path, headers, raw_body)
        self._send(status, content_type, body, extra)

    def _send(self, status, content_type, body, extra):
        self.send_response(status)
        if content_type:
            self.send_header("Content-Type", content_type)
        for name, value in extra.items():
            self.send_header(name, value)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def do_GET(self):
        self._dispatch("GET")

    def do_HEAD(self):
        self._dispatch("HEAD")

    def do_POST(self):
        self._dispatch("POST")

    def do_PATCH(self):
        self._dispatch("PATCH")

    def do_DELETE(self):
        self._dispatch("DELETE")

    def do_OPTIONS(self):
        self._dispatch("OPTIONS")

    def log_message(self, format, *args):
        pass  # keep the terminal quiet, as before


def is_port_busy(error):
    # 10048: in use; 10013: refused because another program holds the port exclusively (Windows).
    return error.errno in (errno.EADDRINUSE, errno.EACCES, 10048, 10013) or getattr(error, "winerror", None) in (10048, 10013)


def main():
    db = open_database()
    app = create_app(db)

    server = None
    port = FIRST_PORT
    for attempt in range(TRIES):
        port = FIRST_PORT + attempt
        try:
            server = Server((HOST, port), Handler)
            break
        except OSError as error:
            if not is_port_busy(error):
                print(f"Could not start the server: {error}")
                sys.exit(1)
    if server is None:
        print(f"Could not start the server: ports {FIRST_PORT}-{FIRST_PORT + TRIES - 1} are all busy.")
        sys.exit(1)

    server.app = app
    server.lock = threading.Lock()
    url = f"http://localhost:{port}"
    print(f"NURTURA server running at {url}")
    if port != FIRST_PORT:
        print(f"(Port {FIRST_PORT} was busy, so {port} is in use.)")
    if not os.environ.get("NO_OPEN"):
        webbrowser.open(url)  # opens the default browser
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
