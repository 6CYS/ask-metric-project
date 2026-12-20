"""目录精确绑定接口只签发当前用户可见的唯一正式指标。"""

from contextlib import nullcontext
from types import SimpleNamespace

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from ask_metric.api.dependencies import require_actor
from ask_metric.api.routes.analysis import get_analysis_service, router
from ask_metric.application.analysis_execution import GeneralAnalysisService
from ask_metric.core.errors import ApplicationError
from ask_metric.domain.semantics import MetricCatalogItem

URL = "/api/v1/analysis/catalog/bind"


def bind(items, terms, **options):
    catalog = SimpleNamespace(list_enabled=lambda *, refresh: items)
    tasks = SimpleNamespace(
        uow_factory=lambda: nullcontext(SimpleNamespace(metric_catalog=catalog))
    )
    service = GeneralAnalysisService(
        tasks, None, None, secret="test-secret", extensions_document={}, topics_document={}
    )
    actor = SimpleNamespace(user_id="user")
    app = FastAPI()
    app.include_router(router)
    app.dependency_overrides[get_analysis_service] = lambda: service
    app.dependency_overrides[require_actor] = lambda: actor
    with TestClient(app) as client:
        response = client.post(URL, json={"metric_codes": terms, **options})
    assert response.status_code == 200, response.text
    return service, response.json()


def test_term_binding_requires_opt_in_and_prefers_an_exact_code_over_an_alias():
    items = [
        MetricCatalogItem(code="E01", name="营业支出金额当日数", aliases=["营业支出额"]),
        MetricCatalogItem(code="E02", name="其他支出金额当日数", aliases=["E01"]),
    ]
    terms = ["营业支出金额当日数", "营业支出额", "营业支出额"]
    _, default = bind(items, ["E01", *terms])
    assert set(default) == {"items", "missing_codes"}
    assert default["missing_codes"] == ["营业支出金额当日数", "营业支出额"]

    _, by_code = bind(items, ["E01"], resolve_terms=True)
    assert by_code["term_matches"] == [{"term": "E01", "code": "E01"}]
    service, result = bind(items, terms, resolve_terms=True)
    assert result["term_matches"] == [
        {"term": "营业支出金额当日数", "code": "E01"},
        {"term": "营业支出额", "code": "E01"},
    ]
    assert result["missing_codes"] == []
    assert result["items"] == by_code["items"] == default["items"]
    (item,) = result["items"]
    owner = service.semantics(SimpleNamespace(user_id="user"))
    assert owner.resolve(item["binding_ref"])["code"] == "E01"
    with pytest.raises(ApplicationError) as error:
        service.semantics(SimpleNamespace(user_id="other")).resolve(item["binding_ref"])
    assert error.value.code == "ANALYSIS_BINDING_INVALID"


def test_shared_names_and_aliases_return_bounded_candidates_without_bindings():
    items = [
        MetricCatalogItem(
            code=code, name="支出当日数", aliases=["当日支出"], unit="元", value_basis="当日数"
        )
        for code in "FEDCBA"
    ]
    _, result = bind(items, ["支出当日数", "当日支出"], resolve_terms=True)
    assert result["items"] == []
    candidates = [
        {"code": code, "name": "支出当日数", "unit": "元", "value_basis": "当日数"}
        for code in "ABCDE"
    ]
    assert result["term_matches"] == [
        {"term": "支出当日数", "total": 6, "candidates": candidates},
        {"term": "当日支出", "total": 6, "candidates": candidates},
    ]


def test_term_binding_does_not_guess_a_basis_or_correct_names_and_codes():
    metric = MetricCatalogItem(
        code="E01",
        name="营业支出金额当日数",
        source_metric_code="expense",
        base_name="营业支出金额",
        value_basis="当日数",
    )
    terms = ["营业支出金额", "营业支出金娥当日数", "E02"]
    _, result = bind([metric], terms, resolve_terms=True)
    assert result["items"] == []
    assert result["term_matches"] == [
        {"term": term, "total": 0, "candidates": []} for term in terms
    ]
