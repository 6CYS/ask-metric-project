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
                   organization_alignment=None, date_selection="exact", dates=None, start=DAY, end=DAY, anchor_date=None)}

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
                   organization_alignment=None, date_selection="exact", dates=days, start=days[0], end=DAY, anchor_date=None)}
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


def ranked_source(*, rank_status="succeeded", truncated=False, rank_limit=3, use_members=True,
                  sign_difference=False):
    service, semantics, actor = setup_service()
    service.execution.planner = SimpleNamespace(max_limit=100)
    metrics = deepcopy(METRICS)
    criterion = {**RISK, "operator": "gt", "value": "0"}
    if sign_difference:
        metrics["rate"].update(name="正式余额较同期", base_name="正式余额", value_basis="较同期",
                               source_metric_code="M", source_amount_base_code="M",
                               source_value_encoding=None)
        criterion.update(unit="原值", basis="sign")
    steps = [
        {"id": "rank", "method": "ranking", "metric_refs": ["cash"], "position": "top",
         "top_n": rank_limit, "answers": ["q1"], "rationale": "按余额降序取榜单"},
        {**filter_step([criterion]).model_dump(),
         "depends_on": ["rank"], **({"ranking_scope_step": "rank"} if use_members else {})},
    ]
    payload = request(semantics, date_selection="exact", start=DAY, end=DAY,
                      plan={"objective": "榜内正增长", "scope_notice": "机构集合",
                            "requirements": [{"id": "q1", "question": "榜内正增长"}],
                            "steps": steps})
    values = {"M": {"A": "100.004", "B": "100.003", "C": "100.003", "D": "10"},
              "R": {"A": "-0.02", "B": "0.3", "C": "0.2", "D": "0.99"}}
    context = {"state": {"completed_steps": {}, "query_count": 0}, "payload": payload,
               "bindings": {ref: {**metric, "binding_ref": ref, "limitations": [],
                                   "metadata_version": "v1"} for ref, metric in metrics.items()},
               "org_codes": ["D", "C", "B", "A"], "org_names": dict.fromkeys("ABCD", "同名行"),
               "today": DAY, "deadline": float("inf"), "run_id": "analysis:rank-filter",
               "semantics": SimpleNamespace(comparison_candidates=lambda _: [])}
    calls = []

    def query(ctx, metric, days):
        code, orgs = metric["code"], ctx["org_codes"]
        calls.append((code, list(orgs), days))
        return {"facts": [{"fact_id": f"{code}-{org}", "metric_code": code, "org_code": org,
                           "org_name": ctx["org_names"][org], "date": str(DAY),
                           "value": values[code][org], "unit": None} for org in orgs],
                "tasks": [{"task_id": code, "status": rank_status if code == "M" else "succeeded",
                           "truncated": code == "M" and truncated,
                           "request": {"metric_codes": [code], "org_codes": list(orgs),
                                       "time": {"start": str(DAY), "end": str(DAY)}}}],
                "gaps": []}

    service._query = query
    for step in payload.plan.steps:
        context["state"]["completed_steps"][step.id] = service._execute_step(context, step)
    return service, actor, calls, service._finish(context)


def test_dependent_filter_queries_only_issued_rank_members_and_reports_original_places():
    from ask_metric.application.analysis_filter_report import companion_refs, filter_narrative

    _, _, calls, source = ranked_source()
    assert calls[1] == ("R", ["A", "B", "C"], [DAY])
    filtered, = (o for o in source["observations"] if o["type"] == "filter")
    assert filtered["matched_org_codes"] == ["B", "C"]
    assert filtered["ranking_step_id"] == "rank"
    assert set(filtered["fact_refs"]) == {"M-A", "M-B", "M-C", "M-D", "R-A", "R-B", "R-C"}
    paragraphs, rows = filter_narrative(source, {})
    assert "排名" in paragraphs[-1]["text"] and "正式余额当日数" in paragraphs[-1]["text"]
    assert [r["org_code"] for r in rows if r["metric_code"] == "M"] == ["B", "C"]
    assert {r["org_code"] for r in rows} == {"B", "C"}
    assert not any(companion_refs(source))
    assert "| 2 |" in paragraphs[-1]["text"] and "| 3 |" in paragraphs[-1]["text"]


@pytest.mark.parametrize("status,truncated", [("failed", False), ("succeeded", True)])
def test_dependent_filter_never_expands_an_unverified_ranking(status, truncated):
    _, _, calls, source = ranked_source(rank_status=status, truncated=truncated)
    assert [c[0] for c in calls] == ["M"]
    assert not any(o["type"] in {"ranking", "filter"} for o in source["observations"])
    assert source["gaps"]


def test_rank_counts_use_raw_comparison_values_and_recheck_historical_tasks():
    service, actor, _, source = ranked_source(rank_limit=2)
    counts = ("higher_count", "lower_count", "equal_count")
    for items in (source["observations"], source["evidence_items"]):
        row, = (item for item in items if item.get("org_code") == "B" and
                (item.get("type") == "ranking" or item.get("judgment_kind") == "ranking"))
        assert tuple(row[k] for k in counts) == (1, 1, 2)
    for item in source["observations"] + source["evidence_items"]:
        for key in counts:
            item.pop(key, None)
    del service.authorized_evidence
    service._read_run = Mock(return_value={"status": "completed", "result": source})
    service.semantics.return_value = SimpleNamespace(refresh_snapshot_descriptor=lambda m: m)
    service.tasks.get_task = Mock()
    reread = service.authorized_evidence(actor, source["run_ref"])
    peer = next(o for o in reread["observations"]
                if o["type"] == "ranking" and o["org_code"] == "B")
    assert tuple(peer[k] for k in counts) == (1, 1, 2)
    assert {call.args[0] for call in service.tasks.get_task.call_args_list} == {"M", "R"}
    service.tasks.get_task.side_effect = ApplicationError(
        "ANALYSIS_FORBIDDEN", "权限变更", status_code=403
    )
    with pytest.raises(ApplicationError, match="权限变更"):
        service.authorized_evidence(actor, source["run_ref"])


def test_ordering_dependency_preserves_independent_filter_scope_and_legacy_plan():
    from ask_metric.application.analysis_filter_report import companion_refs

    _, _, calls, source = ranked_source(use_members=False)
    assert calls[1][1] == ["D", "C", "B", "A"]
    filtered, = (o for o in source["observations"] if o["type"] == "filter")
    assert filtered["matched_org_codes"] == ["D", "C", "B"]
    assert "ranking_scope_step" not in source["plan"]["steps"][1]
    assert companion_refs(source)[1]


def test_report_displays_strict_counts_only_for_verified_rank_member():
    from test_analysis_report_claims import report
    from test_analysis_report_tables import ranking_source

    source = ranking_source()
    for row in [*source["observations"], *source["evidence_items"]]:
        if row["ref"] == "rank-1":
            row.update(higher_count=1, lower_count=0, equal_count=1)
    dest = report("严格高于本行{{rank-1|higher_count}}家、低于{{rank-1|lower_count}}、"
                  "同值{{rank-1|equal_count}}。", source=source)
    assert "严格高于本行1家、低于0家、同值1家。" in dest["public_answer"]
    body = "| 基准 | 严格高于 |\n|---|---|\n| 甲行 | {{rank-1|higher_count}} |"
    assert "| 甲行 | 1家 |" in report(body, source=source)["public_answer"]
    for wrong in ("rank-2", "total_mom"):
        with pytest.raises(ApplicationError) as exc:
            report("比本行高{{" + wrong + "|higher_count}}。", source=source)
        assert exc.value.code == "ANALYSIS_REPORT_NUMBER"


@pytest.mark.parametrize("metric,operator,expected", [
    ({"value_basis": "较同期", "base_name": "正式余额", "source_metric_code": "source",
      "source_amount_base_code": "base"}, "gt", ["C"]),
    ({"value_basis": "较同期增幅", "source_value_encoding": "ratio",
      "analysis_hint": {"comparison": "yoy", "comparison_role": "rate"}}, "lt", ["A"]),
    ({"value_basis": "当日数", "source_value_encoding": "ratio"}, "gt", None),
    ({"value_basis": "较同期增幅",
      "analysis_hint": {"comparison": "yoy", "comparison_role": "rate"}}, "gt", None),
    ({"value_basis": "较同期", "source_metric_code": "foreign", "base_name": "未知差额"},
     "gt", None),
])
def test_sign_filter_requires_formal_change_identity_and_never_needs_a_currency_scale(
    metric, operator, expected,
):
    descriptor = {"code": "UNKNOWN_UNIT", "name": "正式指标", "unit": None,
                  "value_policy": "source_raw_v1", **metric}
    criterion = {"metric_ref": "delta", "operator": operator, "value": "0",
                 "unit": "原值", "basis": "sign"}
    values = {"UNKNOWN_UNIT": [("A", "-0.0001"), ("B", "0"), ("C", "0.0001")]}
    rows, gaps = execute([criterion], values, metrics={"delta": descriptor})
    if expected is None:
        assert not rows and gaps
    else:
        assert rows[0]["matched_org_codes"] == expected and not gaps
        assert rows[0]["criteria"] == [criterion] and "0原值" not in rows[0]["text"]


@pytest.mark.parametrize("change", [{"value": "1"}, {"unit": "万元"}, {"operator": "gte"}])
def test_sign_filter_cannot_bypass_an_explicit_quantity_or_nonstrict_bound(change):
    with pytest.raises(ValidationError):
        filter_step([{"metric_ref": "delta", "operator": "gt", "value": "0",
                      "unit": "原值", "basis": "sign", **change}])


def test_signed_change_filter_reports_original_difference_without_inventing_a_currency_unit():
    from test_analysis_report_claims import report

    from ask_metric.application.analysis_filter import source_threshold
    from ask_metric.domain.analysis_methods import FilterCriterion

    _, _, _, source = ranked_source(sign_difference=True)
    source["run_ref"] = "run-1"
    result = report("", source=source, fallback=True)
    assert "正式余额较同期为正" in result["report"]["summary"]
    assert "正式余额较同期（原值）" in result["report"]["summary"]
    assert "| 0.3 |" in result["report"]["summary"] and "0.3元" not in result["report"]["summary"]
    metric = next(m for m in source["metric_descriptors"] if m["code"] == "R")
    assert source_threshold(FilterCriterion(metric_ref="rate", operator="gt", value="0", unit="元"),
                            metric) is None


@pytest.mark.parametrize("parent_change,child_change", [
    ({}, {"depends_on": []}),
    ({"method": "observe"}, {}),
    ({"metric_refs": ["cash", "other"]}, {}),
    ({}, {"ranking_scope_step": "missing"}),
])
def test_rank_scope_only_accepts_a_preceding_single_metric_ranking(parent_change, child_change):
    from ask_metric.domain.analysis_methods import AnalysisPlan

    _, _, _, source = ranked_source()
    plan = source["plan"]
    plan["steps"][0].update(parent_change)
    plan["steps"][1].update(child_change)
    with pytest.raises(ValidationError):
        AnalysisPlan.model_validate(plan)


def test_historical_counts_require_complete_untruncated_scope_and_all_comparison_facts():
    from ask_metric.application.analysis_execution import _with_ranking_counts

    _, _, _, source = ranked_source()
    for row in source["observations"] + source["evidence_items"]:
        for key in ("higher_count", "lower_count", "equal_count"):
            row.pop(key, None)
    for partial in ("incomplete", "truncated", "missing_peer"):
        damaged = deepcopy(source)
        if partial == "incomplete":
            damaged["tasks"][0]["request"]["org_codes"] = ["A", "B"]
        elif partial == "truncated":
            damaged["tasks"][0]["truncated"] = True
        else:
            damaged["evidence_items"] = [
                a for a in damaged["evidence_items"] if a.get("fact_id") != "M-D"
            ]
        result = _with_ranking_counts(damaged)
        assert not any("higher_count" in o for o in result["observations"])
