"""Real HTTP transport tests for Jev decisions with a local mocked server."""

import email.utils
import http.server
import json
import threading
import time
from copy import deepcopy

import pytest

from jev_gate import client, constants


class _Handler(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *args):
        pass

    def do_POST(self):
        length = int(self.headers.get("Content-Length") or 0)
        body = self.rfile.read(length)
        server = self.server
        with server.lock:
            server.requests.append(
                {
                    "path": self.path,
                    "headers": {k.lower(): v for k, v in self.headers.items()},
                    "body": json.loads(body),
                    "port": self.client_address[1],
                    "at": time.monotonic(),
                }
            )
            attempt = len(server.requests)
        status, payload, extra_headers, delay = server.scenario(attempt, server.requests)
        if delay:
            time.sleep(delay)
        if isinstance(payload, (dict, list)):
            raw = json.dumps(payload).encode()
        elif isinstance(payload, str):
            raw = payload.encode()
        else:
            raw = payload
        headers = {"Content-Type": "application/json", "Content-Length": str(len(raw))}
        headers.update(extra_headers or {})
        try:
            self.send_response(status)
            for key, value in headers.items():
                self.send_header(key, value)
            self.end_headers()
            self.wfile.write(raw)
            self.wfile.flush()
        except OSError:
            pass


class LocalServer:
    def __init__(self, scenario):
        self.httpd = http.server.ThreadingHTTPServer(("127.0.0.1", 0), _Handler)
        self.httpd.daemon_threads = True
        self.httpd.scenario = scenario
        self.httpd.requests = []
        self.httpd.lock = threading.Lock()
        self.thread = threading.Thread(target=self.httpd.serve_forever, daemon=True)
        self.thread.start()

    @property
    def url(self):
        return f"http://127.0.0.1:{self.httpd.server_address[1]}/api/alpha/decisions"

    @property
    def requests(self):
        return self.httpd.requests

    def close(self):
        self.httpd.shutdown()
        self.httpd.server_close()
        self.thread.join(2)


def ok_payload(answer=0.8, model="typesafe/jev-1.13-20260917"):
    return {
        "model": model,
        "answers": {"p": {"type": "noul", "noul": answer}},
        "usage": {"total_tokens": 11},
    }


def error_payload(error_type="rate_limit_error", nested=True, message="slow down"):
    inner = {"error": {"error_type": error_type, "message": message}}
    if nested:
        return {
            "error": {
                "type": "upstream_error",
                "message": json.dumps(inner),
            }
        }
    return inner


def make_cfg(url, **overrides):
    cfg = deepcopy(constants.DEFAULTS)
    cfg.update(endpoint=url, judge_timeout_seconds=2.0)
    cfg.update(overrides)
    return cfg


@pytest.fixture
def transport(monkeypatch, tmp_path):
    from agent import secret_scope

    client._close_connections()
    home = tmp_path / "home"
    home.mkdir()
    monkeypatch.setenv("HERMES_HOME", str(home))
    secrets = {"OPENROUTER_API_KEY": "secret-key-for-tests-123"}
    monkeypatch.setattr(secret_scope, "get_secret", lambda name: secrets.get(name))
    yield secrets
    client._close_connections()


def q():
    return {"p": {"type": "noul", "instructions": "test"}}


def test_success_real_http_and_no_credential_in_result(transport):
    server = LocalServer(lambda attempt, reqs: (200, ok_payload(0.73), None, 0))
    try:
        result = client.decide({"task": "x"}, q(), make_cfg(server.url))
        assert result["answers"]["p"]["noul"] == 0.73
        assert result["requested_model"] == constants.MODEL
        assert result["resolved_model"] == constants.MODEL
        assert result["http_status"] == 200 and result["attempts"] == 1
        assert result["usage"] == {"total_tokens": 11}
        assert "secret-key-for-tests-123" not in json.dumps(result)
        assert len(server.requests) == 1
        request = server.requests[0]
        assert request["body"]["model"] == constants.MODEL
        assert request["body"]["state"] == {"task": "x"}
        assert request["headers"]["authorization"].startswith("Bearer ")
    finally:
        server.close()


@pytest.mark.parametrize("status", [408, 429, 500, 502, 503, 524, 529])
def test_one_retry_on_retryable_status_then_success(transport, status):
    def scenario(attempt, reqs):
        if attempt == 1:
            return status, error_payload("rate_limit_error"), None, 0
        return 200, ok_payload(0.66), None, 0

    server = LocalServer(scenario)
    try:
        result = client.decide({}, q(), make_cfg(server.url))
        assert result["answers"]["p"]["noul"] == 0.66
        assert result["attempts"] == 2 and result["http_status"] == 200
        assert len(server.requests) == 2
    finally:
        server.close()


def test_at_most_one_retry_when_server_keeps_failing(transport):
    server = LocalServer(lambda attempt, reqs: (500, error_payload("internal_error"), None, 0))
    try:
        with pytest.raises(client.Unavailable) as caught:
            client.decide({}, q(), make_cfg(server.url))
        exc = caught.value
        assert exc.disposition == "judge_unavailable_transport"
        assert exc.http_status == 500
        assert exc.error_type == "internal_error"
        assert "Judge HTTP 500" in str(exc)
        assert len(server.requests) == 2
    finally:
        server.close()


@pytest.mark.parametrize("status", [400, 401, 403, 404, 422])
def test_other_4xx_never_retried_even_with_transient_nested_type(transport, status):
    server = LocalServer(lambda attempt, reqs: (status, error_payload("rate_limit_error", nested=True), None, 0))
    try:
        with pytest.raises(client.Unavailable) as caught:
            client.decide({}, q(), make_cfg(server.url))
        exc = caught.value
        assert exc.http_status == status
        assert exc.error_type == "rate_limit_error"
        assert f"Judge HTTP {status}" in str(exc) and "rate_limit_error" in str(exc)
        assert exc.disposition == ("judge_unavailable_auth" if status in (401, 403) else "judge_unavailable_transport")
        assert len(server.requests) == 1
    finally:
        server.close()


def test_retry_after_numeric_is_respected(transport):
    def scenario(attempt, reqs):
        if attempt == 1:
            return 429, error_payload("rate_limit_error"), {"Retry-After": "0.15"}, 0
        return 200, ok_payload(), None, 0

    server = LocalServer(scenario)
    try:
        started = time.monotonic()
        result = client.decide({}, q(), make_cfg(server.url))
        elapsed = time.monotonic() - started
        assert result["answers"]["p"]["noul"] == 0.8
        assert len(server.requests) == 2
        assert server.requests[1]["at"] - server.requests[0]["at"] >= 0.12
        assert elapsed >= 0.12
    finally:
        server.close()


def test_retry_after_http_date_parser_and_deadline_refusal(transport):
    now = 1_800_000_000.25
    future = email.utils.format_datetime(
        __import__("datetime").datetime.fromtimestamp(now + 5, tz=__import__("datetime").timezone.utc)
    )
    seconds = client._retry_after_seconds(future, now=now)
    assert 4.0 <= seconds <= 5.1

    def scenario(attempt, reqs):
        return 429, error_payload("rate_limit_error"), {"Retry-After": "10"}, 0

    server = LocalServer(scenario)
    try:
        started = time.monotonic()
        with pytest.raises(client.Unavailable) as caught:
            client.decide({}, q(), make_cfg(server.url, judge_timeout_seconds=0.4))
        elapsed = time.monotonic() - started
        assert caught.value.http_status == 429
        assert len(server.requests) == 1
        assert elapsed < 0.4
    finally:
        server.close()


def test_shared_deadline_bounds_wait_and_second_attempt(transport):
    def scenario(attempt, reqs):
        if attempt == 1:
            return 429, error_payload("rate_limit_error"), {"Retry-After": "0.05"}, 0
        return 200, ok_payload(), None, 1.5

    server = LocalServer(scenario)
    try:
        started = time.monotonic()
        with pytest.raises(client.Unavailable) as caught:
            client.decide({}, q(), make_cfg(server.url, judge_timeout_seconds=0.35))
        elapsed = time.monotonic() - started
        assert caught.value.disposition == "judge_unavailable_timeout"
        assert elapsed < 0.9
        assert len(server.requests) in (1, 2)
        pending = [t for t in threading.enumerate() if t.name.startswith("jev-decision")]
        assert len(pending) <= 2
        for thread in pending:
            thread.join(0.5)
        assert not any(thread.is_alive() for thread in pending)
    finally:
        server.close()


def test_connection_reused_per_home_and_credential_scope(transport, monkeypatch, tmp_path):
    secrets = transport
    server = LocalServer(lambda attempt, reqs: (200, ok_payload(), None, 0))
    try:
        cfg = make_cfg(server.url)
        client.decide({}, q(), cfg)
        client.decide({}, q(), cfg)
        ports = [row["port"] for row in server.requests]
        assert len(server.requests) == 2 and ports[0] == ports[1]

        other_home = tmp_path / "other-home"
        other_home.mkdir()
        monkeypatch.setenv("HERMES_HOME", str(other_home))
        client.decide({}, q(), cfg)
        assert server.requests[2]["port"] != ports[0]

        monkeypatch.setenv("HERMES_HOME", str(tmp_path / "home"))
        secrets["OPENROUTER_API_KEY"] = "different-secret-key-456"
        client.decide({}, q(), cfg)
        assert server.requests[3]["port"] != ports[0]
    finally:
        server.close()


def test_contended_pool_cannot_overrun_caller_deadline(transport):
    server = LocalServer(lambda attempt, reqs: (200, ok_payload(), None, 0))
    timer = None
    try:
        cfg = make_cfg(server.url)
        client.decide({}, q(), cfg)
        entry = next(iter(client._pool.values()))
        entry["lock"].acquire()
        timer = threading.Timer(0.5, entry["lock"].release)
        timer.start()
        started = time.monotonic()
        with pytest.raises(client.Unavailable):
            client.decide({}, q(), cfg, timeout=0.08)
        assert time.monotonic() - started < 0.3
        assert len(server.requests) == 1
    finally:
        if timer is not None:
            timer.join()
        server.close()


def test_transport_ignoring_timeout_cannot_block_caller(transport, monkeypatch):
    release = threading.Event()

    class SlowConnection:
        sock = None

        def request(self, *args, **kwargs):
            pass

        def getresponse(self):
            release.wait(0.5)
            raise TimeoutError()

        def close(self):
            pass

    monkeypatch.setattr(client, "_new_connection", lambda *args: SlowConnection())
    started = time.monotonic()
    try:
        with pytest.raises(client.Unavailable):
            client.decide({}, q(), make_cfg("https://openrouter.ai/api/alpha/decisions"), timeout=0.08)
        assert time.monotonic() - started < 0.3
        assert all(value <= 2 for value in client._inflight.values())
    finally:
        release.set()
        for thread in threading.enumerate():
            if thread.name == "jev-decision":
                thread.join(1)


def test_credential_not_leaked_in_transport_error(transport):
    key = transport["OPENROUTER_API_KEY"]
    server = LocalServer(lambda attempt, reqs: (503, {"error": {"type": "service_unavailable"}}, None, 0))
    try:
        with pytest.raises(client.Unavailable) as caught:
            client.decide({}, q(), make_cfg(server.url))
        text = str(caught.value) + repr(caught.value)
        assert key not in text
        assert caught.value.http_status == 503
        assert caught.value.error_type == "service_unavailable"
    finally:
        server.close()
