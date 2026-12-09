import json

import pytest
from sqlalchemy import create_engine, func, select

from ask_metric.application.business_knowledge import BusinessKnowledgeStore
from ask_metric.application.database_business_knowledge import (
    DatabaseBusinessKnowledgeStore,
    import_knowledge,
)
from ask_metric.application.knowledge_import import ImportRow
from ask_metric.core.errors import ApplicationError
from ask_metric.infrastructure.configuration_repository import DatabaseConfigRepository
from ask_metric.infrastructure.db.business_knowledge import TABLES as KNOWLEDGE_TABLES
from ask_metric.infrastructure.db.business_knowledge import knowledge_metrics
from ask_metric.infrastructure.db.configuration import TABLES, config_versions


@pytest.fixture(params=["file", "database"])
def store(request, tmp_path):
    content = json.dumps(
        {
            "entries": [
                {"id": "k1", "title": "相同标题", "text": "内容一", "source": "原资料"},
                {"id": "k2", "title": "相同标题", "text": "内容二", "enabled": False},
                {
                    "id": "p1",
                    "title": "旧方案",
                    "text": "方案正文",
                    "batch_query_enabled": True,
                    "metric_codes": ["M1"],
                    "query_policy": {"core_metric_codes": ["M1"]},
                },
            ]
        }
    )
    if request.param == "file":
        path = tmp_path / "knowledge.json"
        path.write_text(content)
        yield BusinessKnowledgeStore(path)
    else:
        engine = create_engine(f"sqlite:///{tmp_path / 'config.db'}")
        for table in (*TABLES, *KNOWLEDGE_TABLES):
            table.create(engine)
        repository = DatabaseConfigRepository(engine)
        import_knowledge(repository, content, actor="seed")
        yield DatabaseBusinessKnowledgeStore(repository, actor="importer")
        engine.dispose()


def test_preview_and_batch_publish_once_then_reimport_unchanged(store):
    rows = [
        ImportRow(2, {"id": "k1", "title": "相同标题", "text": "有更新"}, overwrite_target=True),
        ImportRow(3, {"id": "k2", "title": "相同标题", "text": "内容二"}),
        ImportRow(
            4, {"id": "elsewhere", "title": "外部知识", "text": "内容三", "metric_codes": ["M2"]}
        ),
    ]
    before = store.read()
    preview = store.import_rows("knowledge", rows)
    assert store.read() == before
    assert preview["counts"] == {"create": 1, "update": 1, "unchanged": 1, "error": 0}
    result = store.import_rows("knowledge", rows, preview["revision"])
    saved = store.read()
    assert saved["revision"] == result["revision"] != before["revision"]
    assert saved["items"][0]["source"] == "原资料"
    assert saved["items"][1:3] == before["items"][1:3]
    assert saved["items"][3]["id"] == "elsewhere"
    assert store.import_rows("knowledge", rows, result["revision"])["counts"]["unchanged"] == 3
    assert store.read() == saved
    with pytest.raises(ApplicationError) as exc:
        store.import_rows("knowledge", rows, before["revision"])
    assert exc.value.status_code == 409
    if isinstance(store, DatabaseBusinessKnowledgeStore):
        with store.repository.engine.connect() as conn:
            assert conn.scalar(select(func.count()).select_from(config_versions)) == 2
            assert list(
                conn.scalars(
                    select(knowledge_metrics.c.metric_code).where(
                        knowledge_metrics.c.entry_id == "elsewhere",
                    )
                )
            ) == ["M2"]


def test_invalid_rows_block_entire_batch_including_other_valid_edits(store):
    rows = [
        ImportRow(2, {"id": "k1", "title": "改名有效", "text": "保留原文"}, overwrite_target=True),
        ImportRow(3, {"id": "", "title": "相同标题", "text": "重复"}),
        ImportRow(4, {"id": "elsewhere", "title": "相同标题", "text": "编号不符"}),
        ImportRow(5, {"id": "p1", "title": "旧方案", "text": "类型错误"}),
        ImportRow(6, {"id": "dupe", "title": "A", "text": "重复编号"}),
        ImportRow(7, {"id": "dupe", "title": "B", "text": "重复编号"}),
        ImportRow(8, {"title": "错误指标", "text": "X", "metric_codes": ["UNKNOWN"]}),
        ImportRow(9, {"title": "", "text": "无标题"}),
        ImportRow(10, {"title": "额外字段", "text": "X", "unknown": True}),
    ]
    before = store.read()
    preview = store.import_rows("knowledge", rows, missing_codes={"UNKNOWN"})
    assert preview["counts"]["error"] == 8
    assert preview["rows"][0]["action"] == "update"
    with pytest.raises(ApplicationError) as exc:
        store.import_rows("knowledge", rows, before["revision"], missing_codes={"UNKNOWN"})
    assert exc.value.status_code == 422
    assert exc.value.details["counts"] == preview["counts"]
    assert store.read() == before


def test_new_rows_get_ids_and_plan_validation_checks_merged_fields(store):
    initial = store.read()
    plan = [ImportRow(2, {"id": "p1", "metric_codes": ["M2"]})]
    assert store.import_rows("plan", plan)["counts"]["error"] == 1
    rows = [ImportRow(2, {"title": "新方案", "text": "按最新数查询", "metric_codes": ["M2"]})]
    result = store.import_rows("plan", rows, initial["revision"])
    assert result["rows"][0]["id"]
    item = store.read()["items"][-1]
    assert item["batch_query_enabled"] and item["id"] == result["rows"][0]["id"]
    assert store.import_rows("plan", rows)["counts"]["error"] == 1
    rename = [ImportRow(2, {"id": item["id"], "title": "旧方案"})]
    assert store.import_rows("plan", rename)["counts"]["error"] == 1


def test_offline_workbook_preserves_other_edits_and_requires_explicit_overwrite(store):
    from io import BytesIO

    from openpyxl import load_workbook

    from ask_metric.application.business_knowledge import KnowledgeFields
    from ask_metric.application.knowledge_workbook import decode_workbook, encode_workbook

    def content(book):
        out = BytesIO()
        book.save(out)
        return decode_workbook("knowledge", out.getvalue())

    original = store.read()
    book = load_workbook(BytesIO(encode_workbook("knowledge", original["items"])))
    sheet = book.active
    fields = KnowledgeFields(title="相同标题", text="线上新口径")
    store.update("k2", fields, original["revision"])
    sheet["C2"] = "表内新口径"
    rows = content(book)
    preview = store.import_rows("knowledge", rows)
    assert preview["counts"] == {"create": 0, "update": 1, "unchanged": 1, "error": 0}
    store.import_rows("knowledge", rows, preview["revision"])
    assert [item["text"] for item in store.read()["items"][:2]] == ["表内新口径", "线上新口径"]
    sheet["C3"] = "第二次离线更改"
    rows = content(book)
    proposal = store.import_rows("knowledge", rows)
    assert proposal["rows"][1]["action"] == "error"
    assert "覆盖目标" in proposal["rows"][1]["message"]
    with pytest.raises(ApplicationError):
        store.import_rows("knowledge", rows, proposal["revision"])
    policy = next(cell.column for cell in sheet[1] if cell.value == "冲突处理")
    sheet.cell(3, policy, "覆盖目标")
    # 跨环境主动同步未编辑的源行时，也可逐行选择覆盖。
    sheet["C3"] = "内容二"
    result = store.import_rows("knowledge", content(book), proposal["revision"])
    assert result["counts"]["update"] == 1
    assert store.read()["items"][1]["text"] == "内容二"


def test_import_distinct_official_ids_with_same_title_and_reject_unroutable_ids(store):
    from ask_metric.application.knowledge_workbook import decode_workbook, encode_workbook

    external = [
        {"id": entry_id, "title": "外部同名", "text": entry_id, "enabled": True, "metric_codes": []}
        for entry_id in ["site-1", "site-2"]
    ]
    rows = decode_workbook("knowledge", encode_workbook("knowledge", external))
    result = store.import_rows("knowledge", rows, store.read()["revision"])
    assert result["counts"]["create"] == 2
    assert store.import_rows("knowledge", rows)["counts"]["unchanged"] == 2
    blocked = [dict(external[0], id="slash/id", title="其他条目")]
    assert (
        store.import_rows(
            "knowledge",
            decode_workbook(
                "knowledge",
                encode_workbook("knowledge", blocked),
            ),
        )["counts"]["error"]
        == 1
    )


def test_unchanged_plan_with_retired_catalog_link_does_not_block_other_imports(store):
    from ask_metric.application.knowledge_workbook import decode_workbook, encode_workbook

    initial = store.read()
    data = encode_workbook("plan", initial["items"])
    rows = decode_workbook("plan", data)
    rows.append(ImportRow(3, {"title": "新方案", "text": "正文", "metric_codes": ["M2"]}))
    result = store.import_rows("plan", rows, initial["revision"], missing_codes={"M1"})
    assert result["counts"] == {"create": 1, "update": 0, "unchanged": 1, "error": 0}
    assert store.read()["items"][2] == initial["items"][2]


def test_parallel_confirmations_publish_one_complete_batch(store):
    from concurrent.futures import ThreadPoolExecutor
    from threading import Barrier

    revision = store.read()["revision"]
    barrier = Barrier(2)

    def confirm(label):
        rows = [
            ImportRow(2, {"id": label, "title": label, "text": "并发新增"}),
            ImportRow(3, {"id": "k1", "title": "相同标题", "text": label}, overwrite_target=True),
        ]
        barrier.wait(timeout=5)
        try:
            result = store.import_rows("knowledge", rows, revision)
        except ApplicationError as error:
            return error.status_code
        assert result["counts"] == {"create": 1, "update": 1, "unchanged": 0, "error": 0}
        return label

    with ThreadPoolExecutor(max_workers=2) as executor:
        results = list(executor.map(confirm, ["并发甲", "并发乙"]))
    assert results.count(409) == 1
    winner = next(label for label in results if isinstance(label, str))
    items = store.read()["items"]
    assert len(items) == 4 and items[0]["text"] == items[-1]["id"] == winner
