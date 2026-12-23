"""Structured decisions, validated answers and a hard caller deadline."""

import email.utils
import hashlib
import http.client
import json
import math
import socket
import ssl
import threading
import time
from datetime import timezone
from urllib.parse import urlsplit

from .constants import POLICY_VERSION

_inflight = {}
_lock = threading.Lock()
_pool = {}
_pool_lock = threading.Lock()

_RETRY_STATUSES = {408, 429}


class Unavailable(RuntimeError):
    def __init__(self, disposition, reason, *, http_status=None, error_type=None):
        super().__init__(reason)
        self.disposition = disposition
        self.http_status = http_status
        self.error_type = error_type


def validate_answers(questions, answers):
    if not isinstance(answers, dict) or set(answers) != set(questions):
        raise Unavailable("judge_unavailable_parse", "Missing or unexpected answer keys")
    for key, question in questions.items():
        answer = answers[key]
        if not isinstance(answer, dict) or answer.get("type") != question["type"]:
            raise Unavailable("judge_unavailable_parse", "Invalid answer type")
        if question["type"] == "noul":
            value = answer.get("noul")
            if (
                isinstance(value, bool)
                or not isinstance(value, (int, float))
                or not math.isfinite(value)
                or not 0 <= value <= 1
            ):
                raise Unavailable("judge_unavailable_parse", "Invalid noul probability")
        elif question["type"] == "choice":
            options = question["criteria"]
            probabilities = answer.get("probabilities")
            if (
                answer.get("choice") not in options
                or not isinstance(probabilities, dict)
                or set(probabilities) != set(options)
            ):
                raise Unavailable("judge_unavailable_parse", "Invalid choice options")
            if any(
                isinstance(v, bool) or not isinstance(v, (int, float)) or not math.isfinite(v) or not 0 <= v <= 1
                for v in probabilities.values()
            ):
                raise Unavailable("judge_unavailable_parse", "Invalid choice probabilities")
            if not 0.98 <= sum(probabilities.values()) <= 1.02:
                raise Unavailable("judge_unavailable_parse", "Choice probabilities do not sum to one")
            if "confidence" in answer:
                value = answer["confidence"]
                if (
                    isinstance(value, bool)
                    or not isinstance(value, (int, float))
                    or not math.isfinite(value)
                    or not 0 <= value <= 1
                ):
                    raise Unavailable("judge_unavailable_parse", "Invalid choice confidence")
    return answers


def _error_type_from_payload(raw):
    """Return (error_type, message) from a possibly nested JSON error body."""
    message = None
    types = []

    def walk(value):
        nonlocal message
        if isinstance(value, dict):
            for key in ("error_type", "type"):
                candidate = value.get(key)
                if isinstance(candidate, str) and candidate and candidate not in ("error",):
                    types.append(candidate)
            error = value.get("error")
            if isinstance(error, dict):
                walk(error)
            elif isinstance(error, str) and error.lstrip().startswith(("{", "[")):
                try:
                    walk(json.loads(error))
                except (TypeError, ValueError):
                    pass
            for key in ("message", "detail"):
                text = value.get(key)
                if isinstance(text, str):
                    if text.lstrip().startswith(("{", "[")):
                        try:
                            walk(json.loads(text))
                            continue
                        except (TypeError, ValueError):
                            pass
                    if message is None:
                        message = text
        elif isinstance(value, list):
            for item in value:
                walk(item)

    try:
        walk(json.loads(raw))
    except (TypeError, ValueError, UnicodeDecodeError):
        pass
    error_type = types[-1] if types else None
    return error_type, message


def _is_transient_type(error_type):
    if not error_type:
        return False
    text = error_type.lower().replace("-", "_")
    return any(
        marker in text
        for marker in (
            "rate_limit",
            "overload",
            "timeout",
            "unavailable",
            "transient",
            "server_error",
            "internal_error",
            "api_error",
            "retry_later",
        )
    )


def _retryable_http(status, error_type):
    # Never retry other 4xx client errors, even when their body claims a transient type.
    if 400 <= status < 500:
        return status in _RETRY_STATUSES
    if 500 <= status <= 599:
        return True
    return _is_transient_type(error_type)


def _retry_after_seconds(value, now=None):
    if value is None:
        return None
    text = str(value).strip()
    if not text:
        return None
    try:
        seconds = float(text)
        if math.isfinite(seconds) and seconds >= 0:
            return seconds
    except ValueError:
        pass
    try:
        parsed = email.utils.parsedate_to_datetime(text)
    except (TypeError, ValueError, IndexError):
        return None
    if parsed is None:
        return None
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=timezone.utc)
    current = time.time() if now is None else now
    return max(0.0, parsed.timestamp() - current)


def _scope_key(home_key, endpoint, api_key):
    parts = urlsplit(endpoint)
    host = parts.hostname
    if parts.scheme not in ("http", "https") or not host:
        raise Unavailable("judge_unavailable_parse", "Invalid judge endpoint")
    port = parts.port or (443 if parts.scheme == "https" else 80)
    fingerprint = hashlib.sha256(api_key.encode()).hexdigest()
    return (home_key, parts.scheme, host, port, fingerprint), parts


def _new_connection(scheme, host, port, timeout):
    if scheme == "https":
        return http.client.HTTPSConnection(host, port, timeout=timeout, context=ssl.create_default_context())
    return http.client.HTTPConnection(host, port, timeout=timeout)


def _pool_entry(scope_key, scheme, host, port):
    with _pool_lock:
        entry = _pool.get(scope_key)
        if entry is None:
            entry = {"lock": threading.Lock(), "conn": None, "scheme": scheme, "host": host, "port": port}
            _pool[scope_key] = entry
        return entry


def _drop_connection(entry):
    conn = entry.get("conn")
    entry["conn"] = None
    if conn is not None:
        try:
            conn.close()
        except Exception:
            pass


def _close_connections():
    with _pool_lock:
        entries = list(_pool.values())
        _pool.clear()
    for entry in entries:
        with entry["lock"]:
            _drop_connection(entry)


def _response_error(status, raw, headers):
    error_type, message = _error_type_from_payload(raw)
    if status in (401, 403):
        disposition = "judge_unavailable_auth"
    elif status == 408:
        disposition = "judge_unavailable_timeout"
    else:
        disposition = "judge_unavailable_transport"
    reason = f"Judge HTTP {status}"
    if error_type:
        reason += f" error_type={error_type}"
    error = Unavailable(disposition, reason, http_status=status, error_type=error_type)
    return error, _retryable_http(status, error_type), _retry_after_seconds(headers.get("retry-after"))


def _decide_request(state, questions, cfg, *, timeout=None):
    from agent.secret_scope import get_secret
    from hermes_constants import hermes_home_key

    seconds = min(float(cfg["judge_timeout_seconds"]), timeout if timeout is not None else float("inf"))
    if seconds <= 0:
        raise Unavailable("judge_unavailable_timeout", "Total judge deadline exhausted")
    deadline = time.monotonic() + seconds
    body = json.dumps({"model": cfg["model"], "state": state, "questions": questions}, ensure_ascii=True).encode()
    if len(body) > cfg["max_state_chars"]:
        raise Unavailable("judge_unavailable_parse", "Judge state exceeds configured budget")
    try:
        key = get_secret("OPENROUTER_API_KEY")
    except Exception as exc:
        raise Unavailable("judge_unavailable_auth", "Profile credential unavailable") from exc
    if not key:
        raise Unavailable("judge_unavailable_auth", "Profile credential missing")
    home_key = hermes_home_key()
    scope_key, parts = _scope_key(home_key, cfg["endpoint"], key)
    path = parts.path or "/"
    if parts.query:
        path += "?" + parts.query
    headers = {
        "Authorization": "Bearer " + key,
        "Content-Type": "application/json",
        "Accept": "application/json",
    }
    started = time.monotonic()
    box = {}

    attempts = 0
    last_status = None
    while attempts < 2:
        attempts += 1
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise box.pop("error", None) or Unavailable("judge_unavailable_timeout", "Total judge deadline exhausted")
        port = parts.port or (443 if parts.scheme == "https" else 80)
        entry = _pool_entry(scope_key, parts.scheme, parts.hostname, port)
        error = None
        retryable = False
        retry_after = None
        raw = None
        status = None
        response_headers = {}
        if not entry["lock"].acquire(timeout=max(0.0, deadline - time.monotonic())):
            raise Unavailable("judge_unavailable_timeout", "Judge connection pool deadline exhausted")
        try:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise box.pop("error", None) or Unavailable(
                    "judge_unavailable_timeout", "Total judge deadline exhausted"
                )
            conn = entry.get("conn")
            if conn is None:
                conn = _new_connection(parts.scheme, parts.hostname, entry["port"], remaining)
                entry["conn"] = conn
            else:
                conn.timeout = remaining
                if conn.sock is not None:
                    conn.sock.settimeout(remaining)
            try:
                conn.request("POST", path, body=body, headers=headers)
                response = conn.getresponse()
                status = response.status
                response_headers = {name.lower(): value for name, value in response.getheaders()}
                raw = response.read(2_000_001)
                if len(raw) > 2_000_000 or response.will_close:
                    _drop_connection(entry)
                if time.monotonic() > deadline:
                    _drop_connection(entry)
                    raise Unavailable(
                        "judge_unavailable_timeout", "Judge hard deadline exceeded; late response discarded"
                    )
            except (socket.timeout, TimeoutError):
                _drop_connection(entry)
                error = Unavailable("judge_unavailable_timeout", "Judge socket timeout")
                retryable = True
            except (ssl.SSLError, http.client.HTTPException, OSError):
                _drop_connection(entry)
                error = Unavailable("judge_unavailable_transport", "Judge connection failed")
                retryable = True
        finally:
            entry["lock"].release()
        if error is None and status is not None:
            last_status = status
            if 200 <= status < 300:
                try:
                    payload = json.loads(raw)
                except (TypeError, ValueError, UnicodeDecodeError):
                    raise Unavailable("judge_unavailable_parse", "Judge returned invalid JSON")
                if isinstance(payload, dict) and payload.get("error") and not payload.get("answers"):
                    error, retryable, retry_after = _response_error(status, raw, response_headers)
                else:
                    box["payload"] = payload
            else:
                error, retryable, retry_after = _response_error(status, raw, response_headers)
        if error is None:
            break
        box["error"] = error
        if attempts < 2 and retryable:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise Unavailable("judge_unavailable_timeout", "Total judge deadline exhausted")
            delay = retry_after if retry_after is not None else 0.0
            if delay >= remaining:
                raise error
            if delay > 0:
                time.sleep(delay)
            if deadline - time.monotonic() <= 0:
                raise Unavailable("judge_unavailable_timeout", "Total judge deadline exhausted")
            continue
        raise error
    elapsed = time.monotonic() - started
    if elapsed > seconds:
        raise Unavailable("judge_unavailable_timeout", "Judge hard deadline exceeded; late response discarded")
    payload = box.get("payload")
    if not isinstance(payload, dict):
        raise Unavailable("judge_unavailable_parse", "Invalid decision envelope")
    answers = validate_answers(questions, payload.get("answers"))
    if not isinstance(payload.get("model"), str) or not payload["model"].startswith(cfg["model"]):
        raise Unavailable("judge_unavailable_parse", "Missing or unexpected resolved judge model")
    return {
        "answers": answers,
        "requested_model": cfg["model"],
        "resolved_model": payload.get("model"),
        "usage": payload.get("usage"),
        "elapsed_ms": round(elapsed * 1000),
        "request_bytes": body.decode(),
        "policy_version": POLICY_VERSION,
        "http_status": last_status,
        "attempts": attempts,
    }


def decide(state, questions, cfg, *, timeout=None):
    """Bound caller time even if DNS, TLS, or a peer ignores socket deadlines.

    At most two context-preserving workers per home may remain in flight. A timed
    out caller never accepts a late result and never starts an automatic resend.
    """
    from agent.memory_provider import spawn_context_thread
    from hermes_constants import hermes_home_key

    seconds = min(float(cfg["judge_timeout_seconds"]), timeout if timeout is not None else float("inf"))
    if seconds <= 0:
        raise Unavailable("judge_unavailable_timeout", "Total judge deadline exhausted")
    deadline = time.monotonic() + seconds
    home_key = hermes_home_key()
    box = {}
    with _lock:
        if _inflight.get(home_key, 0) >= 2:
            raise Unavailable("judge_unavailable_timeout", "Previous judge work is still running")
        _inflight[home_key] = _inflight.get(home_key, 0) + 1

    def run():
        try:
            box["result"] = _decide_request(state, questions, cfg, timeout=deadline - time.monotonic())
        except Unavailable as exc:
            box["error"] = exc
        except Exception:
            box["error"] = Unavailable("judge_unavailable_transport", "Judge transport failed")
        finally:
            with _lock:
                _inflight[home_key] -= 1

    try:
        worker = spawn_context_thread(run, name="jev-decision")
        worker.start()
    except Exception:
        with _lock:
            _inflight[home_key] -= 1
        raise Unavailable("judge_unavailable_transport", "Judge worker unavailable") from None
    worker.join(max(0.0, deadline - time.monotonic()))
    if worker.is_alive() or time.monotonic() > deadline:
        raise Unavailable("judge_unavailable_timeout", "Judge hard deadline exceeded; late response discarded")
    if "error" in box:
        raise box["error"]
    if "result" not in box:
        raise Unavailable("judge_unavailable_transport", "Judge returned no result")
    return box["result"]
