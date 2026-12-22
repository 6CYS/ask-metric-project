"""空结果兜底必须读取真实原始零行快照；合成回执仅用于隔离测试。"""

from copy import deepcopy
from types import SimpleNamespace
from unittest.mock import Mock

import pytest
from test_analysis_report_availability import setup_report
from test_analysis_report_claims import evidence

from ask_metric.application.analysis_report import (
    AnalysisReportRequest,
    PresentationRequest,
    compose_analysis_report,
)
from ask_metric.application.calculation_service import build_calculation_facts
from ask_metric.application.ports import PermissionDeniedError
from ask_metric.application.query_result_status import query_data_status
from ask_metric.core.errors import ApplicationError


def empty_delivery():
    source, service, request = setup_report("", start=None, end=None)
    source.update(execution_mode="inquiry", tasks=[{"task_id": "task-1", "status": "succeeded"}])
    source["metric_descriptors"] = source["metric_descriptors"][:1]
    source["plan"]["steps"][0]["metric_refs"] = ["total"]
    source["gaps"] = ["查询范围未取得有效值。", "本次请求1家机构，取得有效值0家。"]
    request.fallback = True
    snapshot = SimpleNamespace(
        status="succeeded", row_count=0, rows=[], facts=[], truncated=False,
        calculation_scope_id="scope-1", evidence={"logical_dsl": {
            "metrics": ["total"], "orgs": ["O1"],
            "time": {"start": "2026-04-30", "end": "2026-04-30"},
        }})
    service.tasks.get_task_result = Mock(return_value=snapshot)
    return source, service, request, snapshot


def test_inquiry_empty_delivery_uses_authorized_zero_rows_and_verified_available_date():
    _, service, request, _ = empty_delivery()
    actor = object()
    result = compose_analysis_report(service, actor, request)
    assert result["status"] == "succeeded"
    assert result["partial_analysis"] is True
    assert result["analysis_date"] is None
    assert result["data_availability"]["status"] == "no_values"
    assert "2026-04-30" in result["public_answer"]
    assert "各项存款余额当日数" in result["report"]["summary"]
    assert "未取得可用数值" in result["report"]["summary"]
    assert "没有查到记录" not in result["report"]["summary"]
    assert "2026-08-27" in result["report"]["summary"]
    assert "不能代替" in result["report"]["summary"]
    assert "取得有效值0家" not in result["public_answer"]
    assert "已取得的数据" not in result["public_answer"]
    service.tasks.get_task_result.assert_called_once_with("task-1", actor, limit=1)


def test_summary_only_empty_delivery_uses_scope_count_without_names():
    source, service, request, _ = empty_delivery()
    request.summary_only = True
    result = compose_analysis_report(service, object(), request)
    assert source["org_names"][0] not in result["public_answer"]
    assert "1家" in result["public_answer"] and "未取得可用数值" in result["public_answer"]
    service.tasks.get_task_result.assert_called_once()


def test_value_query_distinguishes_returned_null_and_missing_coordinate():
    _, _, _, snapshot = empty_delivery()
    day = "2026-04-30"
    request = {"metric_codes": ["A", "B", "C", "D"], "org_codes": ["O1"],
               "time": {"start": day, "end": day}}
    snapshot.rows = [{"metric_code": code, "org_code": "O1", "stat_date": day, "metric_value": value}
                     for code, value in [("A", None), ("B", 42), ("D", 0)]]
    catalog = {"metrics": [{"code": code, "name": code} for code in request["metric_codes"]]}
    snapshot.row_count = len(snapshot.rows)
    snapshot.facts = build_calculation_facts("task-1", snapshot.rows, catalog)
    assert [(fact["metric_code"], fact["value"]) for fact in snapshot.facts] == [
        ("B", "42"), ("D", "0"),
    ]

    availability = query_data_status(snapshot, request)
    assert availability["status"] == "partial"
    assert availability["value_count"] == 2
    assert availability["null_value_count"] == 1
    assert {(item["metric_code"], item["org_code"], item["date"], item["reason"])
            for item in availability["missing"]} == {
        ("A", "O1", day, "null_value"), ("C", "O1", day, "no_value"),
    }


def test_verified_single_day_null_value_snapshot_can_deliver():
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
    assert availability["status"] == "null_values"
    source["tasks"][0]["data_availability"] = availability
    report = compose_analysis_report(service, object(), request)
    assert "指标字段为空" in report["public_answer"]
    assert "2026-04-30" in report["public_answer"]
    assert "没有查到记录" not in report["public_answer"]


@pytest.mark.parametrize("change", ["filtered_rows", "comparison_row", "truncated", "failed", "unexecuted",
                                    "snapshot_failed"])
def test_inquiry_empty_delivery_rejects_unproven_empty_results(change):
    source, service, request, snapshot = empty_delivery()
    if change == "filtered_rows":
        snapshot.row_count, snapshot.rows = 1, [{"metric_value": "123", "unit": None}]
    elif change == "comparison_row":
        snapshot.row_count, snapshot.rows = 1, [{"current_value": None, "base_value": None}]
    elif change == "truncated":
        snapshot.truncated = True
    elif change == "failed":
        source["tasks"][0]["status"] = "failed"
    elif change == "unexecuted":
        source["tasks"] = []
    else:
        snapshot.status = "failed"
    with pytest.raises(ApplicationError) as caught:
        compose_analysis_report(service, object(), request)
    assert caught.value.code == "ANALYSIS_REPORT_EMPTY_UNCONFIRMED"


def test_inquiry_empty_delivery_describes_only_the_executed_metric_and_period():
    source, service, request, snapshot = empty_delivery()
    metric = {**source["metric_descriptors"][0], "code": "other", "binding_ref": "other",
              "name": "未执行指标"}
    source["metric_descriptors"].append(metric)
    source["plan"]["steps"][0]["metric_refs"].append("other")
    snapshot.evidence["logical_dsl"]["time"] = {"start": "2026-03-31", "end": "2026-03-31"}
    request.availability_requests = []
    result = compose_analysis_report(service, object(), request)
    summary = result["report"]["summary"]
    assert "2026-03-31" in summary
    assert "2026-04-30" not in summary
    assert "未执行指标" not in summary


def test_inquiry_partial_success_with_a_verified_fact_cannot_be_called_empty():
    source, service, request, snapshot = empty_delivery()
    fact = {**evidence()["evidence_items"][0], "ref": "base", "date": "2026-04-30",
            "value": "123", "display": "123元", "unit": "元"}
    row = {"metric_name": fact["metric_name"], "org_name": fact["org_name"],
           "stat_date": fact["date"], "metric_value": fact["display"], "value_role": "分析时点"}
    source.update(evidence_items=[fact], actual_dates=[fact["date"]],
                  analysis_date=fact["date"], rows=[row], row_count=1,
                  gaps=["比较基期暂无数据。"])
    snapshot.row_count, snapshot.rows, snapshot.facts = 1, [row], [fact]
    result = compose_analysis_report(service, object(), request)
    assert result["narrative_repaired"] is True
    assert "123元" in result["report"]["summary"]
    assert "没有查到记录" not in result["report"]["summary"]
    assert {ref for item in result["report"]["body_evidence"]
            for ref in item["evidence_refs"]} == {"base"}
    service.tasks.get_task_result.assert_not_called()


def test_inquiry_empty_delivery_rechecks_snapshot_permission():
    _, service, request, _ = empty_delivery()
    service.tasks.get_task_result.side_effect = PermissionDeniedError()
    with pytest.raises(ApplicationError) as caught:
        compose_analysis_report(service, object(), request)
    assert caught.value.status_code == 403


def test_inquiry_empty_delivery_discards_failed_draft_and_does_not_expand_coverage():
    _, service, request, _ = empty_delivery()
    request.summary = "已经增加999亿元。"
    request.availability_requests = []
    result = compose_analysis_report(service, object(), deepcopy(request))
    assert "999" not in result["public_answer"]
    assert "2026-08-27" not in result["public_answer"]
    assert "未取得可用数值" in result["report"]["summary"]


def empty_observation():
    source, service, request, _ = empty_delivery()
    source["plan"]["steps"] = [{"id": "s1", "method": "observe", "answers": ["q1"],
                                "metric_refs": ["total"]}]
    request.fallback = False
    return source, service, request


@pytest.mark.parametrize("heading", ["# 经营简报\n\n", "## 经营简报\n\n", ""])
def test_empty_followup_returns_unbound_values_for_correction_before_dropping_paragraphs(heading):
    _, service, request = empty_observation()
    request.history_available = True
    request.summary = (
        f"{heading}原余额为18万元。\n\n指定日期未取到值，上月为3%。\n\n两者共同改善。"
    )
    with pytest.raises(ApplicationError) as caught:
        compose_analysis_report(service, object(), request)
    assert caught.value.code == "ANALYSIS_REPORT_NUMBER"
    assert caught.value.status_code == 422
    assert "回读" in caught.value.message

    request.fallback = True
    request.preserve_valid_conclusions = True
    result = compose_analysis_report(service, object(), request)
    assert "未取得可用数值" in result["public_answer"]
    assert all(text not in result["public_answer"] for text in ("18万元", "3%", "共同改善"))


@pytest.mark.parametrize("history_available", [True, False])
def test_empty_report_without_unverified_values_keeps_the_question_and_advice(history_available):
    source, service, request = empty_observation()
    request.history_available = history_available
    source["plan"]["requirements"][0]["question"] = "如果增加12亿元，需要哪些资料？"
    request.summary = "# 审核说明\n\n无法评估拟增加12亿元的影响。\n\n请补充同日余额。"
    result = compose_analysis_report(service, object(), request)
    assert "请补充同日余额" in result["public_answer"]
    assert "未取得可用数值" in result["public_answer"]
    assert "12亿元" not in result["public_answer"]


def empty_observation_with_history():
    current, service, request = empty_observation()
    history = evidence()
    history.update(execution_mode="inquiry", run_ref="old", scope_id="old-turn")
    for atom in history["evidence_items"]:
        if atom["type"] == "fact":
            atom["unit"] = "元"
            history["rows"].append({
                "metric_name": atom["metric_name"], "org_name": atom["org_name"],
                "stat_date": atom["date"], "metric_value": atom["display"],
                "value_role": "分析时点",
            })
    by_ref = {current["run_ref"]: current, "old": history}
    service.authorized_evidence = Mock(side_effect=lambda _actor, ref: deepcopy(by_ref[ref]))
    request.run_refs.append("old")
    request.context_run_refs = ["old"]
    request.availability_requests = []
    return service, request


def test_corrected_report_retains_referenced_history_and_the_empty_target():
    service, request = empty_observation_with_history()
    request.summary = "# 经营简报\n\n个人存款余额为{{personal}}。\n\n指定日期没有可用数据。"
    result = compose_analysis_report(service, object(), request)
    assert "个人存款余额为60元" in result["public_answer"]
    assert "指定日期没有可用数据" in result["public_answer"]
    assert "未取得可用数值" in result["public_answer"]
    assert "取得有效值0家" not in result["public_answer"]
    assert result["data_availability"]["status"] == "partial"
    assert result["partial_analysis"]
    assert result["report"]["body_evidence"][1]["evidence_refs"] == ["personal"]
    assert [call.args[1] for call in service.authorized_evidence.call_args_list] == request.run_refs


@pytest.mark.parametrize("stale", ["新项没有有效数据，原值为3%。", "原值为3%{{personal|cite}}。"])
def test_empty_followup_with_history_corrects_unbound_numbers_and_recovers_only_cited_facts(stale):
    service, request = empty_observation_with_history()
    request.presentation = PresentationRequest(document_kind="report")
    request.explicit_comparison_values = True
    request.summary = f"# 简报\n\n原余额为{{{{personal}}}}。\n\n{stale}\n\n两者共同改善。"
    with pytest.raises(ApplicationError) as caught:
        compose_analysis_report(service, object(), request)
    assert caught.value.code == "ANALYSIS_REPORT_NUMBER"
    assert "第3段" in caught.value.message

    request.fallback = True
    request.preserve_valid_conclusions = True
    request.focus_refs = ["personal", "corporate"]
    result = compose_analysis_report(service, object(), request)
    assert result["partial_analysis"]
    displayed = result["value_presentations"]["personal"]["display"]
    assert f"原余额为{displayed}" in result["public_answer"]
    assert "未取得可用数值" in result["public_answer"]
    assert "2026-04-30" in result["public_answer"]
    assert all(text not in result["public_answer"] for text in ("3%", "共同改善", "40元"))
    assert {atom["ref"] for atom in result["evidence_items"] if atom["type"] == "fact"} == {
        "personal"
    }


def test_empty_followup_rechecks_task_permission_before_using_the_prior_answer():
    service, request = empty_observation_with_history()
    request.summary = "原余额为{{personal}}。"
    service.tasks.get_task_result.side_effect = PermissionDeniedError()
    with pytest.raises(ApplicationError) as caught:
        compose_analysis_report(service, object(), request)
    assert caught.value.status_code == 403


def test_empty_followup_keeps_a_correct_citation_and_separately_requested_historical_reference():
    service, request = empty_observation_with_history()
    request.summary = "原个人余额为60元{{personal|cite}}。\n\n指定日期缺数，前期参考为{{total}}。"
    result = compose_analysis_report(service, object(), request)
    assert "原个人余额为60元" in result["public_answer"]
    assert "指定日期缺数，前期参考为100元" in result["public_answer"]


def test_empty_followup_recovery_cannot_substitute_the_same_metric_from_another_period():
    service, request = empty_observation_with_history()
    request.summary = "独立的个人余额为{{personal}}。\n\n指定日的合计为{{total}}。"
    request.focus_refs = ["personal", "total"]
    request.fallback = True
    request.preserve_valid_conclusions = True
    result = compose_analysis_report(service, object(), request)
    assert "独立的个人余额为60元" in result["public_answer"]
    assert "未取得可用数值" in result["public_answer"]
    assert "指定日的合计" not in result["public_answer"]
    assert "取得有效值0家" not in result["public_answer"]
    assert "100元" not in result["public_answer"]
    assert "total" not in {atom["ref"] for atom in result["evidence_items"]}


def test_empty_observation_without_usable_history_retains_independent_advice_even_with_title():
    _, service, request = empty_observation()
    request.summary = "# 核对事项\n\n未经核实的金额为99万元。\n\n请提供同日余额。"
    result = compose_analysis_report(service, object(), request)
    assert "请提供同日余额" in result["public_answer"]
    assert "99万元" not in result["public_answer"]


@pytest.mark.parametrize("body", [
    "本次无法提供所问的余额。",
    "只看比例无法确认可用空间，还需要分子和分母的实际规模。\n"
    "请向财务部门索取同日余额，核对期初基数。\n请业务部门提供拟调整的结构，用于估算影响。",
])
def test_completed_empty_observation_keeps_the_specific_explanation_and_requested_followup(body):
    _, service, request = empty_observation()
    request.summary = body
    result = compose_analysis_report(service, object(), request)
    summary = result["report"]["summary"]
    assert all(summary.count(line) == 1 for line in body.splitlines())
    assert "未取得可用数值" in summary and "2026-04-30" in summary
    assert "补数建议" not in summary and summary in result["public_answer"]
    assert result["partial_analysis"] and result["result_completeness"] == "empty"
    assert result["evidence_items"] == []


def test_empty_observation_keeps_text_checklist_and_rejects_unverified_table_values():
    source, service, request = empty_observation()
    source["plan"]["requirements"][0]["question"] = "拟增加12亿元，现有材料能否判断？该找谁核对？"
    request.summary = (
        "仅凭比例无法判断能否增加12 亿元。\n"
        "要核对拟增加的12亿，请向报送部门补充以下信息。\n\n"
        "| 序号 | 资料 | 用途 |\n|---|---|---|\n"
        "| 1 | 同日余额 | 核对基数 |\n"
        "| 2 | 假设比率 | 直接按80%计算 |\n"
        "| 3 | 错误余额 | 999 |\n"
        "| 4 | 适用要求 | 核对边界 |\n"
        "| 5 | 无依据的结果 | 12亿元 |\n"
        "| 6 | 其他余额 | 9亿 |\n"
        "| 7 | 简写金额 | 12亿 |\n"
        "| 8 | 错误单位 | 12万 |\n"
        "| 9 | 不同金额 | 112亿 |"
    )
    result = compose_analysis_report(service, object(), request)
    answer = result["public_answer"]
    for text in ("仅凭比例无法判断", "报送部门", "同日余额", "核对基数",
                 "适用要求", "核对边界", "未取得可用数值"):
        assert text in answer
    for text in ("80%", "999", "12亿", "12 亿元", "9亿", "无依据的结果", "简写金额",
                 "错误单位", "不同金额"):
        assert text not in answer
    assert result["evidence_items"] == []


def test_empty_observation_keeps_guidance_for_user_ratio_without_claiming_a_value():
    source, service, request = empty_observation()
    source["plan"]["requirements"][0]["question"] = "请核实假设上限80％的适用条件。"
    request.summary = (
        "请向制度管理部门核对80.0%的适用范围与生效时间。\n"
        "未经核实的上限是81%。\n两者相差80个百分点。\n"
        "按80%可增加99万元。\n请确认报表口径。"
    )
    answer = compose_analysis_report(service, object(), request)["public_answer"]
    assert "制度管理部门" in answer and "适用范围与生效时间" in answer and "报表口径" in answer
    assert "您提出的比例" in answer
    assert all(text not in answer for text in ("80.0%", "81%", "80个百分点", "99万元", "可增加"))
    source["plan"]["requirements"][0]["question"] = "请核实适用条件。"
    other = compose_analysis_report(service, object(), request)
    assert "制度管理部门" not in other["public_answer"]


def test_question_ratio_is_not_accepted_as_a_table_result_or_historical_fact():
    source, service, request = empty_observation()
    source["plan"]["requirements"][0]["question"] = "核对假设比例80%需要什么？"
    request.summary = "请核对报表。\n| 项目 | 结果 |\n|---|---|\n| 实际比例 | 80% |"
    answer = compose_analysis_report(service, object(), request)["public_answer"]
    assert "请核对报表" in answer and "实际比例" not in answer and "80%" not in answer
    request.history_available = True
    request.summary = "上月实际比例为80%。"
    with pytest.raises(ApplicationError) as caught:
        compose_analysis_report(service, object(), request)
    assert caught.value.code == "ANALYSIS_REPORT_NUMBER"


def test_empty_explanation_cannot_sign_unverified_amounts_or_reuse_a_failed_draft():
    _, service, request = empty_observation()
    request.summary = "缺少基数，暂不能估算。\n可直接投放**999**亿元。\n|余额|\n|---|\n|123|"
    answer = compose_analysis_report(service, object(), request)["public_answer"]
    assert "缺少基数" in answer
    assert all(term not in answer for term in ["999", "123", "可直接投放"])
    request.summary += "\n参考{{bad}}。"
    with pytest.raises(ApplicationError) as caught:
        compose_analysis_report(service, object(), request)
    assert caught.value.code == "ANALYSIS_REPORT_REFERENCE"
    request.fallback = True
    request.preserve_valid_conclusions = True
    assert "缺少基数" not in compose_analysis_report(service, object(), request)["public_answer"]


@pytest.mark.parametrize("advice", ["", "请向财务部门补充同一统计日的余额明细。"])
def test_completed_empty_delivery_requires_no_model_body(advice):
    _, service, request, _ = empty_delivery()
    request.fallback = False
    request.summary = ""
    request.missing_inputs = advice
    result = compose_analysis_report(service, object(), request)
    summary = result["report"]["summary"]
    assert summary.startswith("现有数据不足以得出结论。")
    assert "未取得可用数值" in summary and summary in result["public_answer"]
    assert ("补数建议" in summary) == bool(advice)
    if advice:
        assert summary.count(advice) == 1
    assert result["partial_analysis"] and result["result_completeness"] == "empty"


def test_missing_inputs_use_catalog_names_like_other_public_gaps():
    _, service, request, _ = empty_delivery()
    service.semantics(object()).items["ORG_BAL"] = SimpleNamespace(name="各项存款余额")
    request.fallback = False
    request.missing_inputs = "请向财务部门索取ORG_BAL（k2）明细。"
    answer = compose_analysis_report(service, object(), request)["public_answer"]
    assert "请向财务部门索取各项存款余额明细。" in answer
    assert "ORG_BAL" not in answer and "k2" not in answer


def test_verified_empty_inquiry_keeps_independent_request_for_missing_inputs():
    _, service, request, _ = empty_delivery()
    advice = "向计划财务部门核对同一统计日的 G4 报表，向业务条线索取新增投放计划。"
    request = AnalysisReportRequest.model_validate({
        **request.model_dump(), "fallback": False, "summary": "据此可新增投放999亿元。",
        "missing_inputs": advice,
    })
    result = compose_analysis_report(service, object(), request)

    assert advice in result["report"]["summary"]
    assert result["public_answer"].count(advice) == 1
    assert "未取得可用数值" in result["public_answer"]
    assert "999亿元" not in result["public_answer"]
    assert result["partial_analysis"] and result["result_completeness"] == "empty"
    assert result["evidence_items"] == []


def test_empty_inquiry_recovers_independent_advice_after_invalid_draft_reference():
    _, service, request, _ = empty_delivery()
    request.preserve_valid_conclusions = True
    request.summary = "资本净额为999亿元{{unknown}}。"
    advice = "请财务部门补充同一统计日的资本净额。"
    request.missing_inputs = advice + "\n可投放999亿元。"
    result = compose_analysis_report(service, object(), request)
    assert result["partial_analysis"] and result["result_completeness"] == "empty"
    assert advice in result["public_answer"]
    assert "999" not in result["public_answer"]
    assert "unknown" not in result["public_answer"]


def test_missing_inputs_retains_only_independent_items_without_display_values_or_refs():
    _, service, request, _ = empty_delivery()
    request.fallback = False
    advice = "请业务部门补充投放结构和期限。"
    request.missing_inputs = "\n".join([
        "可新增投放**999**亿元。", advice, "风险权重为80%。", "比例见{{other}}。",
        "预算差额为5万。", "投放上限为2亿。",
    ])
    result = compose_analysis_report(service, object(), request)

    assert advice in result["public_answer"]
    for unsupported in ("999", "80%", "{{other}}", "5万", "2亿"):
        assert unsupported not in result["public_answer"]


def test_missing_inputs_does_not_deliver_an_unverified_data_table():
    _, service, request, _ = empty_delivery()
    request.fallback = False
    request.missing_inputs = "请核对余额。\n\n| 机构 | 余额 |\n|---|---|\n| 测试机构 | 999 |"
    result = compose_analysis_report(service, object(), request)
    assert "999" not in result["public_answer"]
    assert "请核对余额。" in result["public_answer"]
    assert "未取得可用数值" in result["public_answer"]


@pytest.mark.parametrize("legacy", [True, False])
@pytest.mark.parametrize("case", ["fallback", "conflict", "unfinished"])
def test_missing_inputs_are_not_delivered_on_uncertain_results_or_recovery(case, legacy):
    source, service, request = empty_observation()
    request.fallback = case == "fallback"
    request.summary = "这份分析不应随未完成查询交付。"
    if legacy:
        request.missing_inputs = "建议向业务条线补充报表。"
    if case == "conflict":
        source["has_fact_conflicts"] = True
    if case == "unfinished":
        source["inquiry_issues"] = [{"stage": "query", "status": "unfinished"}]
    result = compose_analysis_report(service, object(), request)
    if legacy:
        assert request.missing_inputs not in result["public_answer"]
    assert request.summary not in result["public_answer"]
    assert result["partial_analysis"]
