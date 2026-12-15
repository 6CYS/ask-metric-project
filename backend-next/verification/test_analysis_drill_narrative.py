"""用通用分组复核下钻回答的期间、证据与结论，不依赖特定业务口径。"""

import pytest
from test_inquiry_report_claims import nested_attribution, period_diagnosis

from ask_metric.application.analysis_report import AnalysisReportRequest, compose_analysis_report


def deliver(service, request):
    result = compose_analysis_report(service, object(), request)["report"]
    preview = request.model_copy(update={"preview": True, "lineage_ref": None})
    assert result["summary"].startswith(
        compose_analysis_report(service, object(), preview)["preview_text"]
    )
    assert "直接导致" not in result["summary"]
    return result


@pytest.mark.parametrize(
    "mom,relation", [("-30000", "小于"), ("-60000", "大于"), ("-50000", "等于")]
)
def test_period_order_does_not_infer_monthly_performance(mom, relation):
    from test_inquiry_report_claims import checked_summary, period_source

    source, _ = period_source({"较同期": {"total": "-50000"}, "较上月": {"total": mom}})
    draft = (
        "同比{{total较同期|change}}。\n\n环比{{total较上月|change}}。\n\n"
        "环比减少幅度大于同比减少幅度，说明当月出现反转。建议查看原始报表。"
    )
    text, result = checked_summary(draft, source)
    assert "环比减少额" + relation + "同比减少额" in text
    assert "反转" not in text and "建议查看原始报表" in text
    refs = result["report"]["body_evidence"][-1]["evidence_refs"]
    assert {"total较同期", "total较上月"} <= set(refs)
    question = "环比减少幅度大于同比减少幅度吗？"
    assert question in checked_summary(draft.split("环比减少幅度")[0] + question, source)[0]


def test_unconfirmed_cumulative_caption_keeps_the_reported_balance():
    from test_inquiry_report_claims import checked_summary, paired

    source = paired()
    source["metric_descriptors"][0].update(semantic_status="catalog_only", aliases=["存款当日值"])
    draft = (
        "各项存款余额（统计日2026年8月27日，本年累计）为{{total}}。\n\n"
        "该指标为统计表本年累计口径。存款指标为统计表本年累计金额。建议核查。"
    )
    text, _ = checked_summary(draft, source)
    assert "本年累计" not in text and "100万元" in text and "建议核查" in text
    assert text.count("累计起点") == 1
    other, _ = checked_summary("当日{{total}}。另一项指标为季报表本年累计口径。", source)
    assert "另一项指标为季报表本年累计口径" in other
    warning = "该指标为报表日取值（统计表本年累计口径），无法确认。"
    text, _ = checked_summary("当日{{total}}。\n\n" + warning + "还需补齐缺失月份。", source)
    assert "本年累计" not in text and "还需补齐缺失月份" in text


def test_accumulation_label_before_metric_uses_catalog_identity_even_after_comparisons():
    from test_inquiry_report_claims import checked_summary, paired

    source = paired()
    source["metric_descriptors"][0].update(semantic_status="catalog_only", aliases=["存款当日值"])
    draft = "余额{{total}}。较上月{{total_mom|change}}。"
    for claim in ("报表日取值，反映本年累计存款。", "该指标为季度累计各项存款余额。"):
        text, _ = checked_summary(draft + claim + "建议核查明细。", source)
        assert "累计起点" in text and claim not in text and "建议核查明细" in text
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


def test_lead_explains_a_reversal_and_each_section_connects_to_the_question():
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
    lead, _, yoy, mom, *_ = result["summary"].split("\n\n")
    assert "甲项同比减少，环比增加" in lead and "乙项环比增加得更多" in lead
    assert "各项存款余额的减少额较小" in yoy and "各项存款余额的减少额较大" in mom
    assert "相符" in mom and "相符" in yoy
    assert "total-mom:2026-08-31" in result["body_evidence"][3]["evidence_refs"]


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
    assert "| 指标 |" in report["summary"] and "乙项的增加额大于甲项的增加额" in report["summary"]
    assert {"left-yoy", "right-mom"} <= set(report["body_evidence"][1]["evidence_refs"])
    for change in ({"attribution_refs": []}, {"attribution_refs": ["unknown"]},
                   {"context_run_refs": [related["run_ref"]]}):
        result = compose_analysis_report(service, object(), partial.model_copy(update=change))
        assert result["partial_analysis"] and "| 指标 |" not in result["report"]["summary"]
    service.authorized_evidence = lambda actor, ref: dict(
        original(actor, ref), execution_turn_id=ref
    )
    result = compose_analysis_report(service, object(), partial)
    assert result["partial_analysis"] and "| 指标 |" not in result["report"]["summary"]


def test_one_period_drill_explains_the_contrast_without_importing_another_period():
    _, service, request = nested_attribution()
    request.attribution_refs = request.attribution_refs[:1]
    request.value_refs = [ref for ref in request.value_refs if "mom" in ref]
    request.summary = "直接导致。" + "".join("{{" + ref + "|change}}" for ref in request.value_refs)
    result = deliver(service, request)
    text = result["summary"]
    assert "同比" not in text and "较同期" not in text
    assert "乙项的增加额大于甲项的增加额" in text
    assert "| 甲项 | 增加1万元 |" in text and "| 乙项 | 增加4万元 |" in text
    assert result["lineage"]["parent"]["metric_code"] == "total"


def test_incomplete_period_still_explains_the_complete_one():
    related, service, request = nested_attribution()
    related["evidence_items"].pop()
    result = deliver(service, request)
    text = result["summary"]
    assert "| 乙项 | — | 增加4万元 |" in text
    assert "乙项的增加额大于甲项的增加额" in text
    assert "缺少" in text and "甲项的减少额大于乙项" not in text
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


def test_each_period_uses_its_own_verified_draft_instead_of_only_the_first_one():
    values = {
        "较同期": {"total": "-50000", "甲项": "-90000", "乙项": "-40000"},
        "较上月": {"total": "-30000", "甲项": "30000", "乙项": "60000"},
    }
    comparison = (
        "甲项同比减少{{甲项较同期|change}}，乙项同比减少{{乙项较同期|change}}更少。"
        "甲项环比增加{{甲项较上月|change}}，但乙项环比增加{{乙项较上月|change}}更多，证明了人为干预。"
    )
    text = period_diagnosis(values, comparison=comparison)
    assert "乙项同比减少得更少" in text and "乙项环比增加得更多" in text
    assert "人为干预" not in text
    changed = period_diagnosis(values, comparison=comparison.replace("更少", "更多"))
    assert "乙项同比减少得更多" not in changed and "乙项环比增加得更多" in changed


@pytest.mark.parametrize("offset", ["0", "0.0000001", "0.01"])
def test_difference_is_compared_to_reported_change_at_cent_precision_only(offset):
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
    result = deliver(service, request)
    sections = result["summary"].split("\n\n")
    yoy = next(p for p in sections if p.startswith("**同比"))
    mom = next(p for p in sections if p.startswith("**环比"))
    assert ("相符" in yoy) == (offset != "0.01")
    assert "相符" in mom
    assert "贡献" not in result["summary"]
    refs = result["body_evidence"][sections.index(mom)]["evidence_refs"]
    assert {"left-mom", "right-mom", "retail-mom:2026-08-31"} <= set(refs)
