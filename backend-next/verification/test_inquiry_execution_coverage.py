"""执行回执透传覆盖范围与查询完整性，不把隔离夹具用作业务验收数据。"""

from copy import deepcopy
from datetime import date, timedelta
from types import SimpleNamespace
from unittest.mock import Mock

import pytest
from test_inquiry_analysis import request, setup_service

from ask_metric.domain.query_execution import QueryExecutionResult


def metric_plan(semantics, question, scope_notice, **step):
    reference = semantics.search("m1")["items"][0]["binding_ref"]
    return {
        "objective": question, "scope_notice": scope_notice,
        "requirements": [{"id": "q1", "question": question}],
        "steps": [{"id": "s1", "metric_refs": [reference], "answers": ["q1"],
                   "rationale": "按指定范围读取测试余额", **step}],
    }


def finish_coverage(coverage, tasks=None, gaps=None, orgs=None, *, question=None):
    service, semantics, _ = setup_service()
    orgs = orgs or ["A"]
    target = {"org_codes": orgs}
    if question is not None:
        target = {
            "organization_scope": {"kind": "authorized_cohort", "cohort": "rural_commercial_banks"},
            "org_codes": [], "calculation_context": {"scope_id": "turn", "user_question": question},
            "plan": metric_plan(semantics, question, "授权农商行", method="ranking", top_n=1),
        }
    payload = request(semantics, date_selection="available_in_range",
                      start="2026-01-01", end="2026-10-26", **target)
    metric = {"code": "m1", "name": "测试余额", "limitations": []}
    state = {"coverage": coverage, "query_count": len(tasks or []), "completed_steps": {
        "s1": {"step_id": "s1", "answers": ["q1"], "facts": [], "calculations": [],
               "observations": [], "tasks": tasks or [], "gaps": gaps or []},
    }}
    before = deepcopy(state)
    result = service._finish({
        "state": state, "payload": payload, "run_id": "analysis:coverage-test",
        "bindings": {"test-binding": metric}, "org_codes": orgs,
        "org_names": {"A": "甲行", "B": "乙行"}, "today": date(2026, 10, 26),
        "semantics": SimpleNamespace(comparison_candidates=lambda _metrics: []),
    })
    assert state == before
    return result


def coverage_check(*, has_more=False, orgs=None):
    return {
        "scope": "any", "date_count": 2 if has_more else 1,
        "earliest": "2026-08-01" if has_more else "2026-08-27", "latest": "2026-08-27",
        "dates": ["2026-08-27"], "has_more": has_more,
        "request": {"dimension": "dates", "metric_codes": ["m1"],
                    "org_codes": orgs or ["A"], "match": "any", "start": "2026-08-01",
                    "end": "2026-08-31", "page": 1, "page_size": 1},
    }


@pytest.mark.parametrize("has_more", [False, True])
def test_nonempty_coverage_retains_single_point_or_unread_dates(has_more):
    check = coverage_check(has_more=has_more)
    result = finish_coverage({"check": {**check, "private_internal": "not-public"}})
    assert result["coverage_checks"] == [check]
    assert result["empty_coverages"] == []
    assert result["date_selection"] == "available_in_range"
    assert (result["requested_start"], result["requested_end"]) == ("2026-01-01", "2026-10-26")


def test_multi_organization_any_coverage_is_not_split_into_individual_proofs():
    check = coverage_check(orgs=["A", "B"])
    assert finish_coverage({"check": check}, orgs=["A", "B"])["coverage_checks"] == [check]


def test_ranking_limit_does_not_change_authorized_scope_evidence():
    result = finish_coverage({}, orgs=["A", "B"], question="列出余额最高的1家银行")
    equivalent = finish_coverage({}, orgs=["A", "B"], question="按余额列出第一名")
    assert result["org_codes"] == equivalent["org_codes"] == ["A", "B"]
    assert result["defaults_applied"] == equivalent["defaults_applied"] == []
    assert result["evidence_items"] == equivalent["evidence_items"]


def test_paged_coverage_preserves_collected_dates_and_budget_gap():
    check = coverage_check(has_more=True)
    check.update(date_count=2001, dates=["2026-08-01", "2026-08-27"],
                 gaps=["区间记录的覆盖检查达到分页预算，仅分析已取得的日期。"])
    check["request"].update(page=40, page_size=50)
    assert finish_coverage({"check": check})["coverage_checks"] == [check]


def test_unexecuted_or_old_state_does_not_acquire_coverage_proof():
    assert "coverage_checks" not in finish_coverage({})
    assert "coverage_checks" not in finish_coverage({"unexecuted": {"gaps": ["时间预算已用尽"]}})


@pytest.mark.parametrize("date_count, batch_sizes", [(31, [31]), (32, [31, 1])])
def test_planned_exact_dates_reach_basic_queries_with_original_target(date_count, batch_sizes):
    service, semantics, actor = setup_service()
    days = [date(2026, 1, 1) + timedelta(days=2 * index) for index in range(date_count)]
    question = "按指定日期逐日查询甲行的测试余额"
    payload = request(
        semantics, execution_mode="planned", date_selection="exact", dates=days,
        start=days[0], end=days[-1], org_codes=["A"],
        calculation_context={"scope_id": "turn", "user_question": question},
        plan=metric_plan(semantics, question, "甲行", method="observe"),
    )
    service._claim.return_value = ("analysis:batch-test", "lease", {
        "completed_steps": {}, "query_results": {}, "query_count": 0,
    })
    service._save = Mock()
    service.execution.planner = SimpleNamespace(max_limit=100)
    service.tasks.submit_question = Mock(side_effect=lambda command: SimpleNamespace(
        task_id=command.idempotency_key, version=1,
    ))
    service.execution.execute = Mock(side_effect=lambda command: QueryExecutionResult(
        task_id=command.task_id, status="succeeded", query_shape="basic_query",
    ))

    evidence = service.execute(payload, actor, "batch-test")

    commands = [call.args[0] for call in service.tasks.submit_question.call_args_list]
    assert len(commands) == len(batch_sizes)
    assert evidence["plan"] == payload.plan.model_dump()
    assert (evidence["requested_start"], evidence["requested_end"]) == (str(days[0]), str(days[-1]))
    assert [task["request"] for task in evidence["tasks"]] == [
        command.basic_query.model_dump(mode="json") for command in commands
    ]
    offset = 0
    for command, size in zip(commands, batch_sizes, strict=True):
        expected = days[offset:offset + size]
        query = command.basic_query
        assert (command.request.text, command.request.conversation_id) == (question, "c1")
        assert (query.org_codes, query.metric_codes, query.selection) == (["A"], ["m1"], "exact")
        assert (query.time.start, query.time.end) == (expected[0], expected[-1])
        assert query.time.dates == (expected if size > 1 else None)
        offset += size
    assert offset == len(days)


@pytest.mark.parametrize("status,truncated,error_code", [
    ("succeeded", False, None),
    ("succeeded", True, None),
    ("failed", False, "QUERY_FAILED"),
])
def test_query_and_final_evidence_keep_original_request_and_execution_state(
    status, truncated, error_code,
):
    service, semantics, actor = setup_service()
    service.tasks.submit_question = Mock(return_value=SimpleNamespace(task_id="task-1", version=1))
    service.execution.execute = Mock(return_value=QueryExecutionResult(
        task_id="task-1", status=status, truncated=truncated, error_code=error_code,
        query_shape="basic_query", facts=[],
    ))
    service._save = Mock()
    context = {"org_codes": ["A"], "state": {"query_results": {}, "query_count": 0},
               "run_id": "run-1", "lease": "lease-1", "deadline": float("inf"),
               "payload": request(semantics), "actor": actor}
    result = service._query(context, {"code": "m1", "name": "测试余额"}, [date(2026, 8, 27)])
    task = result["tasks"][0]
    assert (task["status"], task["truncated"], task["error_code"]) == (
        status, truncated, error_code,
    )
    assert task["request"]["metric_codes"] == ["m1"]
    assert task["request"]["org_codes"] == ["A"]
    assert task["request"]["time"] == {
        "start": "2026-08-27", "end": "2026-08-27", "dates": None,
    }
    assert task["request"]["selection"] == "exact"
    assert finish_coverage({}, result["tasks"], result["gaps"])["tasks"] == [task]
    assert service._query(context, {"code": "m1", "name": "测试余额"},
                          [date(2026, 8, 27)]) == result
    service.execution.execute.assert_called_once()


def test_query_budget_exhaustion_does_not_create_successful_task():
    service, semantics, actor = setup_service()
    service.execution.execute = Mock()
    context = {"org_codes": ["A"], "state": {"query_results": {}, "query_count": 40},
               "payload": request(semantics), "actor": actor, "deadline": float("inf")}
    result = service._query(context, {"code": "m1", "name": "测试余额"}, [date(2026, 8, 27)])
    evidence = finish_coverage({}, result["tasks"], result["gaps"])
    assert evidence["tasks"] == []
    assert "coverage_checks" not in evidence
    assert evidence["complete"] is False
    service.execution.execute.assert_not_called()


def test_deadline_after_month_checks_keeps_facts_without_requery(monkeypatch):
    from ask_metric.application import analysis_execution as execution

    service, semantics, actor = setup_service()
    service._save = Mock()
    service.execution.planner = SimpleNamespace(dialect="mysql", max_limit=100)
    payload = request(semantics, date_selection="available_in_range", execution_mode="inquiry",
                      start="2026-07-01", end="2026-09-30")
    step = payload.plan.steps[0]
    metric = {"code": "m1", "name": "余额", "unit": "元"}
    context = {"payload": payload, "actor": actor, "run_id": "r", "lease": "l", "deadline": 10,
               "today": date(2026, 10, 26), "org_codes": ["A"], "org_names": {"A": "甲行"},
               "semantics": semantics, "bindings": {step.metric_refs[0]: metric},
               "state": {"coverage": {}, "query_count": 0, "query_results": {}}}
    now = [0]

    def coverage(spec, *_args):
        return {"groups": [{"latest": str(spec.end)}], "request": spec.model_dump(mode="json")}

    query_days = []

    def submit(command):
        day = str(command.basic_query.time.end)
        query_days.append(day)
        return SimpleNamespace(task_id=day, version=1)

    def fetch(command):
        day = command.task_id
        if day == "2026-08-31":
            now[0] = 11
        fact = {"fact_id": day, "org_code": "A", "org_name": "甲行", "metric_code": "m1",
                "date": day, "unit": "元", "value": "12"}
        return QueryExecutionResult(task_id=day, status="succeeded", truncated=False,
                                    query_shape="basic_query", facts=[fact])

    service.tasks.submit_question = submit
    service.execution.execute = fetch
    monkeypatch.setattr(execution, "execute_availability", coverage)
    monkeypatch.setattr(execution.time, "monotonic", lambda: now[0])
    result = service._execute_step(context, step)
    assert query_days == ["2026-07-31", "2026-08-31"]
    assert [f["date"] for f in result["facts"]] == query_days
    assert len(result["tasks"]) == 2
    assert any("2026-09" in gap and "预算" in gap for gap in result["gaps"])


def test_missing_dates_group_only_by_task_institution_metric_and_reason():
    service, semantics, actor = setup_service()
    service.tasks.submit_question = Mock(return_value=SimpleNamespace(task_id="task", version=1))
    service._save = Mock()
    days = [date(2025, 12, 12), date(2026, 1, 12), date(2026, 2, 12), date(2026, 3, 12)]
    service.execution.execute = Mock(return_value=QueryExecutionResult(
        task_id="task", status="succeeded", query_shape="basic_query", row_count=2,
        facts=[{"org_code": "A", "metric_code": "m1", "date": "2026-03-12", "value": "0"}],
        rows=[
            {"org_code": "A", "metric_code": "m1", "stat_date": "2026-02-12", "metric_value": None},
            {"org_code": "A", "metric_code": "m1", "stat_date": "2026-03-12", "metric_value": "0"},
        ],
    ))
    context = {
        "org_codes": ["A", "B"], "org_names": {"A": "甲行", "B": "乙行"},
        "state": {"query_results": {}, "query_count": 0}, "run_id": "run", "lease": "lease",
        "deadline": float("inf"), "payload": request(semantics), "actor": actor,
    }
    result = service._query(context, {"code": "m1", "name": "测试余额"}, days)
    assert result["gaps"] == [
        "甲行的测试余额在2025-12-12、2026-01-12未取得可用数值。",
        "甲行的测试余额在2026-02-12有记录的指标字段为空。",
        "乙行的测试余额在2025-12-12、2026-01-12、2026-02-12、2026-03-12未取得可用数值。",
    ]
    assert len(result["tasks"][0]["data_availability"]["missing"]) == 7
    assert result["facts"][0]["value"] == "0"


@pytest.mark.parametrize("method,ambiguous,expected", [
    ("compare", False, ["rate"]), ("compare", True, []), ("observe", False, []),
    ("ranking", False, ["rate"]),
])
def test_growth_candidates_match_comparison_or_ranking_period(method, ambiguous, expected):
    from test_metric_comparison_bindings import bind, metric

    items = [metric("m1", "当日数"), metric("delta", "较同期"),
             metric("rate", "较同期增幅", unit="%"), metric("other", "较上月增幅", unit="%")]
    if ambiguous:
        items.append(metric("duplicate", "较同期增幅", unit="%"))
    semantics, _ = bind(items, ["m1"])
    service, _, _ = setup_service()
    step = {"method": method, "comparisons": ["yoy"] if method in {"ranking", "compare"} else []}
    plan = metric_plan(semantics, "核对正式变化", "甲行", **step)
    payload = request(semantics, plan=plan, date_selection="exact",
                      start="2026-10-26", end="2026-10-26")
    ref = payload.plan.steps[0].metric_refs[0]
    fact = {
        "fact_id": "one", "binding_ref": ref, "metric_code": "m1", "role": "current",
        "org_code": "A", "org_name": "甲行", "date": "2026-10-26", "value": "100", "unit": "元",
    }
    state = {"query_count": 1, "completed_steps": {
        "s1": {"step_id": "s1", "answers": ["q1"], "facts": [fact], "calculations": [],
               "observations": [], "tasks": [], "gaps": ["没有基期值"]},
    }}
    result = service._finish({
        "state": state, "payload": payload, "run_id": "analysis:partial",
        "bindings": {ref: semantics.resolve(ref)}, "org_codes": ["A"],
        "org_names": {"A": "甲行"}, "today": date(2026, 10, 26), "semantics": semantics,
    })
    assert result["result_completeness"] == "partial"
    assert [semantics.resolve(row["binding_ref"])["code"]
            for row in result["followup_metrics"]] == ["delta", *expected]
    assert {row["metric_code"] for row in result["rows"]} == {"m1"}
