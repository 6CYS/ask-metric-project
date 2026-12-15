"""用通用分组复核下钻回答的期间、证据与结论，不依赖特定业务口径。"""

import pytest
from test_analysis_report_claims import observation
from test_inquiry_report_claims import nested_attribution, period_diagnosis

from ask_metric.application.analysis_report import AnalysisReportRequest, compose_analysis_report


def paragraph_with_refs(report, marker):
    """按实际段落绑定核对表格、模型解读和建议，不假设后端还会补写固定导语。"""
    paragraphs = report["summary"].split("\n\n")
    (number, text), = [(i, p) for i, p in enumerate(paragraphs, 1) if marker in p]
    entry, = [item for item in report["body_evidence"] if item["paragraph"] == number]
    return text, set(entry["evidence_refs"])


def receipt_with_preview(service, request):
    receipt = compose_analysis_report(service, object(), request)
    result = receipt["report"]
    preview = request.model_copy(update={"preview": True, "lineage_ref": None})
    proof = compose_analysis_report(service, object(), preview)["preview_text"]
    assert (
        proof in result["summary"]
        if request.interpretations
        else result["summary"].startswith(proof)
    )
    assert "直接导致" not in result["summary"]
    return receipt


def deliver(service, request, *insights):
    if insights:
        request = type(request).model_validate(
            {**request.model_dump(), "interpretations": list(insights)}
        )
    return receipt_with_preview(service, request)["report"]


def monthly_note():
    return observation("甲项环比回升，乙项环比增加得更多。", "left-mom", "right-mom",
                       relation="lt", measure="change")


@pytest.mark.parametrize(
    "mom,relation", [("-30000", "小于"), ("-60000", "大于"), ("-50000", "等于")]
)
def test_period_order_does_not_infer_monthly_performance(mom, relation):
    from test_inquiry_report_claims import checked_summary, period_source

    source, _ = period_source({"较同期": {"total": "-50000"}, "较上月": {"total": mom}})
    draft = "同比{{total较同期|change}}。\n\n环比{{total较上月|change}}。"
    refs = ["total较上月", "total较同期"]
    claim = "环比减少额" + relation + "同比减少额。"
    op = {"大于": "gt", "小于": "lt", "等于": "eq"}[relation]
    question = "需要分开核查这两个基期吗？"
    text, result = checked_summary(draft, source, insights=[
        observation(claim, *refs, relation=op, measure="magnitude"),
        observation("当月发生反转。", *refs, relation="opposite", measure="change"),
        observation(question, *refs),
    ])
    assert claim in text and question in text
    assert "反转" not in text and result["invalid_interpretations"] == [2]
    assert set(result["report"]["body_evidence"][0]["evidence_refs"]) == set(refs)


def test_unconfirmed_cumulative_caption_keeps_the_reported_balance():
    from test_inquiry_report_claims import checked_summary, paired

    source = paired()
    source["metric_descriptors"][0].update(semantic_status="catalog_only", aliases=["存款当日值"])
    draft = (
        "各项存款余额（统计日2026年8月27日，本年累计）为{{total}}。\n\n"
        "该指标为统计表本年累计口径。存款指标为统计表本年累计金额。建议核查。"
    )
    text, result = checked_summary(draft, source)
    assert "100万元" in text and "建议核查" in text
    assert result["comparison_path"][0]["date_role"] == "observation_only"
    assert result["interpretation_verification"] == "pending"
    other, _ = checked_summary("当日{{total}}。另一项指标为季报表本年累计口径。", source)
    assert "另一项指标为季报表本年累计口径" in other
    warning = "该指标为报表日取值（统计表本年累计口径），无法确认。"
    text, _ = checked_summary("当日{{total}}。\n\n" + warning + "还需补齐缺失月份。", source)
    assert warning in text and "还需补齐缺失月份" in text


def test_accumulation_label_before_metric_uses_catalog_identity_even_after_comparisons():
    from test_inquiry_report_claims import checked_summary, paired

    source = paired()
    source["metric_descriptors"][0].update(semantic_status="catalog_only", aliases=["存款当日值"])
    draft = "余额{{total}}。较上月{{total_mom|change}}。"
    for claim in ("报表日取值，反映本年累计存款。", "该指标为季度累计各项存款余额。"):
        text, result = checked_summary(draft + claim + "建议核查明细。", source)
        assert "建议核查明细" in text
        assert result["interpretation_verification"] == "pending"
        assert result["result_completeness"] != "complete"
        assert any(p.get("date_role") == "observation_only" for p in result["comparison_path"])
        assert "100万元" in text and "3万元" in text
    for note in (
        "需核实是否反映本年累计存款。", "该值并非季度累计存款。", "反映本年累计其他项目。",
    ):
        assert note in checked_summary(draft + note, source)[0]


def test_repeated_citation_does_not_make_an_unrequested_detail_a_finding():
    _, service, request = nested_attribution()
    ref = next(r for r in request.value_refs if r.startswith("company-mom"))
    request.summary += "。{{" + ref + "|change}}"
    result = deliver(service, request)
    assert "对公存款余额" not in result["summary"]
    assert any(ref in part["evidence_refs"] for part in result["body_evidence"])


def test_drill_keeps_selected_balances_in_the_table_and_comparison_only_in_its_period():
    _, service, request = nested_attribution()
    original = service.authorized_evidence

    def load(actor, ref):
        source = original(actor, ref)
        for item in list(source["evidence_items"]):
            if item["metric_code"] not in ("company-mom", "retail-mom"):
                continue
            code = item["metric_code"].removesuffix("-mom")
            metric = next(m for m in source["metric_descriptors"] if m["code"] == code)
            value = "80000" if code == "company" else "90000"
            source["evidence_items"].append(dict(
                item, metric_code=code, metric_name=metric["name"],
                ref=code, value=value, display=value + "元",
            ))
        return source

    service.authorized_evidence = load
    request.value_refs.extend(["company", "retail"])
    request.summary += (
        "。{{company|signed}}。{{retail|signed}}。"
        "甲项环比增加{{left-mom|change}}，但乙项环比增加{{right-mom|change}}更多。"
    )
    result = deliver(service, request, monthly_note())
    text = result["summary"]
    table, table_refs = paragraph_with_refs(result, "| 指标 |")
    assert "| 指标 | 当期值 | 同比变动 | 环比变动 |" in table
    assert "| 对公存款余额 | 8万元 |" in table and "| 个人存款余额 | 9万元 |" in table
    assert text.count("8万元") == text.count("9万元") == 1
    assert {"company", "retail", "left-yoy", "right-yoy", "left-mom", "right-mom"} <= table_refs
    assert text.count("乙项环比增加得更多") == 1
    mom, mom_refs = paragraph_with_refs(result, "乙项环比增加得更多")
    assert mom_refs == {"left-mom", "right-mom"}
    assert "个人存款余额增加0.01万元" not in mom
    assert mom == monthly_note()["text"]


@pytest.mark.parametrize("action", [
    "可先核查两项的客户结构，再对照到期分布。",
    "先比对到期分布，然后核对客户结构。",
    "请对照客户结构和到期分布，再查看乙项的历期明细。",
    "请复核原始报表。再查看同期明细。",
    "核实统计口径，检查原始记录。",
])
def test_diagnostic_preserves_independent_next_steps_after_a_verified_comparison(action):
    _, service, request = nested_attribution()
    request.summary += (
        "。甲项环比增加{{left-mom|change}}，但乙项环比增加{{right-mom|change}}更多。"
        "甲项是唯一原因。"
    )
    result = deliver(service, request, monthly_note(), observation(action, "left-mom", "right-mom"))
    text = result["summary"]
    assert text.count(action) == 1
    assert "乙项环比增加得更多" in text and "唯一原因" not in text
    steps = next(i for i, s in enumerate(text.split("\n\n"), 1) if action in s)
    note = next(entry for entry in result["body_evidence"] if entry["paragraph"] == steps)
    assert {"left-mom", "right-mom"} == set(note["evidence_refs"])
    assert note.get("chart_refs") == []


@pytest.mark.parametrize("unsupported", [
    "建议核查乙项减少8万元的明细。",
    "可先核查客户结构，证明了人为干预。",
    "建议核查甲项增幅最高。",
    "已核实乙项导致总项减少。",
    "可先核查成本暴增导致的客户结构。",
    "核实甲项归因已成立，再核查原始记录。",
    "建议先核查统计口径，再核对本月多出的三百万元明细。",
])
def test_diagnostic_review_actions_cannot_publish_new_facts(unsupported):
    _, service, request = nested_attribution()
    request.summary += "。" + unsupported
    result = deliver(service, request, observation("对照业务明细。", "left-mom"))
    text = result["summary"]
    assert "对照业务明细。" in text
    assert unsupported not in text and "人为干预" not in text
    table, refs = paragraph_with_refs(result, "| 指标 |")
    assert "| 甲项 | 减少6万元 | 增加1万元 |" in table
    assert "| 乙项 | 减少2万元 | 增加4万元 |" in table
    assert {"left-yoy", "right-yoy", "left-mom", "right-mom"} <= refs
    assert "乙项的增加额大于甲项的增加额" not in text


def test_explicit_followup_citations_take_precedence_over_adjacent_references():
    _, service, request = nested_attribution()
    request.summary += (
        "。甲项环比增加{{left-mom|change}}，但乙项环比增加{{right-mom|change}}更多。"
        "请核对甲项的合同明细{{left-yoy|cite}}。"
    )
    result = deliver(
        service, request, monthly_note(), observation("请核对甲项的合同明细。", "left-yoy")
    )
    text = result["summary"]
    assert "请核对甲项的合同明细。" in text
    index = next(i for i, s in enumerate(text.split("\n\n"), 1) if "合同明细" in s)
    note = next(item for item in result["body_evidence"] if item["paragraph"] == index)
    assert note["evidence_refs"] == ["left-yoy"] and note["chart_refs"] == []


def test_aligned_changes_show_reversals_without_inventing_a_model_interpretation():
    _, service, request = nested_attribution()
    original = service.authorized_evidence

    def load(actor, ref):
        source = original(actor, ref)
        amounts = {"total-yoy": "-38000", "retail-yoy": "-40000",
                   "total-mom": "-35000", "retail-mom": "-30000"}
        for item in source["evidence_items"]:
            if item["metric_code"] in amounts:
                item["value"] = amounts[item["metric_code"]]
        return source

    service.authorized_evidence = load
    result = deliver(service, request)
    table, refs = paragraph_with_refs(result, "| 指标 |")
    assert "| 指标 | 同比变动 | 环比变动 |" in table
    assert "| 各项存款余额 | 减少3.8万元 | 减少3.5万元 |" in table
    assert "| 个人存款余额 | 减少4万元 | 减少3万元 |" in table
    assert "| 甲项 | 减少6万元 | 增加1万元 |" in table
    assert "| 乙项 | 减少2万元 | 增加4万元 |" in table
    assert refs == {
        "left-mom", "right-mom", "left-yoy", "right-yoy",
        "total-mom:2026-08-31", "total-yoy:2026-08-31",
        "retail-mom:2026-08-31", "retail-yoy:2026-08-31",
    }
    remainder = result["summary"].replace(table, "")
    assert "甲项" not in remainder and "乙项" not in remainder
    assert "相比之下" not in remainder and "相符" not in remainder and "得更多" not in remainder


@pytest.mark.parametrize("timeout", [False, True])
def test_model_interruption_retains_verified_drill_without_claiming_completion(timeout):
    related, service, request = nested_attribution()
    original = service.authorized_evidence

    def load(actor, ref):
        source = original(actor, ref)
        source["evidence_items"].append({
            "type": "observation", "ref": "observation-" + ref,
            "input_refs": [source["evidence_items"][0]["ref"]],
        })
        return dict(source, execution_turn_id="current")

    service.authorized_evidence = load
    partial = AnalysisReportRequest(
        run_refs=request.run_refs, summary="", sections=[], fallback=True,
        concise_incomplete=True, fallback_summary=timeout,
        attribution_refs=request.attribution_refs,
    )
    result = compose_analysis_report(service, object(), partial)
    report = result["report"]
    assert result["partial_analysis"] and "未完成" in report["summary"]
    assert ("超时" in report["summary"]) == timeout
    table, refs = paragraph_with_refs(report, "| 指标 |")
    assert "| 指标 | 同比变动 | 环比变动 |" in table
    assert "| 甲项 | 减少6万元 | 增加1万元 |" in table
    assert "| 乙项 | 减少2万元 | 增加4万元 |" in table
    assert {"left-mom", "left-yoy", "right-mom", "right-yoy"} <= refs
    remainder = report["summary"].replace(table, "").strip()
    assert "未完成" in remainder and "甲项" not in remainder and "乙项" not in remainder
    assert "\n\n" not in remainder and "导致" not in remainder
    for change in ({"attribution_refs": []}, {"attribution_refs": ["unknown"]},
                   {"context_run_refs": [related["run_ref"]]}):
        result = compose_analysis_report(service, object(), partial.model_copy(update=change))
        assert result["partial_analysis"] and "| 指标 |" not in result["report"]["summary"]
    service.authorized_evidence = lambda actor, ref: dict(
        original(actor, ref), execution_turn_id=ref
    )
    result = compose_analysis_report(service, object(), partial)
    assert result["partial_analysis"] and "| 指标 |" not in result["report"]["summary"]


def test_one_period_drill_shows_only_issued_period_and_no_unverified_interpretation():
    _, service, request = nested_attribution()
    request.attribution_refs = request.attribution_refs[:1]
    request.value_refs = [ref for ref in request.value_refs if "mom" in ref]
    request.summary = "直接导致。" + "".join("{{" + ref + "|change}}" for ref in request.value_refs)
    result = deliver(service, request)
    text = result["summary"]
    assert "同比" not in text and "较同期" not in text
    table, refs = paragraph_with_refs(result, "| 指标 |")
    assert "| 指标 | 环比变动 |" in table
    assert "| 甲项 | 增加1万元 |" in table and "| 乙项 | 增加4万元 |" in table
    assert refs == {"left-mom", "right-mom", "retail-mom:2026-08-31", "total-mom:2026-08-31"}
    assert "乙项的增加额大于甲项的增加额" not in text
    assert result["lineage"]["parent"]["metric_code"] == "total"


def test_incomplete_period_marks_its_own_gap_and_preserves_the_complete_one():
    related, service, request = nested_attribution()
    related["evidence_items"].pop()
    result = deliver(service, request)
    text = result["summary"]
    table, refs = paragraph_with_refs(result, "| 指标 |")
    assert "| 指标 | 同比变动 | 环比变动 |" in table
    assert "| 甲项 | 减少6万元 | 增加1万元 |" in table
    assert "| 乙项 | — | 增加4万元 |" in table
    assert {"left-yoy", "left-mom", "right-mom"} <= refs
    gap, gap_refs = paragraph_with_refs(result, "缺少")
    assert "乙项" in gap and "同口径" in gap and "同比" in gap and "环比" not in gap
    assert gap_refs == {"total-yoy:2026-08-31"}
    assert "甲项的减少额大于乙项" not in text and "乙项的增加额大于甲项" not in text
    assert all("right-yoy" not in p["evidence_refs"] for p in result["body_evidence"])


def test_direct_investigation_without_a_selected_parent_aligns_only_the_cited_values():
    _, service, request = nested_attribution()
    request.attribution_refs = []
    request.lineage_ref = None
    result = deliver(service, request)
    text = result["summary"]
    assert text.count("| 指标 |") == 1 and text.count("测试机构") <= 1
    assert "| 乙项 | — | 增加4万元 |" in text
    assert set(request.value_refs) == {
        ref for part in result["body_evidence"] for ref in part["evidence_refs"]
    }


def test_separate_execution_cannot_supply_a_missing_basis():
    related, service, request = nested_attribution()
    related["execution_turn_id"] = "other-turn"
    result = compose_analysis_report(service, object(), request)["report"]
    assert "甲项的减少额大于乙项" not in result["summary"]
    assert all("right-yoy" not in part["evidence_refs"] for part in result["body_evidence"])


def test_one_period_retains_a_checked_comparison_and_drops_only_unsupported_causality():
    body = period_diagnosis(
        {"较上月": {"total": "20000", "甲项": "10000", "乙项": "60000"}},
        comparison=(
            "甲项环比回升{{甲项较上月|change}}，但乙项环比增加{{乙项较上月|change}}更多，"
            "证明是人为干预。"
        ),
        insights=[observation("甲项环比回升，乙项回升金额更大。", "甲项较上月", "乙项较上月",
                              measure="change", relation="lt")],
    )
    assert "甲项环比回升，乙项回升金额更大。" in body
    assert "人为干预" not in body and "同比" not in body
    assert body.count("1万元") == body.count("6万元") == 1


def test_each_period_uses_its_own_verified_draft_instead_of_only_the_first_one():
    values = {
        "较同期": {"total": "-50000", "甲项": "-90000", "乙项": "-40000"},
        "较上月": {"total": "-30000", "甲项": "30000", "乙项": "60000"},
    }
    comparison = (
        "甲项同比减少{{甲项较同期|change}}，乙项同比减少{{乙项较同期|change}}更少。"
        "甲项环比增加{{甲项较上月|change}}，但乙项环比增加{{乙项较上月|change}}更多，证明了人为干预。"
    )
    monthly = observation(
        "乙项环比增加得更多。", "乙项较上月", "甲项较上月", measure="change", relation="gt"
    )
    yearly = observation(
        "乙项同比减少得更少。", "乙项较同期", "甲项较同期", measure="magnitude", relation="lt"
    )
    text = period_diagnosis(values, comparison=comparison, insights=[yearly, monthly])
    assert "乙项同比减少得更少" in text and "乙项环比增加得更多" in text
    assert "人为干预" not in text
    wrong = observation(
        "乙项同比减少得更多。", "乙项较同期", "甲项较同期", measure="magnitude", relation="gt"
    )
    changed = period_diagnosis(
        values, comparison=comparison.replace("更少", "更多"), insights=[wrong, monthly]
    )
    assert "乙项同比减少得更多" not in changed and "乙项环比增加得更多" in changed


@pytest.mark.parametrize("offset", ["0", "0.0000001", "0.01"])
def test_rounded_table_does_not_certify_or_erase_subcent_differences(offset):
    from decimal import Decimal

    _, service, request = nested_attribution()
    read = service.authorized_evidence

    def load(actor, ref):
        source = read(actor, ref)
        for item in source["evidence_items"]:
            if item["metric_code"] == "retail-yoy":
                item["value"] = str(Decimal("-40000") + Decimal(offset))
            if item["metric_code"] == "retail-mom":
                item["value"] = "-30000"
        return source

    service.authorized_evidence = load
    receipt = receipt_with_preview(service, request)
    result = receipt["report"]
    table, refs = paragraph_with_refs(result, "| 指标 |")
    assert "| 个人存款余额 | 减少4万元 | 减少3万元 |" in table
    assert "贡献" not in result["summary"] and "相符" not in result["summary"]
    # 表格舍入后的金额看起来相同，证据和单位换算仍须保留原始精度，不能擅自签发对账结论。
    values = {f["ref"]: Decimal(f["value"]) for f in receipt["evidence_items"] if f["ref"] in refs}
    for period, discrepancy in (("yoy", Decimal(offset)), ("mom", Decimal(0))):
        owner = "retail-" + period + ":2026-08-31"
        left, right = "left-" + period, "right-" + period
        assert {left, right, owner} <= refs
        assert values[owner] - (values[left] - values[right]) == discrepancy
        shown = receipt["value_presentations"][owner]
        assert shown["unit"] == "万元" and Decimal(shown["value"]) * 10000 == values[owner]


def test_amount_order_keeps_an_independent_adjacent_question():
    from test_inquiry_report_claims import checked_summary, period_source

    source, _ = period_source({"较同期": {"total": "-50000"}, "较上月": {"total": "-30000"}})
    draft = (
        "同比{{total较同期|change}}。环比{{total较上月|change}}。"
    )
    refs = ["total较上月", "total较同期"]
    text, result = checked_summary(draft, source, insights=[
        observation("本期环比减少额大于同比减少额。", *refs, measure="magnitude", relation="gt"),
        observation("还需要核对哪些明细？", *refs),
    ])
    assert "减少额大于" not in text and "减少额小于" not in text
    assert "还需要核对哪些明细？" in text and result["narrative_repaired"]
