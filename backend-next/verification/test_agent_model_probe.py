"""仅替换解析与 HTTP 传输边界，草稿测试不得触发真实模型或配置写入。"""

import asyncio
import json
import socket
from threading import Event

import httpx
import pytest

from ask_metric.application.agent_runtime_configuration import AgentRuntimeDocument
from ask_metric.core.errors import ApplicationError
from ask_metric.infrastructure.model.agent_probe import probe_agent_model, validate_agent_endpoint

_OUTPUT = b'data: {"choices":[{"delta":{"content":"provider-echo"}}]}\r\n\r\n'
_DONE = b'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'


@pytest.fixture
def draft():
    return AgentRuntimeDocument.model_validate(
        {
            "model": {
                "name": "draft",
                "baseUrl": "https://gateway.test:8443/v1/",
                "authHeader": "Authorization",
                "authPrefix": "Bearer",
                "contextWindow": 65000,
                "maxTokens": 4096,
                "userMessageSuffix": "",
                "extraBody": {"thinking": {"type": "disabled"}, "temperature": 0.2, "top_p": 0.7},
            },
            "modelFirstResponseTimeoutMs": 1000,
            "modelStreamIdleTimeoutMs": 1000,
            "answerStreaming": True,
            "topicQueryEnabled": False,
            "modelRetry": {"enabled": True, "maxRetries": 2, "baseDelayMs": 1500},
            "compaction": {"enabled": True, "reserveTokens": 5000, "keepRecentTokens": 8000},
        }
    )


@pytest.fixture
def network(monkeypatch):
    requests = []
    responses = []
    addresses = ["10.11.12.13"]
    monkeypatch.setattr(
        socket,
        "getaddrinfo",
        lambda *args, **kwargs: [
            (socket.AF_INET, socket.SOCK_STREAM, 6, "", (ip, 8443)) for ip in addresses
        ],
    )

    async def exchange(self, request):
        requests.append(request)
        result = responses.pop(0)
        if isinstance(result, Exception):
            raise result
        return result

    monkeypatch.setattr(httpx.AsyncHTTPTransport, "handle_async_request", exchange)
    return requests, responses, addresses


def response(payload):
    return httpx.Response(
        200,
        stream=httpx.ByteStream(payload),
        headers={"content-type": "text/event-stream; charset=utf-8"},
    )


def test_draft_uses_pinned_endpoint_and_agent_payload(draft, network, caplog):
    requests, responses, _ = network
    responses.append(response(b": heartbeat\n\n" + _OUTPUT + _DONE))
    before = draft.model_dump()
    result = probe_agent_model(draft, "fixture-key")
    assert result["ok"] is True and result["duration_ms"] >= 0
    assert draft.model_dump() == before
    assert len(requests) == 1
    request = requests[0]
    assert request.method == "POST"
    assert str(request.url) == "https://10.11.12.13:8443/v1/chat/completions"
    assert request.extensions["sni_hostname"] == "gateway.test"
    assert request.headers["Host"] == "gateway.test:8443"
    assert request.headers["Authorization"] == "Bearer fixture-key"
    body = json.loads(request.content)
    assert body["model"] == "draft" and body["stream"] and body["n"] == 1
    assert body["max_completion_tokens"] == 512
    assert body["thinking"]["type"] == "disabled" and body["temperature"] == 0.2
    assert body["top_p"] == 0.7
    assert len(body["messages"]) == 1 and body["messages"][0]["role"] == "user"
    assert not {"tools", "tool_choice", "functions"}.intersection(body)
    for value in ("fixture-key", "provider-echo", "gateway.test"):
        assert value not in str(result) + caplog.text


@pytest.mark.parametrize("extras,temperature", [({}, 0), ({"temperature": None}, None)])
def test_custom_auth_and_temperature(draft, network, extras, temperature):
    requests, responses, _ = network
    draft.model.authHeader = "accessKey"
    draft.model.authPrefix = ""
    draft.model.baseUrl = "https://api.deepseek.com"
    draft.model.maxTokens = 65
    draft.model.extraBody = {**extras, "tool_choice": "auto"}
    responses.append(response(_OUTPUT + _DONE))
    probe_agent_model(draft, "fixture-key")
    request = requests[0]
    assert request.headers["accessKey"] == "fixture-key" and "Authorization" not in request.headers
    body = json.loads(request.content)
    assert body["max_tokens"] == 65 and "max_completion_tokens" not in body
    assert "tool_choice" not in body
    if temperature is None:
        assert "temperature" not in body
    else:
        assert body["temperature"] == temperature


@pytest.mark.parametrize(
    "url",
    [
        "",
        "https:///foo",
        "file:///etc",
        "https://user:pass@gateway.test",
        "https://gateway.test/?key=secret",
        "http://gateway.test#token",
        "https://host:65536/",
        "https://127.0.0.1:8090",
        "http://127.1",
        "http://0x7f000001",
        "http://localhost.",
        "http://[::1]",
        "https://[::ffff:127.0.0.1]",
        "http://169.254.169.254",
        "http://100.100.100.200",
        "http://[fd00:ec2::254]",
        "http://0.0.0.0",
        "http://bad..host",
        "http://metadata.google.internal",
        "https://gateway.test\\@host",
        "http://gateway.test\n/",
    ],
)
def test_unsafe_endpoint_denied_without_network(url):
    with pytest.raises(ApplicationError) as exc:
        validate_agent_endpoint(url)
    assert exc.value.status_code == 422
    assert "secret" not in str(exc.value)


def test_mixed_dns_rejected_before_send(network, draft):
    requests, _, addresses = network
    addresses.append("169.254.169.254")
    with pytest.raises(ApplicationError):
        probe_agent_model(draft, "fixture-key")
    assert not requests


@pytest.mark.parametrize(
    "failure",
    [
        httpx.Response(302, headers={"location": "https://new.test/"}),
        httpx.Response(401, text="provider-echo"),
        httpx.ConnectError("provider-echo"),
        response(b"data: [DONE]\n\n"),
        response(_OUTPUT),
        response(b'data: {"choices":[{"delta":{"reasoning_content":"thought"}}]}\n\n' + _DONE),
        response(_OUTPUT + b'data: {"choices":[{"finish_reason":"length"}]}\n\n' + _DONE),
        response(_OUTPUT + b'data: {"error":{"message":"provider-echo"}}\n\n' + _DONE),
        response(_OUTPUT + b'data: {"choices":[{"finish_reason":"content_filter"}]}\n\n' + _DONE),
        response(b":" + b"x" * 1_000_000 + b"\n\n" + _OUTPUT + _DONE),
    ],
)
def test_failed_stream_is_safe_and_never_retried(network, draft, failure, caplog):
    requests, responses, _ = network
    responses.append(failure)
    with pytest.raises(ApplicationError) as exc:
        probe_agent_model(draft, "fixture-key")
    assert len(requests) == 1 and exc.value.status_code == 502
    for value in ("fixture-key", "provider-echo", "gateway.test"):
        assert value not in str(exc.value) + caplog.text


def test_heartbeat_does_not_extend_deadline(network, draft):
    class IdleStream(httpx.AsyncByteStream):
        async def __aiter__(self):
            yield b": heartbeat\n\n"
            await asyncio.sleep(0.2)
            yield _OUTPUT + _DONE

    requests, responses, _ = network
    draft.modelFirstResponseTimeoutMs = 50
    responses.append(
        httpx.Response(200, headers={"content-type": "text/event-stream"}, stream=IdleStream())
    )
    with pytest.raises(ApplicationError) as exc:
        probe_agent_model(draft, "fixture-key")
    assert exc.value.status_code == 504 and len(requests) == 1


def test_deadline_includes_slow_dns(network, draft, monkeypatch):
    requests, _, _ = network
    finished = Event()
    release = Event()

    def slow_lookup(*args, **kwargs):
        release.wait(timeout=2)
        finished.set()
        return []

    monkeypatch.setattr(socket, "getaddrinfo", slow_lookup)
    draft.modelFirstResponseTimeoutMs = 50
    try:
        with pytest.raises(ApplicationError) as exc:
            probe_agent_model(draft, "fixture-key")
        assert exc.value.status_code == 504 and not requests
        assert not finished.is_set()
    finally:
        release.set()
        assert finished.wait(timeout=2)


def test_split_frames_and_effective_body(network, draft):
    class EventStream(httpx.AsyncByteStream):
        async def __aiter__(self):
            yield _OUTPUT[:13]
            yield _OUTPUT[13:] + _DONE.split(b"data: [DONE]")[0]
            yield b'data: {"choices":[],"usage":{"total_tokens":23}}\n\n'
            yield b"data: [DONE]\r\n\r\n"

    _, responses, _ = network
    responses.append(
        httpx.Response(200, headers={"content-type": "text/event-stream"}, stream=EventStream())
    )
    assert probe_agent_model(draft, "fixture-key")["ok"]


def test_compatible_gateway_with_explicit_finish_and_clean_eof(network, draft):
    _, responses, _ = network
    responses.append(
        response(
            b'data: {"choices":[],"prompt_filter_results":[]}\n\n'
            + _OUTPUT
            + b'data: {"choices":[{"delta":null,"finish_reason":"stop"}]}\n\n'
        )
    )
    assert probe_agent_model(draft, "fixture-key")["ok"]
