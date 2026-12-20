"""记录整个请求（含 SSE）的结果。日志只含固定事件名、调用编号、状态及耗时。"""

import json
import logging
import time
from datetime import datetime
from logging.handlers import QueueHandler, QueueListener
from queue import SimpleQueue
from uuid import uuid4

from starlette.types import ASGIApp, Message, Receive, Scope, Send

from .config import ROOT


class DailyLog(logging.Handler):
    def emit(self, record: logging.LogRecord) -> None:
        folder = ROOT / "logs"
        try:
            folder.mkdir(parents=True, exist_ok=True)
            path = folder / f"{datetime.fromtimestamp(record.created):%Y-%m-%d}.log"
            with path.open("a", encoding="utf-8") as out:
                out.write(record.getMessage() + "\n")
        except OSError:
            self.handleError(record)


class Audit:
    def __init__(self) -> None:
        queue: SimpleQueue[logging.LogRecord] = SimpleQueue()
        self.writer = QueueHandler(queue)
        self.listener = QueueListener(queue, DailyLog())

    def start(self) -> None:
        folder = ROOT / "logs"
        for file in folder.glob("????-??-??.log"):
            try:
                date = datetime.strptime(file.name, "%Y-%m-%d.log").date()
            except ValueError:
                continue
            if (datetime.now().date() - date).days >= 3:
                file.unlink(missing_ok=True)
        self.listener.start()

    def write(self, **fields: object) -> None:
        text = json.dumps({"timestamp": datetime.now().astimezone().isoformat(), **fields})
        self.writer.handle(logging.LogRecord("scene", logging.INFO, "", 0, text, (), None))


class CallLog:
    def __init__(self, app: ASGIApp, audit: Audit) -> None:
        self.app = app
        self.audit = audit

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return
        start = time.monotonic()
        state = scope.setdefault("state", {})
        call_id = str(uuid4())
        state["call_id"] = call_id
        self.audit.write(call_id=call_id, event="request_received")
        status = 500
        completed = False

        async def respond(message: Message) -> None:
            nonlocal status, completed
            if message["type"] == "http.response.start":
                status = message["status"]
                message["headers"].append((b"x-call-id", call_id.encode()))
                if not any(k.lower() == b"cache-control" for k, v in message["headers"]):
                    message["headers"].append((b"cache-control", b"no-store"))
            await send(message)
            if message["type"] == "http.response.body" and not message.get("more_body"):
                completed = True

        try:
            await self.app(scope, receive, respond)
        finally:
            success = completed and status < 400 and "stream_error" not in state
            route = scope.get("route")
            self.audit.write(
                call_id=call_id,
                status=status,
                event="request_completed" if success else "request_failed",
                duration_ms=round((time.monotonic() - start) * 1000),
                extra={
                    "route": getattr(route, "path", None),
                    "method": scope["method"],
                    "error": state.get("stream_error"),
                },
            )
