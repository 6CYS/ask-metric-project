"""问数模型管理只在隔离的配置库、Nacos 和模型边界验证。"""

import json
from types import SimpleNamespace

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from sqlalchemy import create_engine

from ask_metric.api.dependencies import require_actor
from ask_metric.api.routes import runtime_configuration
from ask_metric.application.agent_runtime_configuration import import_agent_runtime
from ask_metric.application.requests import ActorContext
from ask_metric.core.config_crypto import decrypt_config_value, encrypt_config_value
from ask_metric.core.errors import install_exception_handlers
from ask_metric.infrastructure.config_center.nacos import (
    AGENT_MODEL_DATA_ID,
    AGENT_SECURITY_DATA_ID,
    ConfigCenterConflict,
    ConfigCenterError,
    NacosConfigStore,
)
from ask_metric.infrastructure.configuration_repository import DatabaseConfigRepository
from ask_metric.infrastructure.db.configuration import TABLES

URL = "/api/v1/runtime-config/agent-runtime"
HEADER = {"X-Model-Admin-Token": "isolated"}
MASTER = bytes(range(16))
LEGACY = "AGENT_MODEL_API_KEY"


def document():
    return {
        "schema_version": 1,
        "model": {
            "baseUrl": "https://model.invalid/v1",
            "name": "isolated",
            "authHeader": "Authorization",
            "authPrefix": "Bearer",
            "apiKeyEnv": LEGACY,
            "userMessageSuffix": "",
            "extraBody": {"thinking": {"type": "disabled"}, "vendor": {"keep": True}},
            "contextWindow": 128000,
            "maxTokens": 8192,
        },
        "modelRetry": {"enabled": True, "maxRetries": 1, "baseDelayMs": 1000},
        "modelStreamIdleTimeoutMs": 30000,
        "modelFirstResponseTimeoutMs": 30000,
        "answerStreaming": True,
        "topicQueryEnabled": False,
        "compaction": {"enabled": True, "reserveTokens": 16384, "keepRecentTokens": 20000},
    }


class Center(NacosConfigStore):
    def __init__(self):
        self.documents = {
            AGENT_MODEL_DATA_ID: document(),
            AGENT_SECURITY_DATA_ID: {
                LEGACY: encrypt_config_value("old-isolated", MASTER),
                "AGENT_SESSION_DATABASE_URL": "unrelated",
            },
        }
        self.revisions = dict.fromkeys(self.documents, "initial")
        self.failing = None

    def read_json_with_revision(self, data_id):
        return json.loads(json.dumps(self.documents[data_id])), self.revisions[data_id]

    def publish_json(self, data_id, value, *, expected_revision=None):
        if self.failing == data_id:
            raise ConfigCenterError("unavailable")
        if expected_revision != self.revisions[data_id] or self.failing == "stale-" + data_id:
            raise ConfigCenterConflict("stale")
        self.documents[data_id] = value
        self.revisions[data_id] += "-updated"
        return self.revisions[data_id]


@pytest.fixture
def client(tmp_path):
    engine = create_engine(f"sqlite:///{tmp_path / 'app.db'}")
    for table in TABLES:
        table.create(engine)
    repo = DatabaseConfigRepository(engine)
    import_agent_runtime(repo, json.dumps(document()), actor="setup")
    master = tmp_path / "master.key"
    master.write_text(MASTER.hex())
    model_path = tmp_path / "model.json"
    model_path.write_text(json.dumps(document()))
    app = FastAPI()
    app.state.settings = SimpleNamespace(
        business_configuration_storage="database",
        model_configuration_storage="nacos",
        model_admin_write_enabled=True,
        model_admin_token_required=True,
        model_admin_token="isolated",
        ask_metric_config_sm4_key_file=master,
        ask_metric_agent_credential_dir=None,
        agent_model_config_path=model_path,
        _config_center=Center(),
    )
    app.state.shared_configuration_repository = repo
    app.state.role = "SYSTEM_ADMIN"
    app.dependency_overrides[require_actor] = lambda: ActorContext(
        subject="editor",
        role_code=app.state.role,
        authentication_method="test",
        trust_level="authenticated",
    )
    app.include_router(runtime_configuration.router)
    install_exception_handlers(app)
    with TestClient(app) as http:
        yield http
    engine.dispose()


def draft(client):
    response = client.get(URL, params={"management": "true"})
    assert response.status_code == 200
    return {key: response.json()[key] for key in ("revision", "document")}


def test_nacos_roundtrip_rotation_and_blank_preserves(client):
    center = client.app.state.settings._config_center
    current = client.get(URL, params={"management": "true"}).json()
    assert current["storage"] == "nacos" and current["api_key_configured"]
    assert current["document"] == document()
    assert "old-isolated" not in str(current) and "ENC[" not in str(current)
    body = draft(client)
    body["document"]["model"]["extraBody"].update(temperature=None, top_p=0.9, top_k=5)
    body["api_key"] = "new-isolated"
    saved = client.put(URL, json=body, headers=HEADER)
    assert saved.status_code == 200
    assert saved.json()["api_key_configured"] and saved.json()["storage"] == "nacos"
    assert "new-isolated" not in saved.text and "ENC[" not in saved.text
    ref = saved.json()["document"]["model"]["apiKeyEnv"]
    security = center.documents[AGENT_SECURITY_DATA_ID]
    assert ref != LEGACY and decrypt_config_value(security[ref], MASTER) == "new-isolated"
    assert decrypt_config_value(security[LEGACY], MASTER) == "old-isolated"
    assert security["AGENT_SESSION_DATABASE_URL"] == "unrelated"
    assert "new-isolated" not in json.dumps(center.documents)
    assert client.put(URL, json=body, headers=HEADER).status_code == 409
    assert len(security) == 3
    updated = draft(client)
    assert updated["document"]["model"]["extraBody"]["temperature"] is None
    updated["document"]["model"]["name"] = "another"
    response = client.put(URL, json={**updated, "api_key": ""}, headers=HEADER)
    assert response.status_code == 200
    assert response.json()["document"]["model"]["apiKeyEnv"] == ref
    assert client.get(URL).json()["document"] == updated["document"]


@pytest.mark.parametrize("storage", ["inherit", "file"])
def test_local_key_references_do_not_enter_history_as_secrets(client, storage):
    settings = client.app.state.settings
    settings.model_configuration_storage = storage
    settings._config_center = None
    key_dir = settings.ask_metric_config_sm4_key_file.parent / "agent-model-credentials"
    first = client.get(URL).json()["version_id"]
    saved = client.put(URL, json={**draft(client), "api_key": "new-isolated"}, headers=HEADER)
    assert saved.status_code == 200
    key = saved.json()["document"]["model"]["apiKeyEnv"]
    path = key_dir / (key + ".key")
    assert path.stat().st_mode & 0o077 == 0
    assert decrypt_config_value(path.read_text().strip(), MASTER) == "new-isolated"
    assert saved.json()["storage"] == ("database" if storage == "inherit" else "file")
    assert client.get(URL + "?management=true").json()["api_key_configured"]
    assert "new-isolated" not in client.get(URL).text
    if storage == "inherit":
        assert client.get(f"{URL}/{first}").json()["document"]["model"]["apiKeyEnv"] == LEGACY
        for record in client.app.state.shared_configuration_repository.versions("agent-runtime"):
            assert "new-isolated" not in record.content and "ENC[" not in record.content


@pytest.mark.parametrize("source", [AGENT_MODEL_DATA_ID, AGENT_SECURITY_DATA_ID])
@pytest.mark.parametrize("conflict", [False, True])
def test_incomplete_publication_preserves_active_credentials(client, source, conflict):
    center = client.app.state.settings._config_center
    body = draft(client)
    center.failing = ("stale-" if conflict else "") + source
    result = client.put(URL, json={**body, "api_key": "new-isolated"}, headers=HEADER)
    assert result.status_code == (409 if conflict else 503)
    assert "new-isolated" not in result.text
    assert draft(client) == body
    assert (
        decrypt_config_value(center.documents[AGENT_SECURITY_DATA_ID][LEGACY], MASTER)
        == "old-isolated"
    )


def test_test_draft_never_publishes_or_forwards_key_to_changed_url(client, monkeypatch):
    sent = []

    def probe(document, api_key):
        sent.append((document.model.name, api_key))
        return {"ok": True, "duration_ms": 1, "summary": "已收到模型响应"}

    monkeypatch.setattr(runtime_configuration, "probe_agent_model", probe)
    original = draft(client)
    body = draft(client)
    body["document"]["model"]["name"] = "draft"
    test = URL + "/test"
    assert client.post(test, json=body, headers=HEADER).json()["ok"]
    body["document"]["model"]["baseUrl"] = "https://other.invalid"
    assert client.post(test, json=body, headers=HEADER).status_code == 422
    assert client.put(URL, json=body, headers=HEADER).status_code == 422
    body["api_key"] = "new-isolated"
    result = client.post(test, json=body, headers=HEADER)
    assert result.status_code == 200 and "new-isolated" not in result.text
    assert sent == [("draft", "old-isolated"), ("draft", "new-isolated")]
    assert draft(client) == original
    assert len(client.app.state.settings._config_center.documents[AGENT_SECURITY_DATA_ID]) == 2


def test_management_permissions_and_rejected_fields(client):
    original = draft(client)
    for method, url in ((client.put, URL), (client.post, URL + "/test")):
        assert method(url, json=original).status_code == 403
        client.app.state.role = "USER"
        assert client.get(URL + "?management=true").status_code == 403
        assert client.get(URL).status_code == 200
        assert method(url, json=original, headers=HEADER).status_code == 403
        client.app.state.role = "SYSTEM_ADMIN"
        client.app.state.settings.model_admin_write_enabled = False
        assert method(url, json=original, headers=HEADER).status_code == 403
        client.app.state.settings.model_admin_write_enabled = True
        for change in (
            {"apiKeyEnv": LEGACY + "_" + "A" * 32},
            {"authHeader": "Host"},
            {"baseUrl": "https://other.invalid"},
            {"name": " "},
            {"extraBody": {"temperature": 3}},
            {"extraBody": {"top_p": True}},
            {"extraBody": {"messages": []}},
            {"extraBody": {"nested": {"apiKey": "must-not-echo"}}},
        ):
            body = draft(client)
            body["document"]["model"].update(change)
            response = method(url, json=body, headers=HEADER)
            assert response.status_code == 422
            assert "must-not-echo" not in response.text
    assert draft(client) == original


def test_database_with_nacos_protects_credential_and_supports_frozen_versions(client):
    settings = client.app.state.settings
    settings.model_configuration_storage = "inherit"
    previous = client.get(URL).json()
    center = settings._config_center
    before = center.documents[AGENT_MODEL_DATA_ID]
    response = client.put(URL, json={**draft(client), "api_key": "new-isolated"}, headers=HEADER)
    assert response.status_code == 200
    assert response.json()["storage"] == "database"
    assert response.json()["api_key_configured"] is True
    assert client.get(URL + "/" + previous["version_id"]).json() == previous
    assert center.documents[AGENT_MODEL_DATA_ID] == before
    assert len(center.documents[AGENT_SECURITY_DATA_ID]) == 3
    assert "ENC[" not in client.get(URL).text


def test_missing_master_key_never_downgrades_to_plaintext(client):
    settings = client.app.state.settings
    settings.ask_metric_config_sm4_key_file.unlink()
    original = draft(client)
    assert client.get(URL + "?management=true").json()["api_key_configured"] is None
    result = client.put(URL, json={**original, "api_key": "new-isolated"}, headers=HEADER)
    assert result.status_code == 503
    assert "new-isolated" not in result.text
    assert draft(client) == original
    assert len(settings._config_center.documents[AGENT_SECURITY_DATA_ID]) == 2


def test_legacy_passthrough_and_budget_validation(client):
    old = client.app.state.settings._config_center.documents[AGENT_MODEL_DATA_ID]
    old["model"]["extraBody"].update(top_p=None, top_k=-1, reasoning_effort=None)
    body = draft(client)
    body["document"]["model"]["name"] = "updated"
    saved = client.put(URL, json=body, headers=HEADER)
    assert saved.status_code == 200 and saved.json()["document"] == body["document"]
    for change in (
        {"modelFirstResponseTimeoutMs": 0},
        {"modelStreamIdleTimeoutMs": 600001},
        {"modelRetry": {"enabled": True, "maxRetries": 6, "baseDelayMs": 100}},
    ):
        body = draft(client)
        body["document"].update(change)
        assert client.put(URL, json=body, headers=HEADER).status_code == 422
    body = draft(client)
    body["document"]["model"]["authPrefix"] = "Bearer new-isolated"
    response = client.put(URL, json={**body, "api_key": "new-isolated"}, headers=HEADER)
    assert response.status_code == 422 and "new-isolated" not in response.text


def test_preserve_unusual_budgets_but_reject_new_unsupported_overrides(client):
    doc = client.app.state.settings._config_center.documents[AGENT_MODEL_DATA_ID]
    doc["modelFirstResponseTimeoutMs"] = 900000
    doc["modelRetry"]["maxRetries"] = 7
    doc["model"]["extraBody"]["chat_template_kwargs"] = {"enable_thinking": "custom"}
    body = draft(client)
    body["api_key"] = "rotated-isolated"
    assert client.put(URL, json=body, headers=HEADER).status_code == 200
    for change in ({"tool_choice": "required"}, {"store": True}):
        body = draft(client)
        body["document"]["model"]["extraBody"].update(change)
        assert client.put(URL, json=body, headers=HEADER).status_code == 422
    body = draft(client)
    body["document"]["model"]["extraBody"].update(tool_choice="auto", store=False)
    assert client.put(URL, json=body, headers=HEADER).status_code == 200
