#!/usr/bin/env python3

import json
import os
import sys
import threading
import time
from pathlib import Path
from typing import Any


STATE_DIR = Path(os.environ["FAKE_SIGNAL_CLI_STATE_DIR"])
POLL_INTERVAL_SECONDS = 0.05


def main() -> int:
    subscribed = False
    stop_event = threading.Event()
    emitter_thread: threading.Thread | None = None

    try:
        for line in sys.stdin:
            stripped = line.strip()
            if not stripped:
                continue

            request = json.loads(stripped)
            method = request.get("method")
            request_id = request.get("id")
            params = request.get("params") if isinstance(request.get("params"), dict) else {}

            if method == "listAccounts":
                send_response(request_id, {"accounts": ["+14155550000"]})
                continue

            if method == "listDevices":
                send_response(request_id, {"devices": []})
                continue

            if method == "startLink":
                send_response(request_id, {"deviceLinkUri": "sgnl://linkdevice?uuid=fake&pub_key=fake"})
                continue

            if method == "finishLink":
                send_response(request_id, {"number": "+14155550000"})
                continue

            if method == "send":
                write_json(STATE_DIR / "last-send.json", params)
                send_response(request_id, {"timestamp": 1700000000000, "messageId": "fake-message-id"})
                continue

            if method == "subscribeReceive":
                send_response(request_id, {})
                if not subscribed:
                    subscribed = True
                    emitter_thread = threading.Thread(target=emit_events_loop, args=(stop_event,), daemon=True)
                    emitter_thread.start()
                continue

            send_response(request_id, {})
    finally:
        stop_event.set()
        if emitter_thread is not None:
            emitter_thread.join(timeout=1)

    return 0


def emit_events_loop(stop_event: threading.Event) -> None:
    while not stop_event.wait(POLL_INTERVAL_SECONDS):
        kill_path = STATE_DIR / "kill-event-session"
        if kill_path.exists():
            kill_path.unlink()
            os._exit(0)

        for raw_path in sorted(STATE_DIR.glob("emit-raw-*.txt")):
            payload = raw_path.read_text(encoding="utf-8").rstrip("\n")
            raw_path.unlink()
            sys.stdout.write(f"{payload}\n")
            sys.stdout.flush()

        for json_path in sorted(STATE_DIR.glob("emit-*.json")):
            payload = json_path.read_text(encoding="utf-8").strip()
            json_path.unlink()
            if payload:
                sys.stdout.write(f"{payload}\n")
                sys.stdout.flush()


def send_response(request_id: Any, result: dict[str, Any]) -> None:
    sys.stdout.write(json.dumps({"jsonrpc": "2.0", "id": request_id, "result": result}))
    sys.stdout.write("\n")
    sys.stdout.flush()


def write_json(path: Path, payload: dict[str, Any]) -> None:
    path.write_text(json.dumps(payload), encoding="utf-8")


if __name__ == "__main__":
    raise SystemExit(main())
