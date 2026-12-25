"""管理员测试未发布的问数模型。只发送固定探测消息，不返回上游原文。"""

import asyncio
import ipaddress
import json
import re
import socket
import time
from concurrent.futures import ThreadPoolExecutor
from threading import BoundedSemaphore

import httpx

from ask_metric.application.agent_runtime_configuration import AgentRuntimeDocument
from ask_metric.core.errors import ApplicationError

_MAX_BYTES = 256 * 1024
_MAX_SECONDS = 30
_MAX_PROBES = 4
_PROBES = BoundedSemaphore(_MAX_PROBES)
_DNS = ThreadPoolExecutor(max_workers=_MAX_PROBES, thread_name_prefix="model-probe-dns")
_DNS_SLOTS = BoundedSemaphore(_MAX_PROBES)
_RESERVED = {
    "model",
    "messages",
    "stream",
    "stream_options",
    "store",
    "n",
    "max_tokens",
    "max_completion_tokens",
    "tools",
    "tool_choice",
    "functions",
    "function_call",
}


def _invalid_endpoint() -> ApplicationError:
    return ApplicationError(
        "AGENT_MODEL_ENDPOINT_INVALID",
        "请填写可访问的 HTTP(S) 模型基础地址，不含凭据、查询参数或片段。",
        status_code=422,
    )


def _check_address(address: str) -> None:
    ip = ipaddress.ip_address(address)
    if isinstance(ip, ipaddress.IPv6Address) and ip.ipv4_mapped:
        ip = ip.ipv4_mapped
    # 保留行内私网部署，拒绝指向本机、链路本地及云元数据的目标。
    if (
        ip.is_loopback
        or ip.is_link_local
        or ip.is_unspecified
        or ip.is_multicast
        or ip.is_reserved
        or str(ip) in {"100.100.100.200", "fd00:ec2::254"}
        or (ip.version == 4 and ip.packed[0] == 0)
    ):
        raise _invalid_endpoint()


def validate_agent_endpoint(base_url: str) -> None:
    """保存时仅检查地址本身，测试时另检查解析结果并固定连接目标。"""
    try:
        url = httpx.URL(base_url)
        host = url.raw_host.decode("ascii").lower().removesuffix(".")
        if (
            url.scheme not in {"http", "https"}
            or not host
            or (url.port is not None and not 1 <= url.port <= 65535)
            or any(c in base_url for c in ("?", "#", "@", "\\"))
            or any(c.isspace() or ord(c) < 32 for c in base_url)
            or "%" in host
            or host in {"localhost", "metadata.google.internal"}
            or host.endswith(".localhost")
        ):
            raise _invalid_endpoint()
        if ":" in host:
            _check_address(host)
        else:
            if len(host) > 253 or not all(
                re.fullmatch(r"[a-z0-9_-]{1,63}", label) for label in host.split(".")
            ):
                raise _invalid_endpoint()
            try:
                packed = socket.inet_aton(host)
            except OSError:
                return
            _check_address(socket.inet_ntoa(packed))
    except (httpx.InvalidURL, ValueError):
        raise _invalid_endpoint() from None


def _payload(document: AgentRuntimeDocument, host: str) -> dict[str, object]:
    # 与 pi-ai 0.85 的 OpenAI 兼容字段及 Agent 的 SiliconFlow 适配一致。
    legacy_tokens = any(
        domain in host
        for domain in (
            "chutes.ai",
            "deepseek.com",
            "api.moonshot.",
            "gateway.ai.cloudflare.com",
            "api.together.ai",
            "api.together.xyz",
            "integrate.api.nvidia.com",
            "api.ant-ling.com",
            "api.z.ai",
            "open.bigmodel.cn",
        )
    )
    silicon = host.endswith((".siliconflow.cn", ".siliconflow.com")) or host in {
        "siliconflow.cn",
        "siliconflow.com",
    }
    budget_field = "max_tokens" if legacy_tokens or silicon else "max_completion_tokens"
    model = document.model
    payload: dict[str, object] = {
        "model": model.name,
        "messages": [
            {
                "role": "user",
                "content": "这是一次模型连接诊断。请仅回复：连接正常。" + model.userMessageSuffix,
            }
        ],
        "stream": True,
        "stream_options": {"include_usage": True},
        "n": 1,
        budget_field: min(model.maxTokens, 512),
        "temperature": 0,
    }
    if not legacy_tokens and not any(
        domain in host
        for domain in ("cerebras.ai", "api.x.ai", "opencode.ai", "api.cloudflare.com")
    ):
        payload["store"] = False
    payload.update({k: v for k, v in model.extraBody.items() if k not in _RESERVED})
    if payload["temperature"] is None:
        del payload["temperature"]
    return payload


def _invalid_stream() -> ApplicationError:
    return ApplicationError(
        "AGENT_MODEL_STREAM_INVALID",
        "未收到完整的流式模型正文，请检查模型及协议。",
        status_code=502,
    )


async def _read_stream(
    response: httpx.Response, deadline: asyncio.Timeout, idle_seconds: float
) -> None:
    if response.status_code != 200:
        hint = (
            "请检查密钥和权限。"
            if response.status_code in (401, 403)
            else "请检查服务地址和模型参数。"
        )
        raise ApplicationError(
            "AGENT_MODEL_PROBE_FAILED",
            f"模型服务返回 HTTP {response.status_code}，{hint}",
            status_code=502,
        )
    if (
        response.headers.get("content-type", "").split(";")[0].strip().lower()
        != "text/event-stream"
    ):
        raise _invalid_stream()
    received = 0
    pending = b""
    has_text = stopped = False
    async for chunk in response.aiter_raw():
        received += len(chunk)
        if received > _MAX_BYTES:
            raise _invalid_stream()
        *lines, pending = (pending + chunk).split(b"\n")
        for line in lines:
            if not line.startswith(b"data:"):
                continue
            raw = line[5:].strip()
            if raw == b"[DONE]":
                if not (has_text and stopped):
                    raise _invalid_stream()
                return
            event = json.loads(raw)
            if not isinstance(event, dict) or event.get("error"):
                raise _invalid_stream()
            choices = event.get("choices")
            # 有些兼容网关单独发送提示词审核结果或 token 用量，不视为正文。
            if choices == [] or (choices is None and "usage" in event):
                continue
            if (
                not isinstance(choices, list)
                or len(choices) != 1
                or not isinstance(choices[0], dict)
            ):
                raise _invalid_stream()
            choice = choices[0]
            if choice.get("finish_reason") is not None:
                if choice["finish_reason"] not in ("stop", "end"):
                    raise _invalid_stream()
                stopped = True
            delta = choice.get("delta")
            if delta is None and stopped:
                continue
            if not isinstance(delta, dict) or delta.get("tool_calls") or delta.get("function_call"):
                raise _invalid_stream()
            text = delta.get("content")
            if isinstance(text, str) and text.strip():
                has_text = True
            if any(
                isinstance(value, str) and value
                for value in (
                    text,
                    delta.get("reasoning_content"),
                    delta.get("reasoning"),
                    delta.get("reasoning_text"),
                )
            ):
                deadline.reschedule(asyncio.get_running_loop().time() + idle_seconds)
    # SDK 接受有明确结束原因的正常 EOF；连接中断由传输层报错。
    if has_text and stopped and not pending.strip():
        return
    raise _invalid_stream()


def _busy() -> ApplicationError:
    return ApplicationError("AGENT_MODEL_PROBE_BUSY", "模型测试繁忙，请稍后重试。", status_code=429)


async def _resolve(host: str, port: int | None) -> str:
    # asyncio.run 会等待默认执行器关闭。慢 DNS 用独立的有界线程池，超时不再等待解析。
    if not _DNS_SLOTS.acquire(blocking=False):
        raise _busy()
    lookup = _DNS.submit(socket.getaddrinfo, host, port, type=socket.SOCK_STREAM)
    lookup.add_done_callback(lambda _: _DNS_SLOTS.release())
    records = await asyncio.wrap_future(lookup)
    if not records:
        raise _invalid_endpoint()
    for record in records:
        _check_address(str(record[4][0]))
    return str(records[0][4][0])


async def _probe(document: AgentRuntimeDocument, api_key: str) -> None:
    model = document.model
    url = httpx.URL(model.baseUrl.rstrip("/") + "/chat/completions")
    host = url.raw_host.decode("ascii")
    async with (
        asyncio.timeout(_MAX_SECONDS),
        asyncio.timeout(document.modelFirstResponseTimeoutMs / 1000) as deadline,
    ):
        address = await _resolve(host, url.port)
        # 固定已检查的 IP，保留 Host 和证书校验目标。单次传输不跟随跳转，不经代理。
        prefix = model.authPrefix.rstrip()
        headers = {
            "Host": url.netloc.decode("ascii"),
            "Accept": "text/event-stream",
            "Accept-Encoding": "identity",
            model.authHeader: f"{prefix} {api_key}" if prefix else api_key,
        }
        request = httpx.Request(
            "POST",
            url.copy_with(host=address),
            headers=headers,
            json=_payload(document, host),
            extensions={"sni_hostname": host},
        )
        async with httpx.AsyncHTTPTransport(trust_env=False) as transport:
            response = await transport.handle_async_request(request)
            try:
                await _read_stream(response, deadline, document.modelStreamIdleTimeoutMs / 1000)
            finally:
                await response.aclose()


def probe_agent_model(document: AgentRuntimeDocument, api_key: str) -> dict[str, object]:
    validate_agent_endpoint(document.model.baseUrl)
    if not api_key.strip() or not document.model.name.strip():
        raise ApplicationError(
            "AGENT_MODEL_INCOMPLETE", "请补齐模型名称和 API Key。", status_code=422
        )
    if not _PROBES.acquire(blocking=False):
        raise _busy()
    started = time.monotonic()
    try:
        asyncio.run(_probe(document, api_key))
    except (TimeoutError, httpx.TimeoutException):
        raise ApplicationError(
            "AGENT_MODEL_PROBE_TIMEOUT", "模型连接测试超时。", status_code=504
        ) from None
    except (httpx.HTTPError, OSError, httpx.InvalidURL):
        raise ApplicationError(
            "AGENT_MODEL_UNREACHABLE", "模型服务连接失败，请检查网络和地址。", status_code=502
        ) from None
    except (ValueError, RecursionError):
        raise _invalid_stream() from None
    finally:
        _PROBES.release()
    return {
        "ok": True,
        "duration_ms": round((time.monotonic() - started) * 1000),
        "summary": "草稿模型已完整返回流式正文，尚未保存配置。",
    }
