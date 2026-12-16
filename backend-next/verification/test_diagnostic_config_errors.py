"""配置读取失败应返回安全的业务错误，不能暴露文件内容和路径。"""

from pathlib import Path
from types import SimpleNamespace

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from ask_metric.api.routes import analysis
from ask_metric.core.errors import ApplicationError, install_exception_handlers
from ask_metric.infrastructure.model.configuration import PromptConfigRepository
from ask_metric.infrastructure.semantic.configuration import SemanticConfigRepository


@pytest.mark.parametrize(
    "repo,kind",
    [
        (SemanticConfigRepository, "SEMANTIC"),
        (PromptConfigRepository, "PROMPT"),
    ],
)
@pytest.mark.parametrize(
    "sample,reason",
    [
        (None, "MISSING"),
        (b"[secret", "INVALID"),
        (b"\xff", "INVALID"),
        (b'{"prompts": ["secret"]}', "INVALID"),
        (b"[]", "INVALID"),
    ],
)
def test_local_config_errors(tmp_path, repo, kind, sample, reason):
    path = tmp_path / "secret.json"
    if sample is not None:
        path.write_bytes(sample)
    with pytest.raises(ApplicationError) as error:
        repo(path).load()
    assert error.value.code == f"{kind}_CONFIG_{reason}"
    assert error.value.status_code == 503
    assert "secret" not in error.value.message
    assert error.value.details is None


def test_prompt_file_read_failure_and_legacy_template(tmp_path):
    with pytest.raises(ApplicationError) as error:
        PromptConfigRepository(tmp_path).load()
    assert error.value.code == "PROMPT_CONFIG_UNREADABLE"
    file = tmp_path / "p.json"
    file.write_text('{"prompts":{"intent_routing":null}}', encoding="utf-8")
    assert not PromptConfigRepository(file).load().prompts


def test_catalog_missing_file_only_affects_approximate_search(tmp_path):
    app = FastAPI()
    app.include_router(analysis.router)
    install_exception_handlers(app)
    app.state.settings = SimpleNamespace(
        semantic_config_path=tmp_path / "private.json", _config_center=None
    )
    exact = {"items": [{"match_type": "exact"}]}

    def search(keyword, **kw):
        return exact if keyword == "exact" else {"items": []}

    app.dependency_overrides[analysis.require_actor] = lambda: object()
    app.dependency_overrides[analysis.get_analysis_service] = lambda: SimpleNamespace(
        semantics=lambda actor: SimpleNamespace(search=search)
    )
    with TestClient(app) as client:
        endpoint = "/api/v1/analysis/catalog"
        assert client.get(endpoint, params={"keyword": "exact"}).json() == exact
        response = client.get(endpoint, params={"keyword": "approximate"})
        assert response.status_code == 503
        assert response.json()["code"] == "SEMANTIC_CONFIG_MISSING"
        assert "指标语义配置文件不存在" in response.json()["message"]
        assert "private.json" not in response.text


def test_real_bundled_files_parse():
    config = Path(__file__).resolve().parents[1] / "config"
    assert SemanticConfigRepository(config / "semantic-config.json").load().metric_matching
    assert PromptConfigRepository(config / "prompts.json").load().prompts
