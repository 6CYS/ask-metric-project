import asyncio
import secrets
from typing import Annotated, Any

from fastapi import APIRouter, Depends, Query, Request
from fastapi.responses import StreamingResponse
from starlette.background import BackgroundTask

from ..agent import Agent, ProtocolError, ServiceError
from ..config import Settings
from .protocol import history, iso_time, parse_chat, public_id, session_id
from .stream import stream_answer

router = APIRouter(prefix="/cockpit/api")


def authorized(request: Request) -> Agent:
    cfg: Settings = request.app.state.cfg
    access = request.headers.getlist("AccessKey")
    auth = request.headers.getlist("Authorization")
    if (
        len(access) != 1
        or not access[0].isascii()
        or not secrets.compare_digest(access[0], cfg.cockpit_access_key.get_secret_value())
    ):
        raise ServiceError(401, "调用方鉴权失败")
    if (
        len(auth) != 1
        or not auth[0].startswith("Bearer ")
        or not auth[0][7:].strip()
        or not auth[0].isascii()
        or any(ord(c) < 33 or ord(c) > 126 for c in auth[0][7:])
    ):
        raise ServiceError(401, "缺少有效的问数用户身份")
    return Agent(request.app.state.client, auth[0], request.state.call_id)


Client = Annotated[Agent, Depends(authorized)]


def ok(data: object) -> dict[str, Any]:
    return {"code": 200, "message": "成功", "data": data}


@router.post("/chat")
async def chat(request: Request, agent: Client) -> StreamingResponse:
    try:
        body = await request.json()
    except (ValueError, RecursionError) as exc:
        raise ServiceError(400, "问答参数不正确", "SYS_BAD_REQUEST") from exc
    sid, text = parse_chat(body)
    continuing = sid is not None
    if not sid:
        sid = await agent.create()
    cid = public_id(sid)
    request_id, response = await agent.prompt(sid, text)
    return StreamingResponse(
        stream_answer(
            request,
            response,
            sid,
            request_id,
            request.app.state.cfg.timeout_seconds,
            continuing=continuing,
        ),
        media_type="text/event-stream",
        background=BackgroundTask(response.aclose),
        headers={
            "Cache-Control": "no-cache, no-transform",
            "X-Accel-Buffering": "no",
            "X-Conversation-Id": cid,
        },
    )


async def index(agent: Agent) -> list[dict[str, Any]]:
    rows = await agent.sessions()
    seen: set[str] = set()
    for row in rows:
        cid = public_id(row.get("session_id"))
        if cid in seen:
            raise ProtocolError()
        seen.add(cid)
        iso_time(row.get("last_active_at"))
        iso_time(row.get("created_at"))
    return sorted(rows, key=lambda r: (r["last_active_at"], r["session_id"]), reverse=True)


@router.get("/sessions")
async def sessions(
    agent: Client,
    page: Annotated[int, Query(ge=1)] = 1,
    size: Annotated[int, Query(ge=1, le=100)] = 20,
) -> dict[str, Any]:
    items = await index(agent)
    limit = asyncio.Semaphore(4)

    async def summary(row: dict[str, Any]) -> dict[str, Any]:
        async with limit:
            detail = history(await agent.history(row["session_id"]))
        detail["messageCount"] = len(detail.pop("messages"))
        detail["updatedAt"] = iso_time(row["last_active_at"])
        return detail

    rows = await asyncio.gather(*(summary(r) for r in items[(page - 1) * size : page * size]))
    return ok({"rows": rows, "page": page, "size": size, "total": len(items)})


@router.get("/sessions/{cid}")
async def session(cid: str, agent: Client) -> dict[str, Any]:
    return ok(history(await agent.history(session_id(cid))))


@router.delete("/sessions/{cid}")
async def delete(cid: str, agent: Client) -> dict[str, Any]:
    await agent.delete(session_id(cid))
    return ok({"deleted": 1})


@router.post("/sessions/clear")
async def clear(agent: Client) -> dict[str, Any]:
    # 只操作当前用户的驾驶舱快照，逐个交由原生删除逻辑检查归属和忙碌状态。
    rows = await index(agent)
    count = 0
    for row in rows:
        try:
            await agent.delete(row["session_id"])
            count += 1
        except ServiceError as exc:
            if exc.status == 404:
                continue
            raise ServiceError(exc.status, f"已清空 {count} 个会话，{exc.message}") from exc
    return ok({"deleted": count})
