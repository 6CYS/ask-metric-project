from types import SimpleNamespace

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from sqlalchemy import create_engine

from ask_metric.api.dependencies import require_actor
from ask_metric.api.routes.runtime_configuration import router
from ask_metric.application.agent_runtime_configuration import import_agent_runtime
from ask_metric.application.business_skills import DatabaseBusinessSkills, import_skills
from ask_metric.application.requests import ActorContext
from ask_metric.core.errors import install_exception_handlers
from ask_metric.infrastructure.configuration_repository import DatabaseConfigRepository
from ask_metric.infrastructure.db.configuration import TABLES

ADMIN = "/api/v1/runtime-config/inquiry-prompt"
RUNTIME = "/api/v1/runtime-config/agent-runtime"
TOKEN = {"X-Model-Admin-Token": "isolated"}


@pytest.fixture
def client(tmp_path):
    engine = create_engine(f"sqlite:///{tmp_path / 'config.db'}")
    for table in TABLES:
        table.create(engine)
    repo = DatabaseConfigRepository(engine)
    import_agent_runtime(
        repo,
        """{
            "model":{"baseUrl":"https://unused.invalid","name":"isolated",
                     "authHeader":"Authorization","authPrefix":"","userMessageSuffix":"",
                     "extraBody":{},"contextWindow":1000,"maxTokens":100},
            "modelRetry":{"enabled":false,"maxRetries":1,"baseDelayMs":1},
            "modelStreamIdleTimeoutMs":100,"modelFirstResponseTimeoutMs":100,
            "answerStreaming":true,"topicQueryEnabled":false,
            "compaction":{"enabled":false,"reserveTokens":100,"keepRecentTokens":100}
        }""",
        actor="setup",
    )
    app = FastAPI()
    app.state.shared_configuration_repository = repo
    app.state.settings = SimpleNamespace(
        business_configuration_storage="database",
        model_configuration_storage="inherit",
        model_admin_write_enabled=True,
        model_admin_token_required=True,
        model_admin_token="isolated",
    )
    app.include_router(router)
    install_exception_handlers(app)
    app.state.role = "SYSTEM_ADMIN"
    app.dependency_overrides[require_actor] = lambda: ActorContext(
        subject="editor",
        role_code=app.state.role,
        authentication_method="test",
        trust_level="authenticated",
    )
    with TestClient(app) as http:
        yield http
    engine.dispose()


def test_management_permissions_and_validation(client):
    payload = {"revision": "builtin-1", "document": {"behavior": "", "style": "简短"}}
    client.app.state.role = "USER"
    assert client.get(ADMIN).status_code == 403
    assert client.put(ADMIN, json=payload, headers=TOKEN).status_code == 403
    client.app.state.role = "SYSTEM_ADMIN"
    assert client.put(ADMIN, json=payload).status_code == 403
    client.app.state.settings.model_admin_write_enabled = False
    assert client.put(ADMIN, json=payload, headers=TOKEN).status_code == 403
    client.app.state.settings.model_admin_write_enabled = True
    for field in (
        {"protocol": "替换协议"},
        {"style": "{unknown}"},
        {"behavior": "{{calendar_date}}"},
        {"behavior": "{calendar_date!r}"},
        {"behavior": "超" * 1201},
    ):
        body = {**payload, "document": {**payload["document"], **field}}
        assert client.put(ADMIN, json=body, headers=TOKEN).status_code == 422
    assert client.get(ADMIN).json()["history"] == []
    assert not client.app.state.shared_configuration_repository.versions("inquiry-prompt")


def test_publish_frozen_runtime_conflict_and_rollback(client):
    def read(version):
        result = client.get(RUNTIME, params={"prompt_version": version})
        assert result.status_code == 200
        return result.json()["inquiry_prompt"]

    assert "inquiry_prompt" not in client.get(RUNTIME).json()
    initial = read("current")
    assert initial["version_id"] == "builtin-1"
    body = {
        "revision": initial["version_id"],
        "document": {"behavior": "今天为{calendar_date}", "style": "分段"},
    }
    published = client.put(ADMIN, json=body, headers=TOKEN).json()
    active = read("current")
    assert active["document"] == body["document"]
    assert active["version_id"] == published["current"]["version_id"]
    assert read(initial["version_id"]) == initial
    second = {"revision": published["revision"], "document": {"style": "简洁", "behavior": ""}}
    changed = client.put(ADMIN, json=second, headers=TOKEN).json()
    assert read("current")["document"] == second["document"]
    assert read(active["version_id"]) == active
    assert client.put(ADMIN, json=second, headers=TOKEN).status_code == 409
    model_id = client.get(RUNTIME).json()["version_id"]
    rollback = {"revision": changed["revision"], "rollback_version_id": model_id}
    assert client.put(ADMIN, json=rollback, headers=TOKEN).status_code == 404
    assert client.get(RUNTIME, params={"prompt_version": model_id}).status_code == 404
    rollback["rollback_version_id"] = active["version_id"]
    restored = client.put(ADMIN, json=rollback, headers=TOKEN).json()
    assert restored["current"]["action"] == "rollback"
    assert restored["current"]["version_id"] != active["version_id"]
    assert read("current")["document"] == body["document"]
    assert read(changed["current"]["version_id"])["document"] == second["document"]


def test_skill_version_matches_current_and_pinned_runtime(client):
    repo = client.app.state.shared_configuration_repository
    original = import_skills(
        repo,
        [
            {"name": "inquiry-analysis", "description": "适用范围", "content": "方法"},
            {"name": "other", "description": "旧说明", "content": "旧方法"},
        ],
        actor="setup",
    )
    store = DatabaseBusinessSkills(repo)
    item = store.list()[0]
    assert item["version_id"] == original.id
    assert [skill["name"] for skill in store.runtime()["skills"]] == ["inquiry-analysis"]
    updated = store.change(item["name"], item["revision"], content="新方法", actor="editor")
    assert updated["version_id"] == store.runtime()["version_id"]
    assert store.runtime(original.id)["skills"][0]["content"] == "方法"
    assert store.runtime()["skills"][0]["content"] == "新方法"


def test_disabled_skill_runtime_retains_version_without_exposing_content(client):
    repo = client.app.state.shared_configuration_repository
    original = import_skills(
        repo,
        [
            {
                "name": "inquiry-analysis",
                "description": "适用范围",
                "content": "已停用的方法正文",
                "disable_model_invocation": True,
            }
        ],
        actor="setup",
    )
    store = DatabaseBusinessSkills(repo)
    assert store.runtime(original.id) == {
        "version_id": original.id,
        "skills": [],
        "disabled_names": ["inquiry-analysis"],
    }


def test_skill_history_is_admin_only_and_rollback_preserves_other_methods(client):
    from ask_metric.api.routes.business_skills import router as skill_router

    client.app.include_router(skill_router)
    repo = client.app.state.shared_configuration_repository
    initial = import_skills(
        repo,
        [
            {"name": "inquiry-analysis", "description": "分析", "content": "初稿"},
            {"name": "other", "description": "旧说明", "content": "内部未接入"},
        ],
        actor="setup",
    )
    store = DatabaseBusinessSkills(repo)
    path = "/api/v1/business-skills/inquiry-analysis"
    item = store.list()[0]
    changed = store.change(item["name"], item["revision"], content="新正文", actor="editor")
    history = client.get(path + "/versions")
    assert history.status_code == 200
    assert history.headers["cache-control"] == "no-store"
    assert "内部未接入" not in history.text
    assert history.json()["version_id"] == changed["version_id"]
    old, = history.json()["items"]
    assert old["content"] == "初稿" and old["version_id"] == initial.id
    body = {"revision": changed["revision"], "rollback_version_id": initial.id}
    assert client.put(path, json=body).status_code == 403
    assert client.put(path, json={**body, "content": "篡改"}, headers=TOKEN).status_code == 422
    assert client.post(path + "/restore", json=body, headers=TOKEN).status_code == 422
    stale = client.put(path, json={**body, "revision": item["revision"]}, headers=TOKEN)
    assert stale.status_code == 409
    assert client.put(
        path, json={**body, "rollback_version_id": "absent"}, headers=TOKEN
    ).status_code == 404
    client.app.state.role = "USER"
    assert client.get(path + "/versions").status_code == 403
    assert client.put(path, json=body, headers=TOKEN).status_code == 403
    client.app.state.role = "SYSTEM_ADMIN"
    saved = client.put(path, json=body, headers=TOKEN)
    assert saved.status_code == 200
    assert saved.json()["content"] == "初稿"
    assert saved.json()["version_id"] not in {initial.id, changed["version_id"]}
    assert store.runtime(changed["version_id"])["skills"][0]["content"] == "新正文"
    head = repo.read("business-skills")
    assert head.action == "rollback" and head.source_version_id == initial.id
    assert store.list()[1]["content"] == "内部未接入"
