"""空结果兜底必须读取真实原始零行快照；合成回执仅用于隔离测试。"""

from copy import deepcopy
from datetime import date
from types import SimpleNamespace
from unittest.mock import Mock

import pytest
from test_analysis_report_availability import setup_report
from test_analysis_report_claims import evidence

from ask_metric.application.analysis_report import compose_analysis_report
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


@pytest.mark.parametrize(("fallback", "gaps"), [(False, ["机构取数未完成。"]), (True, [])])
def test_unsuccessful_query_cannot_deliver_draft_as_a_verified_empty_result(fallback, gaps):
    source, service, request, _ = empty_delivery()
    source.update(tasks=[{"task_id": "task-1", "status": "failed"}],
                  inquiry_issues=[{"stage": "query", "status": "unfinished"}],
                  gaps=gaps, complete=False)
    request.availability_requests = []
    request.fallback = fallback
    request.concise_incomplete = fallback
    request.summary = "该机构没有任何存款记录。"

    result = compose_analysis_report(service, object(), request)

    assert request.summary not in result["public_answer"]
    assert "未完成" in result["public_answer"]
    if gaps:
        assert gaps[0] in result["public_answer"]
    assert result["data_availability"]["status"] == "unknown"
    assert result["partial_analysis"] is True
    service.tasks.get_task_result.assert_not_called()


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


@pytest.mark.parametrize(
    ("start", "end", "expected"),
    [
        (None, None, "全部已查日期中仅2026-08-27有记录"),
        ("2026-08-01", "2026-08-31", "2026-08-01至2026-08-31仅2026-08-27有记录"),
    ],
)
def test_single_coverage_date_retains_bounds_and_does_not_provide_a_value(start, end, expected):
    _, service, request, _ = empty_delivery()
    spec = request.availability_requests[0]
    spec.start = date.fromisoformat(start) if start else None
    spec.end = date.fromisoformat(end) if end else None
    service.execution.data_source.execute_readonly.return_value.rows[0].update(
        date_count=1, earliest="2026-08-27"
    )
    result = compose_analysis_report(service, object(), request)
    assert expected in result["report"]["summary"]
    assert "不能代替" in result["report"]["summary"]
    assert not result["rows"] and result["analysis_date"] is None


def test_paged_date_coverage_is_not_a_singleton_or_a_valid_value():
    _, service, request, _ = empty_delivery()
    result = compose_analysis_report(service, object(), request)
    summary = result["report"]["summary"]
    assert "仅2026-08-27有记录" not in summary
    assert "2026-08-27" in summary and "不能代替" in summary
    assert not result["rows"] and result["analysis_date"] is None


def test_revocation_when_rechecking_a_paginated_null_snapshot_stops_delivery():
    _, service, request, snapshot = empty_delivery()
    request.availability_requests = []
    snapshot.rows = [{"metric_value": None}]
    snapshot.row_count = 2
    service.tasks.get_task_result.side_effect = [snapshot, PermissionDeniedError()]
    with pytest.raises(ApplicationError) as error:
        compose_analysis_report(service, object(), request)
    assert error.value.code == "ANALYSIS_FORBIDDEN" and error.value.status_code == 403
    assert service.tasks.get_task_result.call_args.kwargs["limit"] == 2


def test_partial_intersection_does_not_authorize_per_institution_empty_claims():
    source, service, request, _ = empty_delivery()
    request.availability_requests = []
    source.update(
        org_codes=["O1", "O2"],
        org_names=["甲行", "乙行"],
        tasks=[],
        empty_coverages=[{
            "request": {
                "dimension": "dates",
                "metric_codes": ["total"],
                "org_codes": ["O1", "O2"],
                "start": "2026-04-01",
                "end": "2026-04-30",
                "match": "at_least_two",
            },
            "scope": "partial",
            "date_count": 0,
            "dates": [],
            "has_more": False,
        }],
    )
    with pytest.raises(ApplicationError) as error:
        compose_analysis_report(service, object(), request)
    assert error.value.code == "ANALYSIS_REPORT_EMPTY_UNCONFIRMED"


def test_full_singleton_supersedes_identical_bounded_reference():
    _, service, request, _ = empty_delivery()
    spec = request.availability_requests[0]
    request.availability_requests.append(
        spec.model_copy(update={"start": date(2026, 1, 1), "end": date(2026, 8, 31)})
    )
    service.execution.data_source.execute_readonly.return_value.rows[0].update(
        date_count=1, earliest="2026-08-27"
    )
    summary = compose_analysis_report(service, object(), request)["report"]["summary"]
    assert summary.count("仅2026-08-27有记录") == 1
    assert "更早" in summary and "全部已查日期" in summary
