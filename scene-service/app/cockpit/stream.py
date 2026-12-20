import asyncio
import json
import time
from collections.abc import AsyncIterator
from typing import Any

import httpx
from httpx_sse import EventSource, SSEError
from starlette.requests import Request

from ..agent import ProtocolError
from .protocol import delivery, public_id


def event(data: dict[str, Any]) -> str:
    return "data: " + json.dumps(data, ensure_ascii=False, separators=(",", ":")) + "\n\n"


async def stream_answer(
    request: Request,
    response: httpx.Response,
    sid: str,
    request_id: str,
    timeout: int,
    *,
    continuing: bool,
) -> AsyncIterator[str]:
    # 旧协议没有 reset。仅在 Agent 已授权的最终快照与成功终态一致时交付文字。
    snapshot = None
    heartbeat = time.monotonic()
    try:
        async with asyncio.timeout(timeout):
            async for sse in EventSource(response).aiter_sse():
                if sse.event not in ("snapshot", "run_terminal", "error"):
                    if time.monotonic() - heartbeat >= 10:
                        yield ": keep-alive\n\n"
                        heartbeat = time.monotonic()
                    continue
                data = sse.json()
                if (
                    not isinstance(data, dict)
                    or data.get("protocol_version") != 3
                    or data.get("session_id") != sid
                    or data.get("request_id") != request_id
                    or sse.event == "error"
                ):
                    raise ProtocolError()
                if sse.event == "snapshot":
                    if data.get("running") is False:
                        snapshot = data
                    continue
                if (
                    snapshot is None
                    or data.get("run_status") != "completed"
                    or data.get("answer_status") != "ok"
                    or data.get("error_code")
                ):
                    raise ProtocolError()
                for item in delivery(snapshot, request_id, public_id(sid), continuing=continuing):
                    yield event(item)
                return
            raise ProtocolError()
    except (ProtocolError, httpx.HTTPError, SSEError, ValueError, TimeoutError) as exc:
        request.state.stream_error = type(exc).__name__
        yield event(
            {
                "type": "error",
                "message": "智能问答未完成，请查看历史记录或稍后重试。",
                "errorCode": "CHAT_LLM_ERROR",
            }
        )
    finally:
        await response.aclose()
