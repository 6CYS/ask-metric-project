"""问数 V3 内部客户端，禁止降级到用户个人会话入口。"""

from typing import Any

import httpx


class ServiceError(Exception):
    def __init__(self, status: int, message: str, code: str | None = None):
        super().__init__(message)
        self.status = status
        self.message = message
        self.code = code


class ProtocolError(ServiceError):
    def __init__(self) -> None:
        super().__init__(502, "问数服务响应异常")


async def checked(response: httpx.Response, expected: int) -> httpx.Response:
    if response.status_code == expected:
        return response
    await response.aclose()
    errors = {
        400: "问数请求未通过校验",
        401: "用户身份无效或已过期",
        403: "用户未获授权或缺少所属机构",
        404: "会话不存在",
        409: "该会话正在处理或暂不可续问",
        429: "请求过于频繁",
        503: "问数服务暂不可用",
    }
    if response.status_code in errors:
        raise ServiceError(response.status_code, errors[response.status_code])
    raise ProtocolError()


class Agent:
    def __init__(self, client: httpx.AsyncClient, authorization: str, call_id: str):
        self.client = client
        self.headers = {"Authorization": authorization, "X-Call-Id": call_id}

    async def _json(self, method: str, path: str, status: int = 200) -> dict[str, Any]:
        response = await checked(
            await self.client.request(method, path, headers=self.headers), status
        )
        try:
            obj = response.json()
        except ValueError as exc:
            raise ProtocolError() from exc
        if not isinstance(obj, dict):
            raise ProtocolError()
        return obj

    async def create(self) -> str:
        obj = await self._json("POST", "sessions", 201)
        if not isinstance(obj.get("session_id"), str):
            raise ProtocolError()
        return str(obj["session_id"])

    async def sessions(self) -> list[dict[str, Any]]:
        items = (await self._json("GET", "sessions")).get("items")
        if not isinstance(items, list) or not all(isinstance(t, dict) for t in items):
            raise ProtocolError()
        return items

    async def history(self, sid: str) -> dict[str, Any]:
        obj = await self._json("GET", f"sessions/{sid}?view=history&resume=false")
        if obj.get("session_id") != sid or obj.get("legacy"):
            raise ProtocolError()
        return obj

    async def delete(self, sid: str) -> None:
        await checked(await self.client.delete(f"sessions/{sid}", headers=self.headers), 204)

    async def prompt(self, sid: str, text: str) -> tuple[str, httpx.Response]:
        request_id = self.headers["X-Call-Id"]
        request = self.client.build_request(
            "POST",
            f"sessions/{sid}/prompt",
            headers={**self.headers, "Accept": "text/event-stream"},
            json={"message": text, "protocol_version": 3, "request_id": request_id},
        )
        response = await checked(await self.client.send(request, stream=True), 200)
        if (
            response.headers.get("content-type", "").split(";")[0].strip().lower()
            != "text/event-stream"
        ):
            await response.aclose()
            raise ProtocolError()
        return request_id, response
