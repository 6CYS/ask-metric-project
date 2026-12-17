"""无日期覆盖与未执行必须区分；使用隔离数据源走执行器到报告的完整空结果路径。"""

from copy import deepcopy
from datetime import date
from unittest.mock import Mock

import pytest
from test_inquiry_empty_delivery import empty_delivery

from ask_metric.application.analysis_execution import AnalysisRequest, GeneralAnalysisService
from ask_metric.application.analysis_report import compose_analysis_report
from ask_metric.core.errors import ApplicationError


def empty_period(selection="latest_in_range", *, deadline=float("inf"), mode="inquiry",
                 end="2026-09-30"):
    source, reporting, request, _ = empty_delivery()
    reporting.execution.data_source.execute_readonly.return_value.rows = []
    executor = GeneralAnalysisService(reporting.tasks, reporting.execution, None, secret="test")
    executor._save = Mock()
    semantics = reporting.semantics(None)
    semantics.comparison_candidates = lambda _metrics: []
    metric = {**source["metric_descriptors"][0], "limitations": []}
    payload = AnalysisRequest.model_validate({
        "execution_mode": mode, "conversation_id": source["conversation_id"],
        "org_codes": source["org_codes"], "date_selection": selection,
        "start": "2026-07-01", "end": end,
        "calculation_context": {"scope_id": source["scope_id"], "user_question": "今年三季度如何"},
        "plan": {"objective": "观察指定季度", "scope_notice": "测试机构",
                 "requirements": [{"id": "q1", "question": "今年三季度如何"}],
                 "steps": [{"id": "s1", "method": "observe", "metric_refs": ["total"],
                            "answers": ["q1"], "rationale": "核对实际期间"}]},
    })
    context = {"payload": payload, "actor": object(), "run_id": "analysis:empty-quarter",
               "lease": "test-lease", "deadline": deadline, "today": date(2026, 10, 26),
               "org_codes": source["org_codes"], "org_names": {"O1": "测试机构"},
               "bindings": {"total": metric}, "semantics": semantics,
               "state": {"coverage": {}, "query_results": {}, "query_count": 0,
                         "completed_steps": {}}}
    step = executor._execute_step(context, payload.plan.steps[0])
    context["state"]["completed_steps"]["s1"] = step
    source.clear()
    source.update(executor._finish(context))
    request.run_refs = [source["run_ref"]]
    request.availability_requests = []
    return source, reporting, request


@pytest.mark.parametrize("selection", ["latest_in_range", "all_in_range"])
def test_verified_empty_quarter_without_value_task_can_deliver(selection):
    source, service, request = empty_period(selection)
    assert source["tasks"] == []
    result = compose_analysis_report(service, object(), request)
    assert result["status"] == "succeeded"
    assert result["partial_analysis"] is True
    assert "2026-07-01至2026-09-30" in result["report"]["summary"]
    assert "没有查到记录" in result["report"]["summary"]
    assert service.execution.data_source.execute_readonly.call_count == 1
    service.tasks.get_task_result.assert_not_called()


def test_unexecuted_period_does_not_gain_empty_result_proof():
    source, service, request = empty_period(deadline=0)
    assert not source.get("empty_coverages")
    result = compose_analysis_report(service, object(), request)
    assert result["partial_analysis"] and result["rows"] == []
    assert "执行时间预算已用尽" in result["public_answer"]
    assert "预算" in result["report"]["summary"]
    assert "实际数据日期：尚未核实" in result["report"]["presentation"]["scope"]
    assert "暂无数据" not in result["public_answer"]
    assert "没有查到记录" not in result["public_answer"]
    service.execution.data_source.execute_readonly.assert_not_called()
    service.tasks.get_task_result.assert_not_called()


def test_empty_period_uses_the_existing_authorized_source_read():
    _, service, request = empty_period()
    service.authorized_evidence = Mock(side_effect=ApplicationError(
        "ANALYSIS_FORBIDDEN", "无权读取分析范围。", status_code=403))
    with pytest.raises(ApplicationError) as caught:
        compose_analysis_report(service, object(), request)
    assert caught.value.status_code == 403
    assert service.execution.data_source.execute_readonly.call_count == 1


def test_empty_snapshot_does_not_requery_or_replace_itself_with_later_records():
    _, service, request = empty_period()
    service.execution.data_source.execute_readonly.return_value.rows = [{
        "scope": "any", "org_code": "", "metric_code": "", "date_count": 1,
        "earliest": "2026-08-27", "latest": "2026-08-27", "stat_date": "2026-08-27",
    }]
    result = compose_analysis_report(service, object(), request)
    assert "没有查到记录" in result["report"]["summary"]
    assert service.execution.data_source.execute_readonly.call_count == 1


def test_coverage_proof_cannot_expand_source_scope():
    source, service, request = empty_period()
    proof = deepcopy(source["empty_coverages"])
    proof[0]["request"]["org_codes"] = ["O2"]
    source["empty_coverages"] = proof
    with pytest.raises(ApplicationError) as caught:
        compose_analysis_report(service, object(), request)
    assert caught.value.code == "ANALYSIS_REPORT_EMPTY_UNCONFIRMED"
    assert service.execution.data_source.execute_readonly.call_count == 1


def test_monthly_connection_failure_bounds_queries_and_reports_unknown_months(monkeypatch):
    from ask_metric.application import analysis_execution as execution

    calls = []

    def disconnected(spec, *_args):
        calls.append(spec.start.month)
        raise ConnectionError

    monkeypatch.setattr(execution, "execute_availability", disconnected)
    source, reporting, request = empty_period("available_in_range")
    summary = compose_analysis_report(reporting, object(), request)["report"]["summary"]
    assert calls == [7, 8]
    assert "缺少月份" not in summary
    assert "未" in summary and "2026-09" in summary
    assert not source["empty_coverages"]


def test_one_unavailable_month_allows_independent_month_checks(monkeypatch):
    from ask_metric.application import analysis_execution as execution

    checked = []

    def coverage(spec, *_args):
        checked.append(spec.start.month)
        if spec.start.month == 7:
            raise TimeoutError
        return {"groups": [{"latest": None, "dates": [], "date_count": 0}],
                "request": spec.model_dump(mode="json")}

    monkeypatch.setattr(execution, "execute_availability", coverage)
    source, _, _ = empty_period("available_in_range")
    assert {8, 9} <= set(checked)
    assert [g for g in source["gaps"] if "缺少月份" in g] == [
        "各项存款余额当日数缺少月份：2026-08、2026-09；未补零或插值。"
    ]


@pytest.mark.parametrize("mode", ["planned", "inquiry"])
def test_deadline_expiry_during_monthly_coverage_respects_execution_mode(monkeypatch, mode):
    from ask_metric.application import analysis_execution as execution

    now = [0]

    def coverage(spec, *_args):
        now[0] = 10
        return {"groups": [{"latest": None, "dates": [], "date_count": 0}],
                "request": spec.model_dump(mode="json")}

    monkeypatch.setattr(execution.time, "monotonic", lambda: now[0])
    monkeypatch.setattr(execution, "execute_availability", coverage)
    if mode == "planned":
        with pytest.raises(TimeoutError):
            empty_period("available_in_range", mode=mode, deadline=5)
        return
    source, _, _ = empty_period("available_in_range", mode=mode, deadline=5)
    assert source["complete"] is False
    assert source["empty_coverages"][0]["request"]["start"] == "2026-07-01"
    assert any("预算" in gap for gap in source["gaps"])
    assert not any("缺少月份" in gap and "2026-08" in gap for gap in source["gaps"])


def test_single_month_still_recovers_from_a_transient_timeout(monkeypatch):
    from ask_metric.application import analysis_execution as execution

    calls = []

    def recover(spec, *_args):
        calls.append(spec.end)
        if len(calls) == 1:
            raise TimeoutError
        return {"groups": [{"latest": None, "dates": [], "date_count": 0}],
                "request": spec.model_dump(mode="json")}

    monkeypatch.setattr(execution, "execute_availability", recover)
    source, _, _ = empty_period("available_in_range", end="2026-07-31")
    assert len(calls) == 2
    assert source["empty_coverages"] and not source.get("inquiry_issues")


def test_common_empty_coverage_does_not_claim_each_indicator_has_no_records():
    source, service, request = empty_period()
    proof = source["empty_coverages"][0]
    source["date_selection"] = "latest_common"
    source["requested_start"] = source["requested_end"] = None
    proof["scope"] = "common"
    proof["request"].update(match="all", start=None)
    result = compose_analysis_report(service, object(), request)
    assert "共同统计日" in result["report"]["summary"]
    assert "没有查到记录" not in result["report"]["summary"]


def test_empty_earlier_intersection_does_not_deny_a_later_common_record():
    source, service, request = empty_period()
    source["date_selection"] = "latest_common"
    source["requested_start"] = source["requested_end"] = None
    proof = source["empty_coverages"][0]
    proof["scope"] = "common"
    proof["request"].update(match="all", start=None, end="2026-08-26")
    later = deepcopy(proof)
    later.update(date_count=1, earliest="2026-08-27", latest="2026-08-27", dates=["2026-08-27"])
    later["request"]["end"] = "2026-08-31"
    source["coverage_checks"] = [later, proof]
    result = compose_analysis_report(service, object(), request)
    assert "有共同记录" in result["report"]["summary"]
    assert "有效数值" in result["report"]["summary"]


def test_empty_dates_group_only_verified_like_scopes_and_report_the_second_search():
    from ask_metric.application.analysis_report_coverage import empty_inquiry_narrative

    source, service, _ = empty_period()
    original = source["empty_coverages"][0]
    # 同机构的分批结果有不同时间范围。另查日期只覆盖其中一部分。
    template = source["metric_descriptors"][0]
    labels = {f"f{i}": f"观察项{i}" for i in range(12)}
    source["metric_descriptors"] = [
        {**template, "code": key, "name": name} for key, name in labels.items()
    ]
    source["empty_coverages"] = []
    for key in labels:
        proof = deepcopy(original)
        proof["request"]["metric_codes"] = [key]
        if key == "f11":
            proof["request"]["start"] = "2026-08-01"
        source["empty_coverages"].append(proof)
    probe = deepcopy(original)
    probe["request"].update(start=None, end=None, metric_codes=["f7", "f8"])
    checked = {
        "request": probe["request"], "groups": [probe], "org_count": 1,
        "org_names": source["org_names"], "metric_names": ["观察项7", "观察项8"],
        "metric_count": 2,
    }
    summary = empty_inquiry_narrative(service, object(), [source], [checked])
    assert summary.count("2026-07-01") == 1
    assert "11项" in summary
    assert "2026-08-01" in summary and "观察项11" in summary
    assert "观察项7" in summary and "观察项8" in summary
    assert "全部" in summary
    assert "未接入" not in summary and "未报送" not in summary
    # 错范围的最后一项不能借前面的成功获得缺数结论。
    source["empty_coverages"][-1]["request"]["org_codes"] = ["O2"]
    with pytest.raises(ApplicationError) as caught:
        empty_inquiry_narrative(service, object(), [source], [checked])
    assert caught.value.code == "ANALYSIS_REPORT_EMPTY_UNCONFIRMED"


def test_no_record_does_not_expand_to_other_organizations_or_other_date_bounds():
    from ask_metric.application.analysis_report_coverage import empty_inquiry_narrative

    source, service, _ = empty_period()
    other = deepcopy(source)
    other["org_codes"] = ["O2"]
    other["org_names"] = ["另一机构"]
    other["empty_coverages"][0]["request"]["org_codes"] = ["O2"]
    summary = empty_inquiry_narrative(service, object(), [source, other], [])
    assert source["org_names"][0] in summary and "另一机构" in summary
    assert summary.count("2026-07-01") == 2 and "全部日期" not in summary


def test_empty_full_history_identifies_limits_and_a_way_to_continue_without_loaning_scope():
    from ask_metric.application.analysis_report_coverage import empty_inquiry_narrative

    source, service, _ = empty_period()
    check = source["empty_coverages"][0]
    template = source["metric_descriptors"][0]
    descriptors = [{**template, "code": f"f{i}", "name": f"观察指标{i}"} for i in range(20)]
    source["metric_descriptors"] = descriptors
    check["request"]["metric_codes"] = [item["code"] for item in descriptors]
    probe = deepcopy(check)
    explored = descriptors[:9]
    probe["request"].update(start=None, end=None, metric_codes=[item["code"] for item in explored])
    verified = {
        "request": probe["request"], "groups": [probe], "org_count": 1,
        "org_names": source["org_names"], "metric_names": [item["name"] for item in explored],
        "metric_count": len(explored),
    }
    summary = empty_inquiry_narrative(service, object(), [source], [verified])
    assert "20项" in summary and "9项" in summary
    assert "全部日期" in summary
    assert summary.count("观察指标") < 9
    assert "零" in summary and "核对" in summary
    assert "未接入" not in summary and "未报送" not in summary
    # 有共同日限制时，不能推断单家所有日期都缺数。
    probe["request"]["match"] = "all"
    probe["scope"] = "common"
    actual = empty_inquiry_narrative(service, object(), [source], [verified])
    assert "全部日期" not in actual and "9项" not in actual
