#!/usr/bin/env python3

import json
import os
import queue
import signal
import subprocess
import threading
import time
import uuid
from dataclasses import dataclass
from datetime import datetime, timezone
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any, Callable


HOST = os.environ.get("SIGNAL_RUNTIME_BIND", "0.0.0.0")
PORT = int(os.environ.get("PORT", os.environ.get("SIGNAL_CLI_HTTP_PORT", "8080")))
SIGNAL_CLI_BIN = os.environ.get("SIGNAL_CLI_BIN", "/opt/signal-cli/bin/signal-cli")
SIGNAL_CLI_CONFIG_DIR = os.environ.get("SIGNAL_CLI_CONFIG_DIR", "/var/lib/signal-cli")
CHECK_TIMEOUT_SECONDS = float(os.environ.get("CHECK_TIMEOUT_SECONDS", "5"))
RPC_TIMEOUT_SECONDS = float(os.environ.get("RPC_TIMEOUT_SECONDS", "20"))
PROVISIONING_SESSION_TTL_SECONDS = int(os.environ.get("PROVISIONING_SESSION_TTL_SECONDS", "900"))
JANITOR_INTERVAL_SECONDS = int(os.environ.get("JANITOR_INTERVAL_SECONDS", "15"))
EVENTS_KEEPALIVE_SECONDS = 15

EVENT_STREAM_CLOSED = object()


class JsonRpcProtocolError(RuntimeError):
    pass


class JsonRpcSession:
    def __init__(
        self,
        command: list[str],
        name: str,
        notification_handler: Callable[[dict[str, Any]], None] | None = None,
        exit_handler: Callable[["JsonRpcSession"], None] | None = None
    ) -> None:
        self.name = name
        self.command = command
        self.process = subprocess.Popen(
            command,
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            bufsize=1
        )
        self._pending: dict[str, queue.Queue[dict[str, Any]]] = {}
        self._pending_lock = threading.Lock()
        self._write_lock = threading.Lock()
        self._notification_handler = notification_handler
        self._exit_handler = exit_handler
        self._closed = False

        self._stdout_thread = threading.Thread(target=self._read_stdout, daemon=True, name=f"{name}-stdout")
        self._stderr_thread = threading.Thread(target=self._read_stderr, daemon=True, name=f"{name}-stderr")
        self._stdout_thread.start()
        self._stderr_thread.start()

    def request(self, method: str, params: dict[str, Any] | None = None, timeout: float | None = None) -> dict[str, Any]:
        if self._closed:
            raise JsonRpcProtocolError(f"{self.name} session is closed")

        request_id = str(uuid.uuid4())
        payload: dict[str, Any] = {
            "jsonrpc": "2.0",
            "id": request_id,
            "method": method
        }
        if params is not None:
            payload["params"] = params

        response_queue: queue.Queue[dict[str, Any]] = queue.Queue(maxsize=1)
        with self._pending_lock:
            self._pending[request_id] = response_queue

        with self._write_lock:
            if self.process.stdin is None:
                raise JsonRpcProtocolError(f"{self.name} stdin is not available")
            self.process.stdin.write(json.dumps(payload))
            self.process.stdin.write("\n")
            self.process.stdin.flush()

        try:
            if timeout is None:
                response = response_queue.get()
            else:
                response = response_queue.get(timeout=timeout)
        except queue.Empty as exc:
            raise TimeoutError(f"{self.name} request timed out waiting for {method}") from exc
        finally:
            with self._pending_lock:
                self._pending.pop(request_id, None)

        return response

    def close(self) -> None:
        if self._closed:
            return
        self._closed = True

        try:
            if self.process.stdin is not None:
                self.process.stdin.close()
        except OSError:
            pass

        if self.process.poll() is None:
            self.process.terminate()
            try:
                self.process.wait(timeout=5)
            except subprocess.TimeoutExpired:
                self.process.kill()
                self.process.wait(timeout=5)

    def _read_stdout(self) -> None:
        if self.process.stdout is None:
            return

        try:
            for line in self.process.stdout:
                stripped = line.strip()
                if not stripped:
                    continue
                try:
                    message = json.loads(stripped)
                except json.JSONDecodeError:
                    print(f"[signal-runtime:{self.name}] invalid json line: {stripped}", flush=True)
                    continue

                request_id = message.get("id")
                if request_id is None:
                    self._handle_notification(message)
                    continue

                with self._pending_lock:
                    response_queue = self._pending.get(str(request_id))
                if response_queue is None:
                    print(f"[signal-runtime:{self.name}] no pending request for id={request_id}: {message}", flush=True)
                    continue

                response_queue.put(message)
        finally:
            self._fail_pending({"jsonrpc": "2.0", "error": {"code": -32000, "message": f"{self.name} process exited"}})
            if self._exit_handler is not None:
                try:
                    self._exit_handler(self)
                except Exception as exc:  # noqa: BLE001
                    print(f"[signal-runtime:{self.name}] exit handler failed: {exc}", flush=True)

    def _handle_notification(self, message: dict[str, Any]) -> None:
        if self._notification_handler is None:
            print(f"[signal-runtime:{self.name}] unsolicited response: {message}", flush=True)
            return

        try:
            self._notification_handler(message)
        except Exception as exc:  # noqa: BLE001
            print(f"[signal-runtime:{self.name}] notification handler failed: {exc}", flush=True)

    def _read_stderr(self) -> None:
        if self.process.stderr is None:
            return

        for line in self.process.stderr:
            stripped = line.rstrip()
            if stripped:
                print(f"[signal-runtime:{self.name}] {stripped}", flush=True)

    def _fail_pending(self, response: dict[str, Any]) -> None:
        with self._pending_lock:
            pending = list(self._pending.values())
            self._pending.clear()

        for response_queue in pending:
            response_queue.put(response)


@dataclass
class ProvisioningSession:
    session: JsonRpcSession
    created_at: float


class SignalRuntimeManager:
    def __init__(self) -> None:
        self._provisioning_sessions: dict[str, ProvisioningSession] = {}
        self._lock = threading.Lock()
        self._control_lock = threading.Lock()
        self._control_session: JsonRpcSession | None = None
        self._event_lock = threading.Lock()
        self._event_session: JsonRpcSession | None = None
        self._event_listeners: dict[str, queue.Queue[object]] = {}
        self._stopped = threading.Event()
        self._warm_thread = threading.Thread(target=self._warm_control_session, daemon=True, name="control-warmup")
        self._warm_thread.start()
        self._janitor_thread = threading.Thread(target=self._janitor_loop, daemon=True, name="provisioning-janitor")
        self._janitor_thread.start()

    def stop(self) -> None:
        self._stopped.set()
        with self._control_lock:
            control_session = self._control_session
            self._control_session = None
        with self._lock:
            sessions = list(self._provisioning_sessions.values())
            self._provisioning_sessions.clear()
        with self._event_lock:
            event_session = self._event_session
            self._event_session = None
            listeners = list(self._event_listeners.values())
            self._event_listeners.clear()

        if control_session is not None:
            control_session.close()

        if event_session is not None:
            event_session.close()

        for listener_queue in listeners:
            listener_queue.put(EVENT_STREAM_CLOSED)

        for provisioning_session in sessions:
            provisioning_session.session.close()

    def check(self) -> tuple[bool, str]:
        try:
            response = self._request_control("listAccounts", timeout=CHECK_TIMEOUT_SECONDS)
        except Exception as exc:  # noqa: BLE001
            return False, str(exc)

        if "error" in response:
            return False, extract_error_message(response)

        return True, "ok"

    def start_link(self) -> dict[str, Any]:
        session = JsonRpcSession(build_signal_cli_command(), name=f"provision-{uuid.uuid4().hex[:8]}")

        try:
            response = session.request("startLink", timeout=RPC_TIMEOUT_SECONDS)
        except Exception:
            session.close()
            raise

        if "error" in response:
            session.close()
            return response

        result = response.get("result")
        if not isinstance(result, dict):
            session.close()
            raise JsonRpcProtocolError("startLink returned invalid result payload")

        device_link_uri = result.get("deviceLinkUri")
        if not isinstance(device_link_uri, str) or not device_link_uri:
            session.close()
            raise JsonRpcProtocolError("startLink returned missing deviceLinkUri")

        with self._lock:
            self._provisioning_sessions[device_link_uri] = ProvisioningSession(session=session, created_at=time.time())

        return response

    def finish_link(self, device_link_uri: str, device_name: str | None) -> dict[str, Any]:
        with self._lock:
            provisioning_session = self._provisioning_sessions.get(device_link_uri)

        if provisioning_session is None:
            return build_jsonrpc_error("Unknown device link uri.")

        params: dict[str, Any] = {
            "deviceLinkUri": device_link_uri
        }
        if device_name is not None and device_name.strip():
            params["deviceName"] = device_name.strip()

        try:
            response = provisioning_session.session.request("finishLink", params=params, timeout=None)
        except Exception as exc:  # noqa: BLE001
            return build_jsonrpc_error(str(exc))

        if should_cleanup_session(response):
            self._remove_session(device_link_uri)

        return response

    def rpc(self, method: str, params: dict[str, Any] | None) -> dict[str, Any]:
        if method == "startLink":
            return self.start_link()

        if method == "finishLink":
            if params is None:
                return build_jsonrpc_error("Missing params.")
            device_link_uri = params.get("deviceLinkUri")
            if not isinstance(device_link_uri, str) or not device_link_uri:
                return build_jsonrpc_error("Missing deviceLinkUri.")

            device_name = params.get("deviceName")
            if device_name is not None and not isinstance(device_name, str):
                return build_jsonrpc_error("deviceName must be a string.")

            return self.finish_link(device_link_uri, device_name)

        return self._request_control(method, params=params, timeout=RPC_TIMEOUT_SECONDS)

    def register_event_listener(self) -> tuple[str, queue.Queue[object]]:
        listener_id = uuid.uuid4().hex
        listener_queue: queue.Queue[object] = queue.Queue()

        with self._event_lock:
            session = self._event_session
            if session is None or session.process.poll() is not None:
                if session is not None:
                    session.close()

                session = JsonRpcSession(
                    build_signal_cli_command(),
                    name="events",
                    notification_handler=self._handle_event_notification,
                    exit_handler=self._handle_event_session_exit
                )
                try:
                    response = session.request("subscribeReceive", timeout=RPC_TIMEOUT_SECONDS)
                except Exception:
                    session.close()
                    raise

                if "error" in response:
                    session.close()
                    raise JsonRpcProtocolError(f"subscribeReceive failed: {extract_error_message(response)}")

                self._event_session = session

            self._event_listeners[listener_id] = listener_queue

        return listener_id, listener_queue

    def unregister_event_listener(self, listener_id: str) -> None:
        session_to_close: JsonRpcSession | None = None

        with self._event_lock:
            self._event_listeners.pop(listener_id, None)
            if len(self._event_listeners) == 0 and self._event_session is not None:
                session_to_close = self._event_session
                self._event_session = None

        if session_to_close is not None:
            session_to_close.close()

    def _handle_event_notification(self, message: dict[str, Any]) -> None:
        with self._event_lock:
            listener_queues = list(self._event_listeners.values())

        for listener_queue in listener_queues:
            listener_queue.put(message)

    def _handle_event_session_exit(self, session: JsonRpcSession) -> None:
        with self._event_lock:
            if self._event_session is not session:
                return

            self._event_session = None
            listener_queues = list(self._event_listeners.values())
            self._event_listeners.clear()

        for listener_queue in listener_queues:
            listener_queue.put(EVENT_STREAM_CLOSED)

    def _warm_control_session(self) -> None:
        try:
            self._request_control("listAccounts", timeout=RPC_TIMEOUT_SECONDS)
            print("[signal-runtime] control session warmed", flush=True)
        except Exception as exc:  # noqa: BLE001
            print(f"[signal-runtime] control session warmup failed: {exc}", flush=True)

    def _request_control(
        self,
        method: str,
        params: dict[str, Any] | None = None,
        timeout: float = RPC_TIMEOUT_SECONDS
    ) -> dict[str, Any]:
        session = self._get_control_session()

        try:
            return session.request(method, params=params, timeout=timeout)
        except Exception:
            if session.process.poll() is not None:
                self._invalidate_control_session(session)
            raise

    def _get_control_session(self) -> JsonRpcSession:
        with self._control_lock:
            if self._control_session is None or self._control_session.process.poll() is not None:
                if self._control_session is not None:
                    self._control_session.close()
                self._control_session = JsonRpcSession(build_signal_cli_command(), name="control")

            return self._control_session

    def _invalidate_control_session(self, session: JsonRpcSession) -> None:
        with self._control_lock:
            if self._control_session is session:
                self._control_session = None

        session.close()

    def _remove_session(self, device_link_uri: str) -> None:
        with self._lock:
            provisioning_session = self._provisioning_sessions.pop(device_link_uri, None)

        if provisioning_session is not None:
            provisioning_session.session.close()

    def _janitor_loop(self) -> None:
        while not self._stopped.wait(JANITOR_INTERVAL_SECONDS):
            cutoff = time.time() - PROVISIONING_SESSION_TTL_SECONDS
            expired: list[str] = []

            with self._lock:
                for device_link_uri, provisioning_session in self._provisioning_sessions.items():
                    if provisioning_session.created_at <= cutoff:
                        expired.append(device_link_uri)

            for device_link_uri in expired:
                print(f"[signal-runtime] expiring provisioning session for uri={device_link_uri}", flush=True)
                self._remove_session(device_link_uri)


def build_signal_cli_command() -> list[str]:
    return [SIGNAL_CLI_BIN, f"--config={SIGNAL_CLI_CONFIG_DIR}", "jsonRpc"]


def extract_error_message(response: dict[str, Any]) -> str:
    error = response.get("error")
    if isinstance(error, dict):
        message = error.get("message")
        if isinstance(message, str):
            return message

    return "unknown rpc error"


def build_jsonrpc_error(message: str) -> dict[str, Any]:
    return {
        "jsonrpc": "2.0",
        "error": {
            "code": -1,
            "message": message
        },
        "id": None
    }


def should_cleanup_session(response: dict[str, Any]) -> bool:
    if "error" not in response:
        return True

    message = extract_error_message(response).lower()
    if "unknown device link uri" in message:
        return True
    if "invalid device link uri" in message:
        return True
    if "already exists" in message:
        return True

    return False


def utc_now_iso() -> str:
    return datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")


class Handler(BaseHTTPRequestHandler):
    manager: SignalRuntimeManager

    def do_GET(self) -> None:  # noqa: N802
        if self.path == "/api/v1/check":
            ok, message = self.manager.check()
            if ok:
                self._send_json(HTTPStatus.OK, {"ok": True})
                return

            self._send_json(HTTPStatus.SERVICE_UNAVAILABLE, {"ok": False, "message": message})
            return

        if self.path == "/api/v1/events":
            self._handle_events()
            return

        self._send_json(HTTPStatus.NOT_FOUND, {"error": "not_found"})

    def do_POST(self) -> None:  # noqa: N802
        if self.path != "/api/v1/rpc":
            self._send_json(HTTPStatus.NOT_FOUND, {"error": "not_found"})
            return

        try:
            payload = self._read_json()
        except ValueError as exc:
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": str(exc)})
            return

        if not isinstance(payload, dict):
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": "JSON-RPC payload must be an object"})
            return

        method = payload.get("method")
        request_id = payload.get("id")
        params = payload.get("params")

        if not isinstance(method, str) or not method:
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": "Missing method"})
            return

        if params is not None and not isinstance(params, dict):
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": "params must be an object when provided"})
            return

        try:
            response = self.manager.rpc(method, params)
        except Exception as exc:  # noqa: BLE001
            print(f"[signal-runtime] rpc {method} failed: {exc}", flush=True)
            self._send_json(HTTPStatus.SERVICE_UNAVAILABLE, {"error": str(exc)})
            return

        response["jsonrpc"] = "2.0"
        response["id"] = request_id
        self._send_json(HTTPStatus.OK, response)

    def log_message(self, format: str, *args: Any) -> None:
        print(f"[signal-runtime:http] {self.address_string()} - {format % args}", flush=True)

    def _handle_events(self) -> None:
        try:
            listener_id, listener_queue = self.manager.register_event_listener()
        except Exception as exc:  # noqa: BLE001
            self._send_json(HTTPStatus.SERVICE_UNAVAILABLE, {"error": str(exc)})
            return

        self.send_response(HTTPStatus.OK)
        self.send_header("content-type", "text/event-stream")
        self.send_header("cache-control", "no-cache")
        self.send_header("connection", "keep-alive")
        self.end_headers()

        try:
            while True:
                try:
                    message = listener_queue.get(timeout=EVENTS_KEEPALIVE_SECONDS)
                except queue.Empty:
                    self._write_sse_comment("keepalive")
                    continue

                if message is EVENT_STREAM_CLOSED:
                    break

                payload = {
                    "receivedAt": utc_now_iso(),
                    "notification": message
                }
                self._write_sse_event("runtime_event", payload)
        except (BrokenPipeError, ConnectionResetError):
            pass
        finally:
            self.close_connection = True
            self.manager.unregister_event_listener(listener_id)

    def _write_sse_comment(self, comment: str) -> None:
        body = f": {comment}\n\n".encode("utf-8")
        self.wfile.write(body)
        self.wfile.flush()

    def _write_sse_event(self, event_name: str, payload: dict[str, Any]) -> None:
        encoded_payload = json.dumps(payload, separators=(",", ":"))
        body = f"event: {event_name}\ndata: {encoded_payload}\n\n".encode("utf-8")
        self.wfile.write(body)
        self.wfile.flush()

    def _read_json(self) -> Any:
        content_length = self.headers.get("content-length")
        if content_length is None:
            raise ValueError("Missing content-length")

        length = int(content_length)
        raw = self.rfile.read(length)
        try:
            return json.loads(raw)
        except json.JSONDecodeError as exc:
            raise ValueError("Invalid JSON body") from exc

    def _send_json(self, status: HTTPStatus, payload: dict[str, Any]) -> None:
        body = json.dumps(payload).encode("utf-8")
        self.send_response(status)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)


def run() -> None:
    manager = SignalRuntimeManager()
    Handler.manager = manager
    server = ThreadingHTTPServer((HOST, PORT), Handler)
    server.daemon_threads = True

    def shutdown(_signum: int, _frame: Any) -> None:
        print("[signal-runtime] shutting down", flush=True)
        server.shutdown()

    signal.signal(signal.SIGTERM, shutdown)
    signal.signal(signal.SIGINT, shutdown)

    print(f"[signal-runtime] listening on http://{HOST}:{PORT}", flush=True)
    try:
        server.serve_forever()
    finally:
        server.server_close()
        manager.stop()


if __name__ == "__main__":
    run()
