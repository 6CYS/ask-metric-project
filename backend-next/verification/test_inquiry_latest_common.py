"""普通查值使用同一套数据区分各自最新、最近共同有效日与无共同记录。"""

from datetime import date
from types import SimpleNamespace
from unittest.mock import Mock

import pytest
from pydantic import ValidationError
from test_inquiry_analysis import request, setup_service

from ask_metric.application import analysis_execution
from ask_metric.core.errors import ApplicationError
from ask_metric.domain.organization_scope import (
    OrganizationHierarchyNode,
    OrganizationHierarchySnapshot,
)
from ask_metric.domain.query_execution import QueryExecutionResult


def run_query(monkeypatch, records, *, selection="latest_common", codes=("m1", "m2"),
              cutoff="2026-08-31", failure=None, orgs=("A",), conflict=None, authorized_count=None,
              expire_after=None, extensions_unavailable=False, method="observe", rank_first=False,
              single_authorized=False, actor_validator=None, **options):
    service, semantics, actor = setup_service()
    service.extensions_unavailable = extensions_unavailable
    service.execution.actor_validator = actor_validator
    permissions = service.execution.permission_service
    permissions.authorize_logical_dsl.side_effect = lambda **args: args["logical_dsl"]
    service.execution.planner = SimpleNamespace(dialect="mysql", max_limit=100)
    service._claim.return_value = ("analysis:common", "lease", {
        "completed_steps": {}, "query_results": {}, "query_count": 0, "coverage": {},
    })
    service._save = Mock()
    specs, queries = [], {}
    elapsed = [0]
    if expire_after:
        monkeypatch.setattr(analysis_execution.time, "monotonic", lambda: elapsed[0])

    def availability(spec, *_):
        specs.append(spec)
        requested = {(org, code) for org in orgs for code in spec.metric_codes}
        days = sorted({day for day in records if day <= str(spec.end)
                       and (not spec.start or day >= str(spec.start)) and (
            requested <= records[day].keys() if spec.match == "all"
            else requested & records[day].keys()
        )}, reverse=True)
        return {"org_count": len(orgs) if authorized_count is None else authorized_count,
                "groups": [{"scope": "common" if spec.match == "all" else "any",
                            "latest": days[0] if days else None, "dates": days[:1],
                            "date_count": len(days), "has_more": len(days) > 1}],
                "request": spec.model_dump(mode="json")}

    def submit(command):
        code = command.basic_query.metric_codes[0]
        day = str(command.basic_query.time.start)
        task_id = f"{code}-{day}"
        assert task_id not in queries, "同一机构、指标和日期的有效性检查及正式交付应复用回执"
        queries[task_id] = (code, day)
        return SimpleNamespace(task_id=task_id, version=1)

    def execute(command):
        code, day = queries[command.task_id]
        if code == expire_after:
            elapsed[0] = 121
        facts = [{"fact_id": f"fact:{command.task_id}:{i}:value", "metric_code": code,
                  "org_code": org, "org_name": org, "date": day, "unit": "元", "value": value}
                 for i, ((org, metric), value) in enumerate(records[day].items())
                 if metric == code and value is not None]
        return QueryExecutionResult(
            task_id=command.task_id, query_shape="basic_query", facts=facts,
            status="failed" if (code, day) == failure else "succeeded",
            evidence={"fact_conflicts": [{"org_code": "A", "stat_date": day}]}
            if (code, day) == conflict else {},
        )

    monkeypatch.setattr(analysis_execution, "execute_availability", availability)
    service.tasks.submit_question = submit
    service.execution.execute = execute
    if method == "filter":
        semantics.items["m1"].unit = "元"
    steps = [dict(id=f"s{i}", method=method, answers=["q1"], rationale="读取正式指标",
                  metric_refs=[semantics.search(code)["items"][0]["binding_ref"]])
             for i, code in enumerate(codes, 1)]
    if method == "ranking":
        steps[0].update(position="top", top_n=1)
    elif method == "filter":
        steps[0]["criteria"] = [{"metric_ref": steps[0]["metric_refs"][0],
                                 "operator": "gt", "value": "10", "unit": "元"}]
    if rank_first:
        steps[0].update(depends_on=["rank"], ranking_scope_step="rank")
        steps.insert(0, dict(id="rank", method="ranking", answers=["q1"], rationale="先排名",
                             metric_refs=steps[0]["metric_refs"], top_n=1))
    scope = {"org_codes": list(orgs)}
    if single_authorized:
        hierarchy = OrganizationHierarchySnapshot((
            OrganizationHierarchyNode("B", "乙行", None, "1"),
            OrganizationHierarchyNode("A", "甲行", "B", "3"),
        ))
        service.execution.org_hierarchy_provider = SimpleNamespace(snapshot=lambda: hierarchy)
        # 总行有完整权限，目录中只有一家参与排名的法人行。
        permissions.authorized_org_codes.return_value = {"A", "B"}
        cohort = {"kind": "authorized_cohort", "cohort": "rural_commercial_banks"}
        with service.tasks.uow_factory() as uow:
            resolved = service._resolve_collection(
                actor, cohort, None, uow.organization_catalog.list_enabled(),
            )
        scope = {"org_codes": [], "organization_scope": cohort,
                 "scope_fingerprint": resolved["scope_fingerprint"]}
    payload = request(semantics, date_selection=selection, anchor_date=cutoff, **scope, **options,
                      plan={"objective": "读取指标", "scope_notice": "指定机构", "steps": steps,
                            "requirements": [{"id": "q1", "question": "所问指标是多少"}]})
    return service.execute(payload, actor, "key"), specs


RECORDS = {"2026-07-31": {("A", "m1"): "0", ("A", "m2"): "23"},
           "2026-08-31": {("A", "m1"): "42"},
           "2026-09-30": {("A", "m1"): "7", ("A", "m2"): "8"}}


def test_trend_counts_calendar_months_from_last_valid_value(monkeypatch):
    data = {day: {("A", "m1"): value} for day, value in [
        ("2025-10-31", "9"), ("2025-11-02", "7"), ("2026-02-18", "0"), ("2026-04-01", None)
    ]}
    evidence, specs = run_query(monkeypatch, data, selection="latest_snapshot",
                                method="trend", codes=("m1",), trend_months=4)
    assert evidence["actual_dates"] == ["2025-11-02", "2026-02-18"]
    assert [s.start for s in specs if s.start] == [
        date(2025, 11, 1), date(2025, 12, 1), date(2026, 1, 1), date(2026, 2, 1)
    ]
    assert specs[-1].end == date(2026, 2, 18)
    assert not any("未指定趋势窗口" in note for note in evidence["defaults_applied"])


def test_trend_starts_in_the_year_of_the_last_valid_value(monkeypatch):
    data = {day: {("A", "m1"): value} for day, value in [
        ("2023-12-31", "9"), ("2024-01-12", "7"), ("2024-02-29", "0"), ("2025-01-02", None)
    ]}
    evidence, specs = run_query(monkeypatch, data, selection="latest_snapshot",
                                method="trend", codes=("m1",), trend_months="latest_year")
    assert evidence["actual_dates"] == ["2024-01-12", "2024-02-29"]
    assert [(s.start, s.end) for s in specs if s.start] == [
        (date(2024, 1, 1), date(2024, 1, 31)), (date(2024, 2, 1), date(2024, 2, 29))
    ]


def test_current_year_trend_never_falls_back_to_last_year(monkeypatch):
    data = {"2025-12-31": {("A", "m1"): "7"}}
    evidence, specs = run_query(monkeypatch, data, selection="latest_snapshot",
                                method="trend", codes=("m1",), trend_months="current_year")
    assert evidence["actual_dates"] == []
    assert [s.start for s in specs] == [date(2026, 1, 1)]
    data["2026-01-17"] = {("A", "m1"): "2"}
    evidence, specs = run_query(monkeypatch, data, selection="latest_snapshot",
                                method="trend", codes=("m1",), trend_months="current_year")
    assert evidence["actual_dates"] == ["2026-01-17"]
    assert specs[-1].end == date(2026, 1, 17)


def test_trend_without_anchor_does_not_probe_months_from_today(monkeypatch):
    evidence, specs = run_query(monkeypatch, {}, selection="latest_snapshot",
                                method="trend", codes=("m1",), trend_months=6)
    assert len(specs) == 1
    assert evidence["actual_dates"] == []


@pytest.mark.parametrize(("method", "months"), [("observe", 4), ("trend", 0), ("trend", 37)])
def test_trend_months_are_bounded_and_only_apply_to_latest_trends(monkeypatch, method, months):
    with pytest.raises(ValidationError):
        run_query(monkeypatch, RECORDS, selection="latest_snapshot", method=method,
                  trend_months=months)


@pytest.mark.parametrize(("selection", "codes", "dates"), [
    ("latest_common", ("m1", "m2"), ["2026-07-31"]),
    ("latest_snapshot", ("m1", "m2"), ["2026-07-31", "2026-08-31"]),
    ("latest_snapshot", ("m1",), ["2026-08-31"]),
])
def test_date_selection_preserves_metric_scope_and_cutoff(monkeypatch, selection, codes, dates):
    evidence, specs = run_query(monkeypatch, RECORDS, selection=selection, codes=codes)
    assert evidence["actual_dates"] == dates
    assert {r["metric_code"] for r in evidence["rows"]} == set(codes)
    assert all(s.end <= date(2026, 8, 31) for s in specs)
    if selection == "latest_common":
        assert len(specs) == 1 and specs[0].match == "all"
        values = {a["value"] for a in evidence["evidence_items"] if a["type"] == "fact"}
        assert values == {"0", "23"}


def test_common_limit_returns_only_authorized_dimensions(monkeypatch):
    monkeypatch.setattr(analysis_execution, "MAX_COMMON_COMBINATIONS", 1)
    with pytest.raises(ApplicationError) as exc:
        run_query(monkeypatch, RECORDS)
    assert exc.value.code == "ANALYSIS_SCOPE_TOO_LARGE"
    assert exc.value.details == {
        "organization_count": 1, "metric_count": 2, "max_combinations": 1,
    }


def test_latest_common_needs_a_value_for_every_metric_and_organization(monkeypatch):
    records = {day: {**pairs, ("B", "m1"): "3", ("B", "m2"): "4"}
               for day, pairs in RECORDS.items()}
    records["2026-08-31"][("A", "m2")] = None
    evidence, _ = run_query(monkeypatch, records, orgs=("A", "B"))
    assert evidence["actual_dates"] == ["2026-07-31"]
    assert len(evidence["rows"]) == 4


def test_no_common_dates_does_not_mean_each_metric_is_empty(monkeypatch):
    evidence, _ = run_query(monkeypatch, {"2026-07-31": {("A", "m1"): "1"},
                                          "2026-08-31": {("A", "m2"): "2"}})
    assert not evidence["rows"] and not evidence.get("inquiry_issues")
    assert evidence["empty_coverages"][0]["request"]["match"] == "all"
    assert all("共同" in g for g in evidence["gaps"])
    disposition = evidence["requirement_dispositions"][0]
    assert disposition["status"] == "gap" and disposition["reason"] in evidence["gaps"]
    assert not evidence["complete"]


def test_common_empty_with_an_additional_limitation_remains_partial(monkeypatch):
    evidence, _ = run_query(monkeypatch, {}, extensions_unavailable=True)
    assert evidence["empty_coverages"]
    assert evidence["requirement_dispositions"][0]["status"] == "partial"


def test_failed_value_query_does_not_authorize_an_older_common_date(monkeypatch):
    records = {**RECORDS, "2026-08-31": {("A", "m1"): "1", ("A", "m2"): "2"}}
    evidence, specs = run_query(monkeypatch, records, failure=("m2", "2026-08-31"))
    assert not evidence["rows"] and not evidence["empty_coverages"]
    assert evidence["inquiry_issues"] and len(specs) == 1
    assert evidence["requirement_dispositions"][0]["status"] == "partial"


def test_common_date_does_not_infer_missing_data_from_shrunken_permissions(monkeypatch):
    with pytest.raises(ApplicationError) as error:
        run_query(monkeypatch, RECORDS, authorized_count=0)
    assert error.value.status_code == 403


def test_conflicting_common_date_does_not_fall_back_to_an_older_date(monkeypatch):
    records = {**RECORDS, "2026-08-31": {("A", "m1"): "1", ("A", "m2"): "2"}}
    evidence, specs = run_query(monkeypatch, records, conflict=("m2", "2026-08-31"))
    assert not evidence["rows"] and not evidence["empty_coverages"]
    assert evidence["inquiry_issues"] and len(specs) == 1
    assert evidence["requirement_dispositions"][0]["status"] == "partial"


def test_candidate_budget_exhaustion_is_an_incomplete_search(monkeypatch):
    records = {f"2026-08-{day:02d}": {("A", "m1"): None, ("A", "m2"): "2"}
               for day in range(10, 21)}
    evidence, specs = run_query(monkeypatch, records)
    assert len(specs) == 5 and not evidence["rows"] and not evidence["empty_coverages"]
    assert all(i["reason"] == "budget" for i in evidence["inquiry_issues"])
    assert evidence["requirement_dispositions"][0]["status"] == "partial"


@pytest.mark.parametrize(("expire_after", "query_count", "days"), [
    ("m1", 1, []), ("m2", 2, ["2026-07-31"]),
])
def test_deadline_limits_new_work_but_preserves_cached_common_values(
    monkeypatch, expire_after, query_count, days,
):
    result, _ = run_query(monkeypatch, RECORDS, expire_after=expire_after)
    assert result["actual_dates"] == days
    assert result["query_count"] == query_count
    if not days:
        assert result["inquiry_issues"] and not result["empty_coverages"]
        assert any("预算" in gap for gap in result["gaps"])


@pytest.mark.parametrize("method", ["ranking", "filter"])
@pytest.mark.parametrize(("selection", "expected_day", "qualified"), [
    ("latest_common", "2026-07-31", "B"),
    ("latest_snapshot", "2026-08-31", "A"),
])
def test_cohort_result_uses_declared_date_strategy(
    monkeypatch, method, selection, expected_day, qualified,
):
    records = {"2026-07-31": {("A", "m1"): "10", ("B", "m1"): "20"},
               "2026-08-31": {("A", "m1"): "90"}}
    evidence, specs = run_query(monkeypatch, records, codes=("m1",), orgs=("A", "B"),
                                selection=selection, method=method)
    assert evidence["actual_dates"] == [expected_day]
    assert evidence["date_selection"] == selection
    assert specs[0].match == ("all" if selection == "latest_common" else "any")
    [result] = [item for item in evidence["observations"] if item["type"] == method]
    assert result["date"] == expected_day
    if method == "ranking":
        assert result["org_code"] == qualified
        assert len(result["comparison_fact_refs"]) == (2 if selection == "latest_common" else 1)
    else:
        assert result["matched_org_codes"] == [qualified]
        assert result["missing_org_codes"] == ([] if selection == "latest_common" else ["B"])


@pytest.mark.parametrize(("method", "rank_first"), [
    ("ranking", False), ("filter", False), ("filter", True),
])
def test_common_cohort_without_a_common_day_has_no_ranking_or_filter_count(
    monkeypatch, method, rank_first,
):
    records = {"2026-07-31": {("A", "m1"): "10"}, "2026-08-31": {("B", "m1"): "20"}}
    result, _ = run_query(monkeypatch, records, codes=("m1",), orgs=("A", "B"),
                          method=method, rank_first=rank_first)
    assert not result["rows"] and not result["observations"]
    assert result["requirement_dispositions"][0]["status"] == "gap"
    assert result["empty_coverages"][0]["request"]["match"] == "all"


def test_common_day_still_rejects_a_trend(monkeypatch):
    with pytest.raises(ValidationError, match="最近共同统计日"):
        run_query(monkeypatch, RECORDS, method="trend")


@pytest.mark.parametrize("selection", ["latest_snapshot", "latest_common"])
def test_single_authorized_bank_keeps_value_without_issuing_rank(monkeypatch, selection):
    result, _ = run_query(monkeypatch, RECORDS, codes=("m1",), selection=selection,
                          method="ranking", single_authorized=True)
    assert result["org_codes"] == ["A"] and result["row_count"] == 1
    assert any("单一机构" in notice for notice in result["gaps"])
    assert [item["type"] for item in result["observations"]] == ["value"]
    assert not any(item.get("judgment_kind") == "ranking" for item in result["evidence_items"])
    assert not result["complete"]


def test_changed_account_prevents_publication_after_last_query(monkeypatch):
    error = ApplicationError("AUTH_SESSION_REPLACED", "身份已变", status_code=401)
    validate = Mock(side_effect=error)
    with pytest.raises(ApplicationError) as caught:
        run_query(monkeypatch, RECORDS, codes=("m1",), actor_validator=validate)
    assert caught.value.code == "AUTH_SESSION_REPLACED"
    validate.assert_called_once()
