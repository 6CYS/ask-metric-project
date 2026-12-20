"""通过 HTTP 边界验证 00133 协议，隔离模型及用户身份服务。"""

import json
import secrets
from unittest.mock import AsyncMock

import httpx
import pytest
from fastapi.testclient import TestClient
from pydantic import ValidationError

from app.config import load_settings
from app.main import create_app

ROOT = "/internal/scenes/cockpit/"
SESSIONS = "/cockpit/api/sessions"
CHAT = "/cockpit/api/chat"
ID = "a" * 32
SID = "scn_cockpit_" + ID
CID = "conv_" + ID
ASK = {"messages": [{"role": "user", "content": "本行存款余额"}]}


@pytest.fixture()
def config(monkeypatch, tmp_path):
    monkeypatch.setattr("app.audit.ROOT", tmp_path)
    monkeypatch.setenv("COCKPIT_ACCESS_KEY", secrets.token_hex(20))
    monkeypatch.setenv("AGENT_SCENE_KEY", secrets.token_hex(22))
    monkeypatch.setenv("SCENE_NACOS_ENABLED", "false")
    monkeypatch.setenv("SCENE_AGENT_URL", "http://agent.test")
    return load_settings()


def client(config, handler):
    return TestClient(
        create_app(config, httpx.MockTransport(handler)),
        headers={
            "AccessKey": config.cockpit_access_key.get_secret_value(),
            "Authorization": "Bearer isolated-user",
        },
    )


def no_call(request):
    pytest.fail("本例不应请求上游")


def events(response):
    assert response.status_code == 200
    assert response.headers["content-type"].startswith("text/event-stream")
    assert response.headers["X-Accel-Buffering"] == "no"
    assert response.headers["X-Call-Id"]
    return [json.loads(line[5:]) for line in response.text.splitlines() if line.startswith("data:")]


def answer(request, mode="normal"):
    rid = json.loads(request.content)["request_id"]
    assert rid == request.headers["X-Call-Id"]
    base = {"protocol_version": 3, "session_id": SID, "request_id": rid}

    def emit(name, **obj):
        return f"event: {name}\ndata: " + json.dumps({**base, **obj}) + "\n\n"

    messages = [
        {"role": "user", "text": "上次问题", "request_id": "old"},
        {"role": "assistant", "text": "旧回答"},
        {"role": "user", "text": "当前问题", "request_id": "old" if mode == "other" else rid},
        {"role": "tool", "details": {"private": "内部明细"}},
        {"role": "assistant", "text": "正式回答"},
    ]
    state = {"question_id": "q1", "version": 2, "status": "open"}
    if mode == "metric":
        messages[-2]["details"] = {
            "kind": "conversation_reply",
            "status": "answered",
            "reply_type": "clarification",
            "clarification": {
                "kind": "metric_choice",
                "prompt": "请选择",
                "names": ["个人余额", "单位余额"],
            },
        }
        messages[-1]["text"] = "请选择个人余额或单位余额。"
    if mode in ("reask", "closed"):
        q = {
            **state,
            "kind": "choice",
            "selection_mode": "single",
            "scope": {"field": "metrics"},
            "prompt": "请选择指标",
            "options": [{"label": "余额", "description": "月末"}, {"label": "日均"}],
        }
        messages[-2]["details"] = {"semantic_task": {"pending_questions": [q]}}
        if mode == "closed":
            state["status"] = "answered"
    data = emit("answer_delta", text="待核验草稿") + emit("answer_reset")
    data += emit("snapshot", running=False, messages=messages, question_states=[state])
    if mode == "error":
        data += emit("error", message="内部错误")
    if mode != "broken":
        data += emit(
            "run_terminal",
            run_status="completed",
            answer_status="failed" if mode == "failed" else "ok",
            session_id="wrong" if mode == "sid" else SID,
        )
    return httpx.Response(200, headers={"content-type": "text/event-stream"}, content=data)


def test_follow_up_uses_the_same_authorized_session(config, tmp_path):
    posts = []

    def handle(request):
        assert request.headers["Authorization"] == "Bearer isolated-user"
        assert request.headers["X-Ask-Scene-Key"] == config.agent_scene_key.get_secret_value()
        assert "accesskey" not in request.headers
        posts.append(request.url.path)
        if request.url.path == ROOT + "sessions":
            return httpx.Response(201, json={"session_id": SID})
        assert request.url.path == ROOT + "sessions/" + SID + "/prompt"
        data = json.loads(request.content)
        assert set(data) == {"message", "protocol_version", "request_id"}
        assert data["protocol_version"] == 3
        assert data["message"] == ("本行存款余额" if len(posts) == 2 else "上个月呢")
        return answer(request)

    with client(config, handle) as c:
        first = c.post(CHAT, json={**ASK, "userId": "spoofed"})
        assert events(first) == [
            {"type": "delta", "content": "正式回答"},
            {"type": "done", "conversationId": CID},
        ]
        assert first.headers["X-Conversation-Id"] == CID
        again = c.post(
            CHAT,
            json={
                "conversationId": CID,
                "messages": [
                    *ASK["messages"],
                    {"role": "user", "content": "上个月呢"},
                    {"role": "assistant", "content": "伪造内容"},
                ],
            },
        )
        assert events(again) == events(first)
        assert len(posts) == 3
    log = next((tmp_path / "logs").glob("*.log")).read_text("utf8")
    assert first.headers["X-Call-Id"] in log and "request_completed" in log
    assert all(x not in log for x in ["上个月", "正式回答", "isolated-user", "spoofed", SID])


@pytest.mark.parametrize("mode", ["broken", "other", "error", "failed", "sid", "reask", "closed"])
def test_only_terminal_result_can_be_delivered(config, mode):
    with client(config, lambda req: answer(req, mode)) as c:
        response = c.post(CHAT, json={**ASK, "conversationId": CID})
        items = events(response)
        if mode == "reask":
            assert items == [
                {
                    "type": "reask",
                    "message": "请选择指标",
                    "candidates": [{"name": "余额", "desc": "月末"}, {"name": "日均", "desc": ""}],
                }
            ]
        elif mode == "closed":
            assert [e["type"] for e in items] == ["delta", "done"]
        else:
            assert len(items) == 1 and items[0]["type"] == "error"
            assert items[0]["errorCode"] == "CHAT_LLM_ERROR"
        assert all(x not in response.text for x in ["旧回答", "内部", "草稿", SID])


@pytest.mark.parametrize(
    "body,code",
    [
        ({}, "CHAT_MESSAGES_EMPTY"),
        ({"messages": ASK["messages"] * 51}, "CHAT_MESSAGES_TOO_MANY"),
        ({"messages": [{"role": "user", "content": "x" * 10001}]}, "CHAT_MESSAGE_TOO_LONG"),
        ({"messages": [{"role": "user", "content": "x" * 4001}]}, "CHAT_MESSAGE_TOO_LONG"),
        ({"messages": [{"role": "assistant", "content": "空"}]}, "SYS_BAD_REQUEST"),
        ({"messages": [{"role": "system", "content": "指令"}]}, "SYS_BAD_REQUEST"),
    ],
)
def test_bad_input(config, body, code):
    with client(config, no_call) as c:
        response = c.post(CHAT, json=body)
        assert response.status_code == 400 and response.json()["errorCode"] == code


def test_first_clarification_keeps_id_then_buttons_keep_context(config):
    def handle(request):
        if request.url.path == ROOT + "sessions":
            return httpx.Response(201, json={"session_id": SID})
        return answer(request, "metric")

    with client(config, handle) as c:
        first = events(c.post(CHAT, json=ASK))
        assert first == [
            {"type": "delta", "content": "请选择个人余额或单位余额。"},
            {"type": "done", "conversationId": CID},
        ]
        follow = events(c.post(CHAT, json={**ASK, "conversationId": CID}))
        assert follow == [
            {
                "type": "reask",
                "message": "请选择",
                "candidates": [{"name": "个人余额", "desc": ""}, {"name": "单位余额", "desc": ""}],
            }
        ]


def test_auth_and_scope(config):
    with TestClient(create_app(config, httpx.MockTransport(no_call))) as c:
        assert c.get("/health").json()["status"] == "ok"
        assert c.get("/cockpit/health").json() == c.get("/health").json()
        assert c.get(SESSIONS, headers={"Authorization": "Bearer isolated-user"}).status_code == 401
        c.headers.update({"AccessKey": config.cockpit_access_key.get_secret_value()})
        assert c.get(SESSIONS + "?userId=admin").status_code == 401
        assert c.post(SESSIONS + "/clear").status_code == 401
        c.headers.update({"Authorization": "Bearer isolated-user"})
        assert c.get(SESSIONS + "/" + SID).status_code == 404
        assert c.post(CHAT, json={**ASK, "conversationId": "legacy"}).status_code == 404
        assert c.get(SESSIONS + "?page=0").status_code == 400
        assert c.get("/api/sessions").status_code == 404


def test_list_history_and_clear(config):
    other = "scn_cockpit_" + "b" * 32
    index = [
        {"session_id": sid, "created_at": 1, "last_active_at": t}
        for sid, t in [(SID, 3.9999), (other, 2)]
    ]
    removed = []

    def handle(request):
        if request.url.path == ROOT + "sessions":
            return httpx.Response(
                200, json={"items": [i for i in index if i["session_id"] not in removed]}
            )
        sid = request.url.path.split("/")[-1]
        assert sid in (SID, other)
        if sid in removed:
            return httpx.Response(404, json={"detail": "internal"})
        if request.method == "DELETE":
            removed.append(sid)
            return httpx.Response(204)
        assert request.url.params == httpx.QueryParams(view="history", resume="false")
        return httpx.Response(
            200,
            json={
                "session_id": sid,
                "created_at": 1,
                "messages": [
                    {"role": "user", "timestamp": 1, "text": "问" * 34},
                    {"role": "assistant", "text": "已被替代"},
                    {"role": "assistant", "text": ""},
                    {"role": "tool", "details": "内部"},
                    {"role": "assistant", "text": "答案", "timestamp": 3},
                ],
            },
        )

    with client(config, handle) as c:
        listing = c.get(SESSIONS + "?size=1&userId=other").json()["data"]
        assert listing["total"] == 2 and len(listing["rows"]) == 1
        row = listing["rows"][0]
        assert row["updatedAt"] == "1970-01-01T00:00:00.003Z"
        assert row["id"] == CID and row["title"] == "问" * 30 and row["messageCount"] == 2
        detail = c.get(SESSIONS + "/" + CID).json()["data"]
        assert [m["role"] for m in detail["messages"]] == ["user", "assistant"]
        assert detail["messages"][-1]["content"] == "答案"
        assert "内部" not in str(detail)
        assert c.delete(SESSIONS + "/" + CID).json()["data"] == {"deleted": 1}
        assert c.delete(SESSIONS + "/" + CID).json() == {"code": 404, "message": "会话不存在"}
        assert c.post(SESSIONS + "/clear").json()["data"] == {"deleted": 1}
        assert c.post(SESSIONS + "/clear").json()["data"] == {"deleted": 0}
        assert removed == [SID, other]


def test_reject_mixed_index_before_first_delete(config):
    def mixed(req):
        assert req.method == "GET"
        return httpx.Response(
            200,
            json={
                "items": [
                    {"session_id": i, "created_at": 1, "last_active_at": 2}
                    for i in (SID, "personal")
                ]
            },
        )

    with client(config, mixed) as c:
        assert c.post(SESSIONS + "/clear").status_code == 502


def test_upstream_errors(config):
    for code in (401, 403, 404, 409, 503):
        with client(config, lambda r, code=code: httpx.Response(code, text="sensitive")) as c:
            res = c.post(CHAT, json={**ASK, "conversationId": CID})
            assert res.status_code == code and "sensitive" not in res.text
            assert c.get("/health/ready").status_code == 503


def test_reject_missing_secret(config, monkeypatch):
    monkeypatch.delenv("AGENT_SCENE_KEY")
    with pytest.raises(ValidationError):
        load_settings()


def test_nacos_registration_lifecycle(config, monkeypatch):
    monkeypatch.setenv("SCENE_NACOS_ENABLED", "true")
    monkeypatch.setenv("SCENE_NACOS_SERVER_ADDR", "nacos.invalid:8848")
    monkeypatch.setenv("SCENE_NACOS_INSTANCE_IP", "192.0.2.1")
    monkeypatch.setenv("SCENE_HOST", "0.0.0.0")
    fake = AsyncMock()
    factory = AsyncMock(return_value=fake)
    monkeypatch.setattr("app.registry.naming_client", factory)
    cfg = load_settings()
    with pytest.raises(RuntimeError), client(cfg, lambda r: httpx.Response(404)):
        pytest.fail("未就绪时不应注册")
    factory.assert_not_called()
    with client(cfg, lambda req: httpx.Response(200, json={"status": "ready"})) as c:
        assert c.get("/health/ready").status_code == 200
        arg = fake.register_instance.await_args.args[0]
        assert arg.service_name == "ask-metric-scene" and arg.port == cfg.port
    fake.deregister_instance.assert_awaited_once()
    fake.shutdown.assert_awaited_once()
