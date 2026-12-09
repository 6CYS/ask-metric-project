"""跨环境导入通过管理接口执行；测试仅使用临时文件及测试指标目录。"""
from io import BytesIO

from openpyxl import load_workbook
from test_business_knowledge import URL, actor, environment, metric_catalog  # noqa: F401

from ask_metric.api.dependencies import require_actor

BOOK = URL + "/workbook/"
MIME = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"


def test_download_edit_preview_apply_and_reimport(metric_catalog):  # noqa: F811
    client, path, _ = metric_catalog
    download = client.get(BOOK + "knowledge")
    assert download.status_code == 200
    assert download.headers["content-type"] == MIME
    book = load_workbook(BytesIO(download.content))
    sheet = book["业务知识"]
    columns = {cell.value: cell.column for cell in sheet[1]}
    sheet.cell(2, columns["知识内容"]).value = "更新后的口径"
    sheet.cell(4, columns["标题"]).value = "一条新知识"
    sheet.cell(4, columns["知识内容"]).value = "新增口径"
    sheet.cell(4, columns["关联指标编码"]).value = "ORG_A"
    output = BytesIO()
    book.save(output)
    data = output.getvalue()
    headers = {"Content-Type": MIME}
    before = path.read_bytes()
    preview = client.post(BOOK + "knowledge", content=data, headers=headers)
    assert preview.status_code == 200, preview.text
    proposal = preview.json()
    assert proposal["counts"] == {"create": 1, "update": 1, "unchanged": 1, "error": 0}
    assert path.read_bytes() == before
    result = client.post(BOOK + "knowledge", params={"revision": proposal["revision"]},
                         content=data, headers=headers)
    assert result.status_code == 200, result.text
    saved = client.get(URL).json()
    assert saved["revision"] != proposal["revision"]
    assert next(x for x in saved["items"] if x["id"] == "legacy")["text"] == "更新后的口径"
    created = next(x for x in saved["items"] if x["title"] == "一条新知识")
    assert created["metric_codes"] == ["ORG_A"]
    assert client.post(BOOK + "knowledge", params={"revision": proposal["revision"]},
                       content=data, headers=headers).status_code == 409
    exported = client.get(BOOK + "knowledge").content
    noop = client.post(BOOK + "knowledge", params={"revision": saved["revision"]},
                       content=exported, headers=headers)
    assert noop.status_code == 200 and noop.json()["counts"]["unchanged"] == 3
    assert noop.json()["revision"] == saved["revision"]


def test_export_and_import_require_admin(environment):  # noqa: F811
    client, _, app = environment
    app.dependency_overrides[require_actor] = lambda: actor("ANALYST")
    assert client.get(BOOK + "plan").status_code == 403
    assert client.post(BOOK + "plan", content=b"bad").status_code == 403


def test_cross_environment_plan_checks_codes_and_preserves_original(metric_catalog):  # noqa: F811
    client, path, _ = metric_catalog
    seed = {
        "id": "a-plan-from-another-site", "title": "贷款专题", "text": "分析口径",
        "batch_query_enabled": True, "metric_codes": ["ORG_A"], "enabled": True,
        "query_policy": {"date_policy": "common_core_snapshot", "core_metric_codes": ["ORG_A"]},
        "report_layout": {"title": "贷款", "sections": [
            {"id": "overview", "title": "概览", "metric_codes": ["ORG_A"], "table": True},
        ]},
    }
    from ask_metric.application.knowledge_workbook import encode_workbook

    def post(items, revision=None):
        return client.post(BOOK + "plan", content=encode_workbook("plan", items),
                           params={"revision": revision} if revision else {},
                           headers={"Content-Type": MIME})

    before = path.read_bytes()
    wrong = {**seed, "metric_codes": ["ORG_A", "NO_SUCH_CODE"]}
    error = post([wrong]).json()
    assert error["rows"][0]["action"] == "error"
    assert "NO_SUCH_CODE" in error["rows"][0]["message"]
    assert post([wrong], error["revision"]).status_code == 422
    assert path.read_bytes() == before
    preview = post([seed]).json()
    assert preview["counts"]["create"] == 1
    assert post([seed], preview["revision"]).status_code == 200
    plan_url = "/api/v1/business-knowledge/a-plan-from-another-site/analysis-plan"
    plan = client.get(plan_url).json()["entry"]
    assert plan["query_policy"]["core_metric_codes"] == ["ORG_A"]
    assert "report_layout" not in plan

    revised = {**seed, "text": "先看余额，再说明变动", "role": "经营分析岗"}
    retained = post([revised]).json()
    assert retained["counts"] == {"create": 0, "update": 0, "unchanged": 1, "error": 0}
    message = retained["rows"][0]["message"]
    assert "适用场景与回答说明" in message and "适用角色" in message
    assert "保留目标" in message and "覆盖目标" in message
    assert "关联指标编码" not in message
    assert client.get(plan_url).json()["entry"] == plan


def test_legacy_template_guards_existing_edits(environment):  # noqa: F811
    client, _, _ = environment
    book = load_workbook(BytesIO(client.get(BOOK + "knowledge").content))
    sheet = book.active
    for field in ["冲突处理", "导出内容摘要"]:
        column = next(cell.column for cell in sheet[1] if cell.value == field)
        sheet.delete_cols(column)
    sheet["B4"] = "旧模板新增"
    sheet["C4"] = "新正文"

    def upload(revision=None):
        output = BytesIO()
        book.save(output)
        return client.post(BOOK + "knowledge", params={"revision": revision} if revision else {},
                           content=output.getvalue(), headers={"Content-Type": MIME})

    preview = upload().json()
    assert preview["counts"] == {"create": 1, "update": 0, "unchanged": 2, "error": 0}
    sheet["C2"] = "旧文件可能覆盖的新口径"
    blocked = upload().json()
    assert blocked["rows"][0]["action"] == "error"
    assert upload(blocked["revision"]).status_code == 422
    assert client.get(URL).json()["revision"] == preview["revision"]
    sheet.cell(1, sheet.max_column + 1, "冲突处理")
    sheet.cell(2, sheet.max_column, "覆盖目标")
    assert upload(preview["revision"]).json()["counts"] == {
        "create": 1, "update": 1, "unchanged": 1, "error": 0,
    }
