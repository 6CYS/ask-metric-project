"""隔离的机构筛选回归，实际阈值和名单另以已有运行回执复核。"""

from copy import deepcopy
from datetime import date
from types import SimpleNamespace
from unittest.mock import Mock

import pytest
from pydantic import ValidationError
from test_inquiry_analysis import request, setup_service

from ask_metric.application.analysis_execution import GeneralAnalysisService
from ask_metric.core.errors import ApplicationError
from ask_metric.domain.analysis_methods import AnalysisStep
from ask_metric.domain.query_execution import QueryExecutionResult

DAY = date(2026, 8, 27)
MONEY = {"metric_ref": "cash", "operator": "gt", "value": "300", "unit": "亿元"}
RISK = {"metric_ref": "rate", "operator": "lt", "value": "1.8", "unit": "%"}
METRICS = {
    "cash": {"code": "M", "name": "正式余额当日数", "base_name": "正式余额",
             "value_basis": "当日数",
             "value_policy": "source_raw_v1", "unit": None},
    "rate": {"code": "R", "name": "质量比率", "source_value_encoding": "ratio",
             "value_policy": "source_raw_v1", "unit": None},
}


def filter_step(criteria):
    return AnalysisStep(id="step", method="filter",
                        metric_refs=list(dict.fromkeys(c["metric_ref"] for c in criteria)),
                        criteria=criteria, answers=["q1"], rationale="按同日事实筛选")


def execute(criteria, values, *, metrics=None, failed=False, truncated=False,
            fact_unit=None, org_codes=None):
    service = GeneralAnalysisService(None, SimpleNamespace(planner=SimpleNamespace(max_limit=100)),
                                     None, secret="test")
    context = {"bindings": metrics or METRICS, "org_codes": org_codes or ["A", "B", "C"],
               "org_names": {"A": "甲行", "B": "乙行", "C": "丙行"}, "today": DAY,
               "state": {},
               "semantics": SimpleNamespace(topic_units={"M": {"元"}}),
               "deadline": float("inf"), "payload": SimpleNamespace(
                   date_selection="exact", dates=None, start=DAY, end=DAY, anchor_date=None)}

    def query(ctx, metric, days):
        facts = [{"fact_id": f"{metric['code']}-{code}-{i}", "metric_code": metric["code"],
                  "org_code": code, "org_name": ctx["org_names"][code], "date": str(DAY),
                  "value": value, "unit": fact_unit or metric.get("unit")}
                 for i, (code, value) in enumerate(values[metric["code"]]) if value is not None]
        return {"facts": facts, "gaps": [], "tasks": [{"task_id": metric["code"],
                "status": "failed" if failed else "succeeded", "truncated": truncated}]}

    service._query = query
    result = service._execute_step(context, filter_step(criteria))
    return [item for item in result["observations"] if item["type"] == "filter"], result["gaps"]


def test_filter_by_currency_and_ratio_produces_one_grounded_intersection():
    values = {"M": [("A", "238179089000"), ("B", "47105395300"), ("C", "14040730300")],
              "R": [("A", "0.0143"), ("B", "0.0189"), ("C", "0.012")]}
    rows, gaps = execute([MONEY, RISK], values)
    assert not gaps
    row, = rows
    assert row["criteria"] == [MONEY, RISK]
    assert row["count"] == 1 and row["matched_org_codes"] == ["A"]
    assert row["covered_org_codes"] == ["A", "B", "C"] and row["missing_org_codes"] == []
    assert set(row["fact_refs"]) == {"M-A-0", "M-B-1", "M-C-2", "R-A-0", "R-B-1", "R-C-2"}
    assert all(text in row["text"] for text in [str(DAY), "300亿元", "1.8%", "甲行"])


@pytest.mark.parametrize(("op", "expected"), [("lt", ["B"]), ("lte", ["A", "B"]),
                                              ("gt", []), ("gte", ["A"])])
def test_filter_strict_boundary_and_missing_are_separate(op, expected):
    rows, gaps = execute([{**RISK, "operator": op}], {"R": [("A", "0.018"), ("B", "0.0179")]})
    assert rows[0]["matched_org_codes"] == expected
    assert rows[0]["count"] == len(expected) and rows[0]["missing_org_codes"] == ["C"]
    assert gaps


@pytest.mark.parametrize("settings", [{"failed": True}, {"truncated": True}])
def test_execution_failures_never_yield_a_count(settings):
    rows, gaps = execute([MONEY], {"M": [("A", "99999999999")]}, **settings)
    assert not rows and gaps


def test_missing_one_metric_is_unknown_and_zero_coverage_never_becomes_zero_matches():
    rows, _ = execute([MONEY, RISK], {"M": [("A", "90000000000")], "R": []})
    assert not rows
    rows, _ = execute([MONEY, RISK], {"M": [("A", "90000000000"), ("B", "90000000000")],
                                     "R": [("B", "0.0143"), ("C", "0.012")]})
    assert rows[0]["covered_org_codes"] == ["B"] and rows[0]["missing_org_codes"] == ["A", "C"]


@pytest.mark.parametrize(("criterion", "overrides"), [
    (RISK, {"source_value_encoding": None}),
    (MONEY, {"code": "UNMAPPED_COUNT", "base_name": "客户数"}),
    (MONEY, {"code": "UNMAPPED_RATE", "value_basis": "同比增幅"}),
    (MONEY, {"source_value_encoding": "percent"}),
    (MONEY, {"value_policy": "catalog_units_v1", "unit": "户"}),
])
def test_unknown_or_incompatible_units_do_not_generate_matches(criterion, overrides):
    metrics = deepcopy(METRICS)
    metric = metrics[criterion["metric_ref"]]
    metric.update(overrides)
    rows, gaps = execute([criterion], {metric["code"]: [("A", "200")]}, metrics=metrics)
    assert not rows and gaps


@pytest.mark.parametrize(("base_source", "difference_metadata", "expected"), [
    ("profit", {}, ["A"]),
    ("foreign", {}, None),
    ("profit", {"source_metric_code": None}, None),
    ("profit", {"value_basis": "较同期增幅"}, None),
    ("profit", {"base_name": "另一个金额"}, None),
    ("profit", {"analysis_hint": {"comparison_role": "rate"}}, None),
])
def test_filter_uses_same_source_amount_basis_for_reported_difference(
    base_source, difference_metadata, expected,
):
    cash = {**METRICS["cash"], "name": "营业利润金额当日数", "base_name": "营业利润金额",
            "source_metric_code": base_source}
    delta = {**cash, "code": "D", "name": "营业利润金额较同期", "value_basis": "较同期",
             "source_metric_code": "profit", **difference_metadata}
    criteria = [{**MONEY, "value": "1"},
                {"metric_ref": "delta", "value": "-1", "unit": "万元", "operator": "lt"}]
    rows, gaps = execute(criteria, {"M": [("A", "100000001"), ("B", "90000000"),
                                          ("C", "100000001")],
                                    "D": [("A", "-10001"), ("B", "-20000"), ("C", "-9999")]},
                         metrics={"cash": cash, "delta": delta})
    if expected is None:
        assert not rows and gaps
    else:
        assert rows and rows[0]["matched_org_codes"] == expected


def test_query_contract_rejects_unbound_or_irrelevant_criteria():
    with pytest.raises(ValidationError):
        AnalysisStep(id="s", method="filter", metric_refs=["cash"], criteria=[RISK],
                     answers=["q"], rationale="测试")
    with pytest.raises(ValidationError):
        AnalysisStep(id="s", method="observe", metric_refs=["cash"], criteria=[MONEY],
                     answers=["q"], rationale="测试")


def test_reencoded_filter_history_requires_query_even_when_source_has_no_valid_facts():
    service = GeneralAnalysisService(None, None, None, secret="test")
    old = {"code": "R", "binding_ref": "rate", "metadata_version": "old"}
    current = {"rate": {**old, "metadata_version": "new"}}
    state = {"result": {"metric_descriptors": [old], "tasks": []},
             "request": {"plan": {"steps": [{"method": "filter", "metric_refs": ["rate"]}]}},
             "completed_steps": {}}
    with pytest.raises(ApplicationError) as caught:
        service._refresh_evidence(Mock(), state, Mock(), current)
    assert caught.value.code == "ANALYSIS_METADATA_CHANGED"


def test_legacy_source_unit_must_agree_with_the_formal_binding():
    metrics = deepcopy(METRICS)
    metrics["cash"].update(value_policy="catalog_units_v1", unit="万元")
    values = {"M": [("A", "3000001"), ("B", "3000000"), ("C", "0")]}
    rows, _ = execute([MONEY], values, metrics=metrics)
    assert rows[0]["matched_org_codes"] == ["A"]
    rows, gaps = execute([MONEY], values, metrics=metrics, fact_unit="亿元")
    assert not rows and gaps


def test_nonmatching_and_conflicting_values_remain_distinct():
    values = {"M": [("A", "50000000000"), ("A", "20000000000"),
                    ("B", "0"), ("C", "40000000000")]}
    rows, gaps = execute([MONEY], values)
    assert rows[0]["covered_org_codes"] == ["B", "C"] and rows[0]["count"] == 1
    assert rows[0]["matched_org_codes"] == ["C"] and rows[0]["missing_org_codes"] == ["A"]
    assert gaps


def test_legacy_methods_serialize_without_new_defaults_and_filter_bounds_can_share_a_metric():
    step = AnalysisStep(id="s", method="observe", metric_refs=["cash"],
                        answers=["q"], rationale="查询")
    assert "criteria" not in step.model_dump()
    rows, _ = execute([MONEY, {**MONEY, "operator": "lt", "value": "400"}],
                      {"M": [("A", "30000000000"), ("B", "35000000000"), ("C", "45000000000")]})
    assert rows[0]["matched_org_codes"] == ["B"]


def test_filter_summary_keeps_comparison_basis_in_the_official_metric_name():
    metrics = deepcopy(METRICS)
    metrics["rate"].update(name="正式存款余额同比增幅", base_name="正式存款余额",
                           value_basis="同比增幅", source_value_encoding="percent")
    rows, _ = execute([{**RISK, "operator": "gt", "value": "10"}], {"R": [("A", "15")]},
                      metrics=metrics)
    assert "正式存款余额同比增幅超过10%" in rows[0]["text"]


def test_count_uses_unique_organizations_even_if_resolved_scope_contains_duplicates():
    rows, _ = execute([MONEY], {"M": [("A", "50000000000"), ("B", "10000000000")]},
                      org_codes=["A", "A", "B"])
    assert rows[0]["count"] == 1
    assert rows[0]["covered_org_codes"] == ["A", "B"]


@pytest.mark.parametrize(("status", "truncated"), [
    ("failed", False), ("succeeded", True), ("succeeded", False),
])
def test_empty_query_classification_preserves_actual_execution_state(status, truncated):
    service, semantics, actor = setup_service()
    service.tasks.submit_question = Mock(return_value=SimpleNamespace(task_id="task-1", version=1))
    service.execution.execute = Mock(return_value=QueryExecutionResult(
        task_id="task-1", status=status, truncated=truncated,
        error_code="QUERY_FAILED" if status == "failed" else None,
        query_shape="basic_query", facts=[]))
    service.execution.planner = SimpleNamespace(max_limit=100)
    service._save = Mock()
    context = {"org_codes": ["A", "B"], "org_names": {"A": "甲行", "B": "乙行"},
               "bindings": METRICS, "today": DAY, "deadline": float("inf"), "actor": actor,
               "run_id": "run-1", "lease": "lease", "semantics": semantics,
               "state": {"query_results": {}, "query_count": 0},
               "payload": request(semantics, date_selection="exact", start=DAY, end=DAY)}
    result = service._execute_step(context, filter_step([MONEY]))
    assert not [row for row in result["observations"] if row["type"] == "filter"]
    normal_empty = status == "succeeded" and not truncated
    assert any("2家机构未取得有效值" in gap for gap in result["gaps"]) == normal_empty
    assert any("没有可用数据" in gap for gap in result["gaps"]) == normal_empty
    if truncated:
        assert any("达到行数上限" in gap for gap in result["gaps"])
    elif status == "failed":
        assert any("QUERY_FAILED" in gap for gap in result["gaps"])

@pytest.mark.parametrize("method", ["filter", "observe"])
def test_incomplete_org_batch_retains_rows_and_never_issues_a_partial_count(method):
    days = [date(2026, 8, 26), DAY]
    service = GeneralAnalysisService(
        None, SimpleNamespace(planner=SimpleNamespace(max_limit=2)), None, secret="test")
    context = {"bindings": METRICS, "org_codes": ["A", "B", "C"], "state": {},
               "semantics": SimpleNamespace(topic_units={"M": {"元"}}),
               "org_names": {"A": "甲行", "B": "乙行", "C": "丙行"}, "today": DAY,
               "deadline": float("inf"), "payload": SimpleNamespace(
                   date_selection="exact", dates=days, start=days[0], end=DAY, anchor_date=None)}
    calls = []

    def query(ctx, metric, dates):
        codes = ctx["org_codes"]
        calls.append((list(codes), dates))
        truncated = dates == days[:1] and "C" in codes
        delivered_codes = codes[:2] if truncated else codes
        facts = [{"fact_id": f"{day}/{code}", "metric_code": metric["code"], "org_code": code,
                  "org_name": ctx["org_names"][code], "date": str(day), "value": "40000000000",
                  "unit": None} for day in dates for code in delivered_codes]
        return {"facts": facts, "gaps": ["本批数据未查完。"] if truncated else [],
                "tasks": [{"task_id": f"{dates}/{codes}", "status": "succeeded",
                           "truncated": truncated}]}

    service._query = query
    step = (filter_step([MONEY]) if method == "filter" else AnalysisStep(
        id="step", method="observe", metric_refs=["cash"], answers=["q1"], rationale="查询"))
    result = service._execute_step(context, step)
    filters = [obs for obs in result["observations"] if obs["type"] == "filter"]
    first_day = [row for row in result["facts"] if row["date"] == str(days[0])]
    assert "本批数据未查完。" in result["gaps"]
    assert result["inquiry_issues"] == [
        {"stage": "query", "status": "unfinished", "metric_code": "M", "dates": [str(days[0])]},
    ]
    if method == "filter":
        assert calls == [(codes, [day]) for day in days for codes in [["A", "B"], ["C"]]]
        assert len(filters) == 1 and filters[0]["date"] == str(DAY)
        assert filters[0]["matched_org_codes"] == ["A", "B", "C"]
        assert {row["org_code"] for row in first_day} == {"A", "B", "C"}
    else:
        assert calls == [(["A", "B", "C"], [day]) for day in days]
        assert {row["org_code"] for row in first_day} == {"A", "B"}


@pytest.mark.parametrize("invalid", ["scope", "binding"])
def test_filter_with_partial_scope_or_binding_retains_facts_without_issuing_count(invalid):
    service, semantics, _ = setup_service()
    service.execution.planner = SimpleNamespace(max_limit=100)
    state = {"scope_gap": "有机构未确认。"} if invalid == "scope" else {}
    bindings = {"cash": METRICS["cash"]} if invalid == "binding" else METRICS
    context = {"bindings": bindings, "org_codes": ["A"], "org_names": {"A": "甲行"},
               "state": state, "semantics": semantics, "today": DAY, "deadline": float("inf"),
               "payload": request(semantics, date_selection="exact", start=DAY, end=DAY)}

    def query(_ctx, metric, _days):
        return {"facts": [{"fact_id": metric["code"], "org_code": "A", "org_name": "甲行",
                           "metric_code": metric["code"], "date": str(DAY), "unit": None,
                           "value": "40000000000" if metric["code"] == "M" else "0.01"}],
                "gaps": [],
                "tasks": [{"task_id": "task", "status": "succeeded", "truncated": False}]}

    service._query = query
    result = service._execute_step(context, filter_step([MONEY, RISK]))
    assert result["facts"] and result["gaps"]
    assert not any(row["type"] == "filter" for row in result["observations"])


@pytest.mark.parametrize(("metric", "expected"), [
    ({"code": "ORG_VRS_DEPT_BAL_CMPRLATMO", "name": "各项存款余额较上月",
      "value_basis": "较上月"}, True),
    ({"code": "ORG_NETPRFT_AMT", "name": "净利润金额当日数", "value_basis": "当日数"}, True),
    ({"code": "unregistered", "name": "未核准余额", "value_basis": "当日数"}, False),
    ({"code": "ORG_NETPRFT_AMT", "name": "其他当日数", "value_basis": "当日数"}, False),
])
def test_filter_uses_formal_code_and_unit_for_raw_currency(metric, expected):
    metrics = {"cash": {**metric, "unit": None, "value_policy": "source_raw_v1"}}
    observations, gaps = execute([MONEY], {metric["code"]: [("A", "30000000001")]},
                                 metrics=metrics, org_codes=["A"])
    if expected:
        assert not gaps and observations[0]["matched_org_codes"] == ["A"]
        assert observations[0]["source_units"] == {"cash": "元"}
    else:
        assert gaps and not observations


@pytest.mark.parametrize(("options", "declared_unit", "expected"), [
    ({"万元", "亿元"}, None, False),
    ({"元", "万元"}, None, False),
    ({"元"}, None, True),
    ({"元"}, "%", False),
    ({"%"}, "元", False),
    ({"元", "万元"}, "元", True),
])
def test_raw_filter_amount_requires_a_declared_yuan_scale(options, declared_unit, expected):
    service = GeneralAnalysisService(None, None, None, secret="test", filter_registry=lambda: {
        "metrics": {"x": {"code": "M", "key": "x", "name": "正式指标", "unit": declared_unit,
                          "change": "value"}} if declared_unit else {},
    })
    metric = {"code": "M", "name": "正式指标", "value_policy": "source_raw_v1"}
    context = {"bindings": {"cash": metric},
               "semantics": SimpleNamespace(topic_units={"M": options}),
               "state": {}}
    assert bool(service._filter_units(filter_step([MONEY]), context)) == expected


def test_database_filter_units_do_not_load_file_values(monkeypatch):
    from ask_metric.api.configuration import filter_registry_document

    repo = Mock()
    repo.read.side_effect = ApplicationError("CONFIG_NOT_INITIALIZED", "尚未初始化",
                                            status_code=503)
    fake_request = SimpleNamespace(app=SimpleNamespace(state=SimpleNamespace(
        settings=SimpleNamespace(business_configuration_storage="database"),
        shared_configuration_repository=repo,
    )))
    monkeypatch.setattr("ask_metric.application.analysis_filter.file_filter_registry",
                        Mock(side_effect=AssertionError("数据库模式越过当前来源读取了文件")))
    assert filter_registry_document(fake_request) == {}
    repo.read.side_effect = None
    repo.read.return_value.document.return_value = {"metrics": {}}
    assert filter_registry_document(fake_request) == {"metrics": {}}
    repo.read.return_value.document.side_effect = ValueError("invalid config")
    assert filter_registry_document(fake_request) == {}


def test_raw_filter_reads_units_once_and_only_for_money():
    registry = Mock(return_value={"metrics": {}})
    service = GeneralAnalysisService(None, None, None, secret="test", filter_registry=registry)
    context = {"bindings": METRICS, "semantics": SimpleNamespace(topic_units={"M": {"元"}}),
               "state": {}}
    assert service._filter_units(filter_step([RISK]), context) == {}
    registry.assert_not_called()
    assert service._filter_units(filter_step([MONEY]), context) == {"cash": "元"}
    assert service._filter_units(filter_step([MONEY, RISK]), context) == {"cash": "元"}
    registry.assert_called_once()
