from datetime import date
from io import BytesIO
from zipfile import ZIP_DEFLATED, ZipFile

import pytest
from openpyxl import load_workbook

from ask_metric.application.business_knowledge import KnowledgeEntry
from ask_metric.application.knowledge_workbook import decode_workbook, encode_workbook
from ask_metric.core.errors import ApplicationError


def entry(kind, **fields):
    return KnowledgeEntry.model_validate(
        {
            "id": "000012",
            "title": "测试条目",
            "text": "=测试正文\n续行",
            "enabled": False,
            "metric_codes": ["0006", "X"],
            "batch_query_enabled": kind == "plan",
            "url": "https://example.org/info",
            "date": "2026-12-09",
            "topic": "loan",
            "source": "出处",
            "role": "适用范围",
            **fields,
        }
    ).model_dump(mode="json", exclude={"updated_at"})


def edit(payload, action):
    book = load_workbook(BytesIO(payload))
    action(book)
    out = BytesIO()
    book.save(out)
    return out.getvalue()


def column(sheet, title):
    return next(cell.column for cell in sheet[1] if cell.value == title)


@pytest.mark.parametrize("kind", ["knowledge", "plan"])
def test_round_trip_preserves_literal_text_identity_and_metadata(kind):
    row = entry(kind)
    payload = encode_workbook(kind, [row, entry("plan" if kind == "knowledge" else "knowledge")])
    result = decode_workbook(kind, payload)
    assert result[0].number == 2 and len(result) == 1
    assert (
        KnowledgeEntry.model_validate(result[0].fields).model_dump(
            mode="json", exclude={"updated_at"}
        )
        == row
    )


def test_new_plan_workbook_exports_only_query_fields_and_preserves_policy_and_codes():
    row = entry(
        "plan",
        query_policy={
            "date_policy": "common_core_snapshot",
            "single_org_date_policy": "per_metric_latest",
            "core_metric_codes": ["0006"],
            "rank_metric_codes": ["X"],
            "compare_pairs": [["X", "0006"]],
        },
        report_layout={
            "title": "测试报告",
            "sections": [
                {"id": "002", "title": "经营", "metric_codes": ["X", "0006"], "table": True},
                {"id": "001", "title": "结论", "metric_codes": [], "table": False},
            ],
        },
    )
    payload = encode_workbook("plan", [row])
    parsed = decode_workbook("plan", payload)
    assert [(item.number, item.fields) for item in parsed] == [
        (2, {k: v for k, v in row.items() if k != "report_layout"})
    ]

    # 同一个单页模板可用于新增方案。
    def clear_ids(wb):
        sheet = wb["查询方案"]
        sheet.cell(2, column(sheet, "条目编号")).value = None
        visible = [c.value for c in sheet[1] if not sheet.column_dimensions[c.column_letter].hidden]
        assert visible == [
            "方案名称", "适用场景与回答说明", "关联指标编码",
            "启用状态", "取数与比较规则", "条目编号",
        ]
        assert sheet.cell(2, column(sheet, "取数与比较规则")).value == "已配置"
        assert sheet.column_dimensions["E"].collapsed
        assert sheet.column_dimensions["F"].outlineLevel == 1
        assert sheet.column_dimensions["F"].hidden
        assert sheet.sheet_format.outlineLevelCol == 1
        assert not sheet.sheet_properties.outlinePr.summaryRight
        assert wb.sheetnames == ["查询方案"]
        assert "报告标题" not in [cell.value for cell in wb.active[1]]

    cleared = decode_workbook("plan", edit(payload, clear_ids))
    assert "id" not in cleared[0].fields
    assert "report_layout" not in cleared[0].fields


def test_excel_date_and_reordered_fields_are_accepted():
    payload = encode_workbook("knowledge", [entry("knowledge")])

    def reorder(wb):
        sheet = wb.active
        sheet.cell(2, column(sheet, "资料日期"), date(2026, 12, 9)).number_format = "yyyy-mm-dd"
        for idx in (1, 2):
            a, b = sheet.cell(idx, 2), sheet.cell(idx, 4)
            a.value, b.value = b.value, a.value

    assert decode_workbook("knowledge", edit(payload, reorder))[0].fields["date"] == "2026-12-09"


@pytest.mark.parametrize(
    ("mutate", "hint"),
    [
        (lambda b: b.active.delete_cols(3), "列"),
        (lambda b: setattr(b.active["B2"], "value", "=1+1"), "第 2 行"),
        (lambda b: setattr(b.active["A2"], "value", 123456), "编号"),
        (lambda b: setattr(b.active["A1"], "value", "错误列"), "列"),
    ],
)
def test_invalid_rows_give_actionable_errors(mutate, hint):
    payload = edit(encode_workbook("knowledge", [entry("knowledge")]), mutate)
    with pytest.raises(ApplicationError, match=hint) as error:
        decode_workbook("knowledge", payload)
    assert error.value.status_code == 422


def test_rejects_wrong_kind_and_corrupt_files():
    with pytest.raises(ApplicationError, match="业务知识"):
        decode_workbook("knowledge", encode_workbook("plan", []))
    for data in [b"invalid", bytes(4 * 1024 * 1024 + 1)]:
        with pytest.raises(ApplicationError) as error:
            decode_workbook("plan", data)
        assert error.value.code == "KNOWLEDGE_WORKBOOK_INVALID"
    data = BytesIO(encode_workbook("plan", []))
    with ZipFile(data, "a", ZIP_DEFLATED) as archive:
        archive.writestr("xl/externalLinks/externalLink1.xml", "<externalLink/>")
    with pytest.raises(ApplicationError, match="外部"):
        decode_workbook("plan", data.getvalue())


def test_empty_export_works_as_new_item_template():
    wb = encode_workbook("knowledge", [])

    def add(book):
        sheet = book.active
        sheet.cell(2, column(sheet, "标题"), "新增")
        sheet.cell(2, column(sheet, "知识内容"), "业务说明")

    result = decode_workbook("knowledge", edit(wb, add))
    assert (
        result[0].number == 2
        and result[0].fields["enabled"] is True
        and "id" not in result[0].fields
    )


def test_export_full_category_above_import_batch_limit_and_read_one_batch():
    rows = [entry("knowledge", id=f"k{i}", title=f"条目{i}") for i in range(2001)]
    data = encode_workbook("knowledge", rows)
    book = load_workbook(BytesIO(data), read_only=True)
    assert book.active.max_row == 2002
    assert list(book.active.values)[-1][0] == "k2000"
    book.close()
    with pytest.raises(ApplicationError, match="分批导入"):
        decode_workbook("knowledge", data)
    batch = edit(data, lambda wb: wb.active.delete_rows(3, 2000))
    assert len(decode_workbook("knowledge", batch)) == 1


def test_export_locates_unsupported_xml_text_without_leaking_body():
    row = entry("knowledge", text="口径\f跨页正文")
    with pytest.raises(ApplicationError) as failure:
        encode_workbook("knowledge", [row])
    assert failure.value.status_code == 422
    assert "知识内容" in str(failure.value) and "000012" in str(failure.value)
    assert "跨页正文" not in str(failure.value)


def test_new_plan_with_only_three_columns_uses_default_policy_and_enablement():
    def fill(wb):
        sheet = wb["查询方案"]
        sheet.delete_cols(4, sheet.max_column - 3)
        sheet.append(["利润分析", "查询机构的盈利情况", "0006"])

    row = decode_workbook("plan", edit(encode_workbook("plan", []), fill))[0]
    plan = KnowledgeEntry.model_validate({**row.fields, "id": "new"})
    assert plan.metric_codes == ["0006"] and plan.enabled and plan.query_policy is None


def test_plan_status_counts_only_custom_rules():
    default = entry("plan", query_policy={"date_policy": "per_metric_latest"})
    wb = load_workbook(BytesIO(encode_workbook("plan", [entry("plan"), default])))
    sheet = wb.active
    status = column(sheet, "取数与比较规则")
    assert [sheet.cell(i, status).value for i in (2, 3)] == [None, None]


def test_new_and_old_names_for_the_same_plan_column_are_rejected():
    def duplicate(wb):
        sheet = wb.active
        sheet.cell(1, sheet.max_column + 1, "适用场景与查询说明")

    with pytest.raises(ApplicationError, match="列名"):
        decode_workbook("plan", edit(encode_workbook("plan", []), duplicate))


def test_old_date_policy_value_and_headers_import():
    def legacy(wb):
        sheet = wb.active
        sheet.cell(1, column(sheet, "适用场景与回答说明")).value = "适用场景与查询说明"
        sheet.cell(1, column(sheet, "用于确定共同统计日的指标编码")).value = "核心指标编码"
        sheet.cell(1, column(sheet, "多机构比较时优先展示最低值的指标编码")).value = "重点指标编码"
        sheet.cell(2, column(sheet, "核心指标编码")).value = "0006"
        sheet.cell(2, column(sheet, "重点指标编码")).value = "X"
        sheet.cell(2, column(sheet, "默认取数日期")).value = "核心指标共同日"
        sheet.cell(2, column(sheet, "单机构取数日期")).value = "各指标最新日"

    old = edit(encode_workbook("plan", [entry("plan")]), legacy)
    assert decode_workbook("plan", old)[0].fields["query_policy"] == {
        "date_policy": "common_core_snapshot", "single_org_date_policy": "per_metric_latest",
        "core_metric_codes": ["0006"], "rank_metric_codes": ["X"], "compare_pairs": [],
    }
