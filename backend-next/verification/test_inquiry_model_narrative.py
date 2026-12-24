"""正式问数原稿与结构化退修。复用既有隔离执行器和已授权快照桩。"""

from copy import deepcopy

import pytest
from test_analysis_report_availability import setup_report
from test_analysis_report_recovery import comparison_source, summary_source
from test_inquiry_calculation import amount_fixture
from test_inquiry_empty_coverage import empty_period
from test_inquiry_empty_delivery import empty_delivery, empty_observation_with_history
from test_inquiry_filter_report import filtered_source
from test_report_lineage import report_source, two_period_attribution

from ask_metric.application.analysis_calculation import (
    AnalysisCalculationRequest,
    CalculationReference,
    calculate_analysis_results,
)
from ask_metric.application.analysis_report import AnalysisReportRequest, compose_analysis_report
from ask_metric.application.calculation_service import build_calculation_facts
from ask_metric.application.ports import PermissionDeniedError
from ask_metric.application.query_result_status import query_data_status
from ask_metric.core.errors import ApplicationError


def deliver(service, request, body, *, preview=False):
    return compose_analysis_report(service, object(), request.model_copy(update={
        "summary": body, "narrative_contract": "model_v1", "fallback": False,
        "preview": preview, "explicit_comparison_values": True,
    }))


@pytest.mark.parametrize(("method", "metrics", "months"), [
    ("trend", 3, 2), ("observe", 8, 6), ("compare", 1, 2), ("ranking", 1, 1),
])
def test_authorized_empty_windows_preserve_model_draft(method, metrics, months):
    source, service, request = empty_period()
    step = source["plan"]["steps"][0]
    step["method"] = method
    template = source["empty_coverages"][0]
    source["empty_coverages"] = []
    descriptor = source["metric_descriptors"][0]
    for index in range(metrics):
        code = descriptor["code"] if index == 0 else f"m{index}"
        if index:
            source["metric_descriptors"].append({**descriptor, "code": code, "binding_ref": code})
            step["metric_refs"].append(code)
        for month in range(1, months + 1):
            coverage = deepcopy(template)
            coverage["request"].update(metric_codes=[code], start=f"2026-{month:02}-01",
                                       end=f"2026-{month:02}-28")
            source["empty_coverages"].append(coverage)
    if metrics == 8:
        source["topic_execution"] = {"completed": True}
    source.update(requested_start="2026-01-01", requested_end=f"2026-{months:02}-28")
    body = f"所查{months}个月内，1家机构的{metrics}个指标未取得记录。\n\n建议核对报送日期后再分析。"
    assert deliver(service, request, body, preview=True)["preview_text"] == body
    answer = deliver(service, request, body)
    assert answer["report"]["summary"] == body
    assert answer["public_answer"].endswith(body)
    assert answer["result_completeness"] == "empty"
    assert answer["partial_analysis"] and not answer["narrative_repaired"]
    assert answer["query_execution"]["status"] == "completed"
    assert answer["gaps"]
    source["empty_coverages"][-1]["request"]["metric_codes"] = ["not_authorized"]
    with pytest.raises(ApplicationError) as caught:
        deliver(service, request, body)
    assert caught.value.code == "ANALYSIS_REPORT_EMPTY_UNCONFIRMED"


def test_failed_checks_are_returned_together_and_corrected_draft_is_reverified():
    source, service, request, _ = empty_delivery()
    source["plan"]["steps"][0]["method"] = "trend"
    keep = "请核实报送范围。"
    invalid = f"余额为999万元。\n\n{keep}\n\n增幅为18%。"
    for preview in (True, False):
        with pytest.raises(ApplicationError) as caught:
            deliver(service, request, invalid, preview=preview)
        issues = caught.value.details["issues"]
        assert [issue["code"] for issue in issues] == ["ANALYSIS_REPORT_NUMBER"] * 2
        assert all(f"第{i}段" in item["message"] for i, item in zip([1, 3], issues, strict=True))
    corrected = f"没有查到记录，无法判断增幅。\n\n{keep}"
    assert deliver(service, request, corrected)["report"]["summary"] == corrected
    service.tasks.get_task_result.side_effect = PermissionDeniedError()
    with pytest.raises(ApplicationError) as denied:
        deliver(service, request, corrected)
    assert denied.value.status_code == 403


def test_partial_values_are_preserved_and_missing_months_remain_in_receipt():
    source = summary_source()
    _, service, request = setup_report("", availability=False)
    service.authorized_evidence = lambda *_: deepcopy(source)
    body = "可用结果为{{total}}。另一家缺数，不能据此判断两家差距。"
    report = deliver(service, request, body)
    assert report["report"]["summary"].endswith("另一家缺数，不能据此判断两家差距。")
    assert report["report"]["body_evidence"][0]["evidence_refs"] == ["total"]
    assert report["partial_analysis"] and not report["narrative_repaired"]
    assert source["gaps"][0] in report["gaps"]
    assert source["gaps"][0] not in report["public_answer"]
    with pytest.raises(ApplicationError, match="未核实的数值"):
        deliver(service, request, body + "另有9999亿元。")


@pytest.mark.parametrize("completed", [True, False])
@pytest.mark.parametrize(("formula", "mode", "amount"), [
    ("c*a/b-d", "", "1.23"), ("d-c*a/b", "|signed", "-1.23"),
    ("d-c*a/b", "|magnitude", "1.23"),
])
def test_verified_formula_keeps_correct_money_note_only(formula, mode, amount, completed):
    service, actor, data, source, _ = amount_fixture(denominator="7.29")
    if completed:
        source["query_execution"].update(
            status="completed", failed_queries=0, unfinished_queries=0, truncated=False,
        )
    data["formulas"][-1]["expression"] = formula
    request = AnalysisCalculationRequest.model_validate(data)
    result = calculate_analysis_results(service, actor, request, "money-note")
    difference = result["evidence_items"][-1]
    ref = "{{" + difference["ref"] + mode + "}}"
    body = f"测算差额**{ref}**（约{amount}亿元）。"
    draft = AnalysisReportRequest(
        run_refs=request.run_refs, explicit_comparison_values=True,
        calculation_refs=[CalculationReference(**result["calculation_ref"])],
        summary=body, narrative_contract="model_v1",
    )
    shown = difference["display"]
    if mode == "|magnitude":
        shown = shown.removeprefix("-")
    assert shown.endswith("万元")
    report = compose_analysis_report(service, actor, draft)
    assert report["report"]["summary"] == body.replace(ref, shown)
    assert (report["query_execution"]["status"] == "completed") is completed
    draft.summary = f"| 项目 | 金额 |\n| --- | --- |\n| 差额 | {body} |"
    report = compose_analysis_report(service, actor, draft)
    assert report["report"]["summary"] == draft.summary.replace(ref, shown)
    draft.summary = body + "未经计算的金额999亿元。"
    with pytest.raises(ApplicationError, match="未核实的数值"):
        compose_analysis_report(service, actor, draft)
    draft.summary = f"差额约{amount}亿元（{ref}）。"
    reverse = compose_analysis_report(service, actor, draft)
    assert reverse["report"]["summary"] == (
        f"差额约{shown}。" if mode == "|magnitude" else f"差额约{amount}亿元。"
    )
    draft.summary += "另有999亿元。"
    with pytest.raises(ApplicationError, match="未核实的数值"):
        compose_analysis_report(service, actor, draft)
    for bad in ("1.24亿元", "1.23万元", "1.23亿元" if amount.startswith("-") else "-1.23亿元"):
        draft.summary = body.replace(amount + "亿元", bad)
        with pytest.raises(ApplicationError) as error:
            compose_analysis_report(service, actor, draft)
        assert error.value.details["issues"][0]["code"] == "ANALYSIS_REPORT_NUMBER"


@pytest.mark.parametrize("status", ["missing", "unverified"])
def test_common_date_limitation_keeps_explanation_without_inventing_comparison(status):
    source = comparison_source()
    source.update(execution_mode="inquiry", date_selection="latest_common",
                  common_date_status=status, organization_alignment="strict_reference")
    _, service, request = setup_report("", availability=False)
    service.authorized_evidence = lambda *_: deepcopy(source)
    body = "无法按同一天比较。\n\n建议先核实各机构的统计日期。"
    report = deliver(service, request, body)
    assert report["report"]["summary"] == body
    assert "共同统计日" in report["report"]["presentation"]["scope"]
    assert not report["narrative_repaired"]
    with pytest.raises(ApplicationError, match="未核实的数值"):
        deliver(service, request, body + "\n\n差额为999亿元。")


def test_empty_followup_does_not_let_history_substitute_for_current_data():
    service, request = empty_observation_with_history()
    current = service.authorized_evidence(None, request.run_refs[0])
    current["plan"]["steps"][0]["method"] = "trend"
    old = service.authorized_evidence(None, "old")
    service.authorized_evidence = lambda _, ref: deepcopy(old if ref == "old" else current)
    with pytest.raises(ApplicationError, match="未核实的数值"):
        deliver(service, request, "新期间的余额为999亿元。")
    result = deliver(service, request, "原余额{{personal}}。本轮指定日缺数。")
    assert result["data_availability"]["status"] == "partial"


def test_filter_details_only_include_confirmed_matches_and_no_extra_prose():
    source = filtered_source()
    _, service, request = setup_report("", availability=False)
    service.authorized_evidence = lambda *_: deepcopy(source)
    body = "据本次筛选，{{matched}}\n\n建议复核资金来源。"
    result = deliver(service, request, body)
    assert [row["org_name"] for row in result["rows"]] == ["甲行"]
    assert result["report"]["summary"] == body.replace(
        "{{matched}}", source["observations"][0]["text"],
    )
    with pytest.raises(ApplicationError, match="筛选结果引用"):
        deliver(service, request, "只看乙行。{{B|cite}}")
    source = filtered_source(with_result=False)
    with pytest.raises(ApplicationError, match="筛选家数"):
        deliver(service, request, "0家符合。{{B|cite}}")
    incomplete = deliver(service, request, "未取得完整结果，暂不能判断。{{g1|cite}}")
    assert incomplete["rows"] == [] and incomplete["partial_analysis"]


@pytest.mark.parametrize("kind", ["composition", "classification"])
def test_lineage_survives_without_program_written_paragraphs(kind):
    _, service, request = report_source(kind)
    request.attribution_refs = [request.lineage_ref]
    body = (
        "存款环比{{total-mom:2026-08-31|change}}。"
        "个人存款{{retail-mom:2026-08-31|change}}，"
        "对公存款{{company-mom:2026-08-31|change}}，建议核查大额到期情况。"
    )
    preview = deliver(service, request, body, preview=True)
    report = deliver(service, request, body)["report"]
    assert report["summary"] == preview["preview_text"]
    assert report["lineage"]["parent"]["metric_code"] == "total"


def test_invisible_citation_cannot_complete_a_draft():
    source, service, request = empty_period()
    source["evidence_items"].append({"type": "gap", "ref": "gap1", "display": "无记录"})
    with pytest.raises(ApplicationError, match="没有可见内容"):
        deliver(service, request, "{{gap1|cite}}")


def test_mixed_period_paragraph_does_not_assign_an_unrelated_parent():
    _, service, request = two_period_attribution()
    body = "环比{{total-mom:2026-08-31|change}}，同比{{total-yoy:2026-08-31|change}}。"
    report = deliver(service, request, body)["report"]
    assert report["lineage"]["parent"]["metric_code"] == "total"
    assert "attribution_parent_ref" not in report["body_evidence"][0]


@pytest.mark.parametrize("amount", ["1e6万元", "1/2万元", "2026-04-30，999万元"])
def test_empty_result_does_not_back_an_unverified_amount(amount):
    _, service, request = empty_period()
    with pytest.raises(ApplicationError, match="未核实的数值"):
        deliver(service, request, amount)


@pytest.mark.parametrize("conflict", [True, False])
def test_empty_filter_still_rechecks_original_result_after_execution_issues(conflict):
    source, service, request, _ = empty_delivery()
    source["plan"]["steps"][0]["method"] = "filter"
    if conflict:
        source["has_fact_conflicts"] = True
    else:
        source["inquiry_issues"] = [{"code": "query_failed"}]
        source["tasks"].append({"task_id": "task-2", "status": "failed"})
    service.tasks.get_task_result.side_effect = PermissionDeniedError()
    with pytest.raises(ApplicationError) as denied:
        deliver(service, request, "无法确认满足筛选条件的机构。")
    assert denied.value.status_code == 403
    service.tasks.get_task_result.assert_called_once()


def test_unexecuted_window_keeps_its_execution_status():
    _, service, request = empty_period(deadline=0)
    body = "本轮未执行查询，不能判断是否有数据。"
    result = deliver(service, request, body)
    assert result["report"]["summary"] == body
    assert result["query_execution"]["status"] == "not_executed"
    assert result["data_availability"]["status"] == "unknown"
    assert result["partial_analysis"]
    assert "尚未核实" in result["report"]["presentation"]["scope"]
    assert result["gaps"]


def test_null_metric_is_distinct_from_an_absent_record():
    source, service, request, snapshot = empty_delivery()
    snapshot.rows = [{"metric_code": "total", "org_code": "O1",
                      "stat_date": "2026-04-30", "metric_value": None}]
    snapshot.row_count = 1
    snapshot.facts = build_calculation_facts(
        "task-1", snapshot.rows, {"metrics": source["metric_descriptors"]},
    )
    dsl = snapshot.evidence["logical_dsl"]
    availability = query_data_status(snapshot, {
        "metric_codes": dsl["metrics"], "org_codes": dsl["orgs"], "time": dsl["time"],
    })
    source["tasks"][0]["data_availability"] = source["data_availability"] = availability
    body = "当日有记录，但所问字段为空，不能据此推算余额。"
    result = deliver(service, request, body)
    assert result["data_availability"]["status"] == "null_values"
    assert result["report"]["summary"] == body
