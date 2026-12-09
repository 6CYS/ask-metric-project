"""旧条目仍能取数；下线的章节不进入新方案、知识召回或管理界面。"""

import json

import pytest
from test_business_knowledge import URL, environment, metric_catalog  # noqa: F401


def legacy_plan():
    return {
        "id": "legacy-plan", "title": "经营对比", "text": "根据本轮经营数据分析。",
        "batch_query_enabled": True, "metric_codes": ["ORG_A"],
        "report_layout": {
            "title": "已归档标题", "sections": [
                {"id": "old", "title": "已归档章节", "metric_codes": ["RETIRED"], "table": True},
            ],
        },
    }


def test_existing_layout_is_private_to_storage_and_does_not_constrain_edits(metric_catalog):  # noqa: F811
    client, path, _ = metric_catalog
    original = legacy_plan()
    path.write_text(json.dumps({"entries": [original]}, ensure_ascii=False), encoding="utf-8")
    before = path.read_bytes()
    snapshot = client.get(URL).json()
    listed = snapshot["items"][0]
    assert "report_layout" not in listed
    fetched = client.get("/api/v1/business-knowledge/legacy-plan/analysis-plan").json()["entry"]
    assert fetched == listed
    result = client.post("/api/v1/business-knowledge/search", json={"query": "经营对比"}).json()
    assert "report_layout" not in result["entries"][0]
    assert [metric["code"] for metric in result["linked_catalog"]["items"]] == ["ORG_A"]
    assert path.read_bytes() == before

    edited = client.put(f"{URL}/legacy-plan", json={
        "title": "经营对比", "text": "按证据回答。", "revision": snapshot["revision"],
        "batch_query_enabled": False, "metric_codes": [],
    })
    assert edited.status_code == 200, edited.text
    assert "report_layout" not in edited.json()["item"]
    assert json.loads(path.read_text())["entries"][0]["report_layout"] == original["report_layout"]
    assert client.get("/api/v1/business-knowledge/legacy-plan/analysis-plan").status_code == 404


@pytest.mark.parametrize("method,suffix", [("post", ""), ("put", "/legacy")])
def test_writes_reject_retired_layout_field(environment, method, suffix):  # noqa: F811
    client, path, _ = environment
    before = path.read_bytes()
    response = getattr(client, method)(URL + suffix, json={
        "title": "经营对比", "text": "经营说明", "report_layout": legacy_plan()["report_layout"],
        "revision": client.get(URL).json()["revision"],
    })
    assert response.status_code == 422
    assert path.read_bytes() == before
