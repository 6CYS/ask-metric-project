"""隔离的集合分析与实际报告交付链路。"""

from contextlib import nullcontext
from copy import deepcopy
from types import SimpleNamespace

import pytest
from pydantic import ValidationError

from ask_metric.application.analysis_cohort import (
    CohortPlan,
    CohortRequest,
    analyze_cohort,
    evaluate_cohorts,
)
from ask_metric.application.analysis_report import AnalysisReportRequest, compose_analysis_report
from ask_metric.core.errors import ApplicationError

DAY = "2026-07-31"


def snapshot(data, ref="r1"):
    n = len(next(iter(data.values())))
    orgs = [f"o{i}" for i in range(n)]
    names = [f"机构{i}" for i in range(n)]
    atoms = [
        {"ref": f"{ref}.{code}.{i}", "type": "fact", "date": DAY, "org_name": names[i],
         "org_code": orgs[i], "metric_code": code, "metric_name": code,
         "value": str(value), "unit": "元", "display": f"{value}元", "fact_id": f"{code}.{i}"}
        for code, values in data.items() for i, value in enumerate(values) if value is not None
    ]
    return {
        "run_ref": ref, "conversation_id": "conv", "scope_id": "turn",
        "execution_mode": "inquiry", "status": "succeeded",
        "org_codes": orgs, "org_names": names, "evidence_items": atoms,
        "metric_descriptors": [{"code": code, "name": code, "unit": "元", "binding_ref": code}
                               for code in data],
        "actual_dates": [DAY], "analysis_date": DAY, "checked_on": DAY,
        "date_selection": "exact", "requested_start": DAY, "requested_end": DAY,
        "plan": {"objective": "比较机构", "requirements": [{"id": "q1", "question": "比较机构"}],
                 "steps": [{"id": "s1", "method": "observe", "answers": ["q1"],
                            "metric_refs": list(data)}]},
        "query_execution": {"status": "completed", "truncated": False,
                            "failed_queries": 0, "unfinished_queries": 0},
        "columns": [], "rows": [], "tasks": [], "observations": [], "gaps": [],
        "limitations": [], "defaults_applied": [], "complete": True, "source_notice": "隔离",
        "requirement_dispositions": [],
    }


def plan(*filters, key="c1", runs=("r1",), **kw):
    criteria = [dict(metric=m, basis=b, operator=op, cutoff=n[0] if n else None)
                for m, b, op, *n in filters]
    return CohortPlan(set_id=key, run_refs=list(runs), criteria=criteria, **kw)


def execute(step, data):
    return evaluate_cohorts([step], [snapshot(data)])["c1"]


def test_55_per_bank_ratios_and_intersection_not_a_display_sample():
    a = snapshot({"资产": range(1, 56)})
    b = snapshot({"利润": [1] * 55, "增量": [-1, 1, 1, 1] + [0] * 51}, "r2")
    first = plan(("资产", "median", "lt"), limit=1)
    second = plan(("增量", "zero", "gt"), key="c2", runs=["r2"])
    third = plan(("ratio1", "rank", "lte", 2), key="c3", runs=["r1", "r2"],
                 ratios=[{"numerator": "利润", "denominator": "资产"}],
                 parents=["c1", "c2"], order_by="ratio1", limit=1)
    results = evaluate_cohorts([first, second, third], [a, b])
    assert len(results["c1"].matched) == 27 and "o41" not in results["c1"].matched
    assert results["c3"].matched == {"o1", "o2"}
    assert results["c3"].view["pool_count"] == 3
    assert results["c3"].view["has_more"]
    assert "50.00%" in results["c3"].displays["c3.r1"]


@pytest.mark.parametrize(("criterion", "expected"), [
    (("利润", "rank", "lte", 2), {"o3", "o4", "o5"}),
    (("利润", "percentile", "gte", 75), {"o3", "o4", "o5"}),
    (("利润", "high_fence", "gt"), {"o5"}),
    (("利润", "mean", "gt"), {"o5"}),
    (("利润", "zero", "lt"), set()),
])
def test_relative_conditions_ties_and_zero_hits(criterion, expected):
    result = execute(plan(criterion), {"利润": [0, 1, 2, 3, 3, 100]})
    assert result.matched == expected
    assert result.view["comparable_count"] == 6


def test_criteria_order_minimum_group_and_missing_denominator():
    criteria = [("利润", "median", "gt"), ("ratio1", "zero", "lt")]
    for order in [criteria, criteria[::-1]]:
        result = execute(plan(*order, min_pass=1, group_by="利润", ratios=[
            {"numerator": "利润", "denominator": "资产"},
        ]), {"利润": [-2, 1, 3, 6, 8], "资产": [1, 2, 0, 2, None]})
        assert result.matched == {"o0", "o3"}
        assert result.view["excluded_missing_count"] == 2
        assert len(result.view["groups"]) == 2


@pytest.mark.parametrize("fault", ["day", "org", "truncated", "unit", "scope", "self", "none"])
def test_reject_noncomparable_inputs(fault):
    a = snapshot({"资产": [1, 2]})
    b = snapshot({"利润": [2, 1]}, "r2")
    if fault == "day":
        b["actual_dates"].append("2026-07-30")
        b["evidence_items"][0]["date"] = "2026-07-30"
    if fault == "org":
        b["org_codes"].append("o3")
        b["org_names"].append("其他机构")
    if fault == "truncated":
        b["query_execution"]["truncated"] = True
    if fault == "unit":
        b["metric_descriptors"][0]["unit"] = "%"
        for item in b["evidence_items"]:
            item["unit"] = "%"
    if fault == "scope":
        b["conversation_id"] = "other"
    if fault == "none":
        b["evidence_items"] = []
    step = plan(runs=["r1", "r2"], ratios=[
        {"numerator": "资产" if fault == "self" else "利润", "denominator": "资产"},
    ])
    with pytest.raises(ApplicationError):
        analyze_cohort(SimpleNamespace(authorized_evidence=lambda _, r: {"r1": a, "r2": b}[r]),
                       None, CohortRequest(conversation_id="conv", plans=[step]))


def test_forbidden_and_forged_result():
    def deny(*_):
        raise ApplicationError("DENIED", "无权", status_code=403)
    with pytest.raises(ApplicationError, match="无权"):
        analyze_cohort(SimpleNamespace(authorized_evidence=deny), None, CohortRequest(
            conversation_id="conv", plans=[plan(metrics=["资产"])],
        ))
    with pytest.raises(ValidationError):
        plan(metrics=["资产"], matches=["o0"])


def compose(source, step, *, preview=False, history=False, bad=False, only=False, focus=None,
            parent=None, body="{{c1}}\n\n{{c1.r1}}。建议核查盈利来源。"):
    service = SimpleNamespace(
        authorized_evidence=lambda *_: deepcopy(source),
        semantics=lambda *_, **kw: SimpleNamespace(
            resolve=lambda _: None, source_bases={}, items={}),
        tasks=SimpleNamespace(uow_factory=lambda: nullcontext(SimpleNamespace(
            organization_catalog=SimpleNamespace(list_enabled=lambda: []),
        ))),
    )
    plans = [parent, step] if parent else [step]
    computed = evaluate_cohorts(plans, [source])
    fingerprints = {key: item.fingerprint for key, item in computed.items()}
    return compose_analysis_report(service, object(), AnalysisReportRequest(
        run_refs=["r1"], summary=body,
        cohorts={"plans": plans, "fingerprints": {"c1": "0"*64} if bad else fingerprints},
        narrative_contract="analysis_v1", summary_only=only,
        preview=preview, explicit_comparison_values=True,
        context_run_refs=["r1"] if history else [],
        focus_refs=focus or (
            (["c1", "c1.r1"] if "{{c1.r1}}" in body else ["c1"]) if history else []
        ),
    ))


@pytest.mark.parametrize("history", [False, True])
@pytest.mark.parametrize("preview", [False, True])
def test_report_rechecks_and_renders_selected_rows(history, preview):
    result = compose(snapshot({"资产": [3, 2, 1]}), plan(("资产", "median", "lt")),
                     history=history, preview=preview)
    answer = result["preview_text" if preview else "public_answer"]
    assert "机构2" in answer
    assert "机构0" not in answer
    assert "建议核查盈利来源" in answer


@pytest.mark.parametrize(("costs", "expected"), [
    ([8, 7, 6, 1, 2, 3, 4], "高于该中位数3家，等于0家，低于1家"),
    ([2, 4, 6, 4, 3, 5, 1], "高于该中位数1家，等于2家，低于1家"),
])
def test_distribution_full_match_not_page_or_group_median(costs, expected):
    source = snapshot({"盈利": [1, 1, 1, 1, -1, -1, -1], "费用": costs})
    step = plan(("盈利", "zero", "gt"), metrics=["费用"], limit=1)
    result = compose(source, step, body="{{c1}}\n\n{{c1.s1}}。\n\n建议抽查2家并核查费用。")
    assert expected in result["public_answer"]
    assert "建议抽查2家并核查费用" in result["public_answer"]
    assert not result["partial_analysis"]
    prose = "建议从这4家里先抽查2 家，再复核费用上浮5%的情景。"
    report = compose(source, step, body="{{c1}}。" + prose)
    assert prose in report["public_answer"]
    assert report["cohort_scopes"][0]["matched_count"] == 4


@pytest.mark.parametrize(("values", "majority"), [
    ([7, 6, 5, 4, 1, 8, -1, -2, -3], "过半数高于中位数"),
    ([-7, -6, -5, -4, -1, -8, 1, 2, 3], "过半数低于中位数"),
    ([3, 3, 3, 4, 1, 2, 6, 3, 7], "过半数等于中位数"),
    ([3, 4, 5, 2, 1, 3, 6, 1, 0], "各类均未过半"),
])
def test_majority_uses_matched_count_and_exact_median(values, majority):
    step = plan(("A", "zero", "gt"), metrics=["B"], limit=1)
    result = execute(step, {"A": [1] * 5 + [-1] * 4, "B": values})
    assert majority in result.displays["c1.s1"]
    half = execute(step, {"A": [1, 1, -1, -1], "B": [1, 4, 2, 3]})
    assert "各类均未过半" in half.displays["c1.s1"]
    empty = execute(step, {"A": [-1, -1], "B": [1, 2]})
    assert "过半" not in empty.displays["c1.s1"]


@pytest.mark.parametrize("history", [False, True])
@pytest.mark.parametrize("preview", [False, True])
@pytest.mark.parametrize("body", [
    "2家中有1家达到要求。建议后续观察5%的情景。",
    "建议抽查的规模可以从" + "、".join(f"{n}家" for n in range(1, 90)) + "中选择。",
    "| 样本 | 正值占比 |\n|---|---|\n| 2家 | 50% |",
])
def test_prose_needs_no_inline_citation_but_rechecks_scope(history, preview, body):
    result = compose(snapshot({"A": [1, -1]}), plan(("A", "zero", "gt")),
                     body=body, history=history, preview=preview)
    if preview:
        assert result["preview_text"] == body
    else:
        assert result["report"]["summary"] == body
        assert all(not item["evidence_refs"] for item in result["report"]["body_evidence"])
        assert "暂无数据" not in result["report"]["presentation"]["scope"]
        assert result["cohort_scopes"][0]["matched_count"] == 1
        assert not result["narrative_repaired"]
        assert not result["partial_analysis"]


@pytest.mark.parametrize("body", [
    "建议按5%做情景测算。", "建议按5%做情景测算。实际值为{{r1.A.0}}。",
])
def test_history_cohort_with_chart_and_regular_facts(body):
    source, step = snapshot({"A": [1, -1]}), plan(("A", "zero", "gt"))
    result = compose(source, step, history=True, body=body, focus=["c1", "r1.A.0", "r1.A.1"])
    assert "建议按5%做情景测算。" in result["report"]["summary"]
    assert result["cohort_scopes"][0]["matched_count"] == 1
    for focus in [["r1.A.0"], ["c1", "outside.A.0"]]:
        with pytest.raises(ApplicationError):
            compose(source, step, history=True, body=body, focus=focus)


def test_no_citation_cannot_bypass_replay():
    with pytest.raises(ApplicationError) as exc:
        compose(snapshot({"A": [1, -1]}), plan(("A", "zero", "gt")), body="建议关注。", bad=True)
    assert exc.value.code == "COHORT_CHANGED"


def test_rank_context_uses_full_comparable_group_and_hit_group_before_paging():
    source = snapshot({"A": [5, 2, 2, 1, 3, 4, 10, 0], "B": [1, 1, 1, -1, 1, -1, 1, None]})
    step = plan(("B", "zero", "gt"), metrics=["A"], order_by="A", direction="asc",
                offset=1, limit=1)
    result = analyze_cohort(SimpleNamespace(authorized_evidence=lambda *_: source), None,
                            CohortRequest(conversation_id="conv", plans=[step]))
    row, = result["rows"]
    assert "本次可比7家：A并列第2小" in row["rank_context"]
    assert "命中5家：A并列第1小" in row["rank_context"]
    assert row["ref"] == "c1.r2" and "rank_context" not in row["text"]
    replay = evaluate_cohorts([step], [source])["c1"]
    assert replay.fingerprint == result["fingerprint"]
    assert replay.displays[row["ref"]] == row["text"]
    assert "本次可比" not in compose(source, step, body="{{c1.r2}}")["report"]["summary"]


def test_rank_context_limits_child_to_parent_and_distinguishes_ties():
    parent = plan(("B", "zero", "gt"), metrics=["A"])
    child = plan(metrics=["A"], key="c2", parents=["c1"])
    source = snapshot({"A": [1, 7, 7, 9, 5], "B": [1, 1, 1, -1, 1]})
    results = evaluate_cohorts([parent, child], [source])
    assert "本次可比5家：A并列第2大" in results["c1"].row_ranks["c1.r2"]
    assert results["c2"].row_ranks["c2.r2"] == "本次可比4家：A并列第1大"


def test_parallel_cohorts_keep_counts_and_one_common_population():
    source = snapshot({"资产": [3, 2, 1]})
    a = plan(("资产", "median", "gt"))
    b = plan(("资产", "zero", "lt"), key="c2")
    result = compose(source, b, parent=a, body="{{c1}}\n\n{{c2}}")
    assert "共1家" in result["public_answer"] and "共0家" in result["public_answer"]
    assert [s["matched_count"] for s in result["cohort_scopes"]] == [1, 0]
    assert "第2步" not in result["public_answer"]


def test_report_rejects_changed_result_and_detail_in_summary():
    for kw in [{"bad": True}, {"only": True}]:
        with pytest.raises(ApplicationError):
            compose(snapshot({"资产": [3, 2, 1]}), plan(("资产", "median", "lt")), **kw)


@pytest.mark.parametrize("body", ["{{c2.r1}}", "{{c2}}\n\n{{c2.r1}}"])
def test_child_row_keeps_parent_exclusion_and_scope(body):
    source = snapshot({"资产": [6, 4, 7, 1], "利润": [1] * 4, "分母": [2, 0, 4, 8]})
    parent = plan(("ratio1", "zero", "gt"), ratios=[{"numerator": "利润", "denominator": "分母"}])
    step = plan(("资产", "median", "lt"), key="c2", parents=["c1"])
    result = compose(source, step, parent=parent, body=body)
    assert result["partial_analysis"] and result["gaps"]
    assert result["cohort_scopes"][0]["excluded_missing_count"] == 1
    assert "利润÷分母" in result["public_answer"] and "中位数" in result["public_answer"]
    assert "机构3" in result["public_answer"] and "机构1" not in result["public_answer"]


def test_conditions_distinguish_codes_not_display_labels_and_p50_is_one_vote():
    data = snapshot({"P": [6, 4, 7, 1], "B": [1, -1, 1, -1]})
    for desc in data["metric_descriptors"]:
        desc["name"] = "余额"
    for atom in data["evidence_items"]:
        atom["metric_name"] = "余额"
    step = plan(("P", "zero", "gt"), ("B", "zero", "gt"))
    result = evaluate_cohorts([step], [data])["c1"]
    assert result.matched == {"o0", "o2"}
    separate = evaluate_cohorts([
        plan(("P", "zero", "gt")), plan(("B", "zero", "gt"), key="c2"),
    ], [data])
    assert len(separate["c1"].matched) == 4 and len(separate["c2"].matched) == 2
    for key, code in (("c1", "P"), ("c2", "B")):
        assert f"余额（{code}）" in separate[key].view["summary"]
    duplicate = plan(("P", "median", "gt"), ("P", "percentile", "gt", 50),
                     ("B", "zero", "lt"), min_pass=2)
    with pytest.raises(ApplicationError, match="重复"):
        evaluate_cohorts([duplicate], [data])
