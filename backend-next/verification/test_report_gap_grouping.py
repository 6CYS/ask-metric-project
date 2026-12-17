"""缺数归并只使用当前查询已核实的范围和方法，保留原回执。"""

from copy import deepcopy
from types import SimpleNamespace
from unittest.mock import Mock

import pytest
from test_analysis_report_claims import report
from test_inquiry_analysis import request, setup_service
from test_inquiry_execution_coverage import metric_plan

from ask_metric.application.analysis_report_coverage import grouped_report_gaps
from ask_metric.domain.query_execution import QueryExecutionResult


def ranking_source(method="ranking", *, single=False, mixed=False):
    service, semantics, actor = setup_service()
    semantics.items["m1"].unit = "元"
    semantics.items["m2"].unit = "元"
    orgs = {"A": "甲行"} if single else {"A": "甲行", "B": "乙行", "C": "丙行"}
    with service.tasks.uow_factory() as uow:
        uow.organization_catalog.list_enabled = lambda: [
            SimpleNamespace(code=code, name=name) for code, name in orgs.items()
        ]
    service.execution.permission_service.authorize_logical_dsl.side_effect = None
    service.execution.permission_service.authorize_logical_dsl.return_value = {"orgs": list(orgs)}
    service._claim.return_value = (
        "analysis:rank",
        "lease",
        {
            "completed_steps": {},
            "query_results": {},
            "query_count": 0,
        },
    )
    service._save = Mock()
    service.execution.planner = SimpleNamespace(max_limit=100)
    day = "2026-08-27"
    codes = ["m1", "m2"] if single or mixed else ["m1"]
    service.tasks.submit_question = Mock(
        side_effect=[SimpleNamespace(task_id=code, version=1) for code in codes]
    )
    service.execution.execute = Mock(side_effect=[
        QueryExecutionResult(
            task_id=code,
            status="succeeded",
            query_shape="basic_query",
            row_count=0 if single else 1,
            rows=[] if single else [
                {"metric_code": code, "org_code": "A", "stat_date": day, "metric_value": "0"}
            ],
            facts=[] if single else [{
                "fact_id": f"fact-{code}", "org_code": "A", "org_name": "甲行",
                "metric_code": code, "date": day, "value": "0", "unit": "元",
            }],
        )
        for code in codes
    ])
    question = {
        "ranking": "列出余额最高的机构",
        "observe": "各行余额是多少，不做排名",
        "filter": "哪些机构余额不低于零元",
    }[method]
    if single:
        question = "甲行的余额和利润是多少"
    elif mixed:
        question += "，另列各行利润"
    plan = metric_plan(semantics, question, "指定机构", method=method)
    step = plan["steps"][0]
    if method == "ranking":
        step["top_n"] = 1
    elif method == "filter":
        step["criteria"] = [
            {"metric_ref": step["metric_refs"][0], "operator": "gte", "value": "0", "unit": "元"}
        ]
    if single:
        step["metric_refs"].append(semantics.search("m2")["items"][0]["binding_ref"])
    elif mixed:
        plan["steps"].append({
            "id": "s2", "method": "observe", "answers": ["q1"], "rationale": "查询利润",
            "metric_refs": [semantics.search("m2")["items"][0]["binding_ref"]],
        })
    payload = request(
        semantics,
        org_codes=list(orgs),
        date_selection="exact",
        start=day,
        end=day,
        calculation_context={"scope_id": "turn", "user_question": question},
        plan=plan,
    )
    return service.execute(payload, actor, "rank")


@pytest.mark.parametrize("method", ["observe", "filter"])
def test_partial_values_keep_the_executed_method_in_preview_and_answer(method):
    source = ranking_source(method)
    before = deepcopy(source)
    body = "甲行测试余额为{{rank.f1}}。"
    preview = report(body, source=source, preview=True)["preview_text"]
    result = report(body, source=source)
    summary = result["report"]["summary"]
    assert summary.startswith(preview) and "甲行" in preview
    assert "排名" not in summary and "排序" not in summary
    assert "乙行、丙行" in summary and "测试余额" in summary
    assert ("筛选" in summary) == (method == "filter")
    assert result["gaps"] == before["gaps"] and source == before


def test_same_missing_banks_do_not_transfer_ranking_to_another_metric():
    source = ranking_source(mixed=True)
    assert len(source["tasks"]) == 2
    notes = grouped_report_gaps([source], source["gaps"])
    assert len(notes) == 2
    assert any("测试余额" in note and "排名" in note for note in notes)
    assert any("测试利润" in note and "排名" not in note for note in notes)
    assert all("乙行、丙行" in note for note in notes)

    # 另一次查询也有逐字相同的缺口，不能把它当成同一任务再次归并。
    second = ranking_source()
    assert grouped_report_gaps([source, second], second["gaps"]) == second["gaps"]


def test_new_gap_evidence_is_bound_to_query_even_if_the_description_changes():
    source = ranking_source()
    gaps = source["gaps"]
    assert len(gaps) == 3
    gaps[:] = ["乙行缺报该项。", "丙行缺报该项。", "只对有数机构排序。"]
    for atom, gap in zip(
        (a for a in source["evidence_items"] if a["type"] == "gap"), gaps, strict=True
    ):
        atom["display"] = gap
    before = deepcopy(source)
    grouped = grouped_report_gaps([source], gaps)
    assert grouped == ["2026-08-27，乙行、丙行共2家未取得测试余额的有效值，未纳入相应排名。"]
    assert source == before
    assert grouped_report_gaps([source], gaps[:2]) == gaps[:2]
    body = "甲行测试余额为{{rank.f1}}。"
    preview = report(body, source=source, preview=True)["preview_text"]
    result = report(body, source=source)
    assert result["report"]["summary"].startswith(preview)
    assert result["report"]["summary"].count(grouped[0]) == 1
    assert result["gaps"] == gaps
    assert not any(gap in result["report"]["summary"] for gap in gaps)


def test_legacy_notes_without_task_links_are_not_reinterpreted():
    source = ranking_source()
    for atom in source["evidence_items"]:
        atom.pop("missing_task_id", None)
    gaps = list(source["gaps"])
    gaps[-1] = gaps[-1].replace("。排名", "；排名")
    unrelated = "该日另有指标字段为空。"
    assert grouped_report_gaps([source], source["gaps"]) == source["gaps"]
    assert grouped_report_gaps([source], [*gaps, unrelated]) == [*gaps, unrelated]

    # 同一明细的两种标点不能充当缺失的另一家明细。
    missing_one = [gaps[0], gaps[0].replace("。", "；"), gaps[-1]]
    assert grouped_report_gaps([source], missing_one) == missing_one


@pytest.mark.parametrize(
    "issue",
    [
        "reason",
        "date",
        "scope",
        "unknown",
        "truncated",
        "conflict",
        "metric",
        "unfinished",
        "no_request",
        "no_step",
        "different_task",
        "ambiguous_step",
        "different_object",
        "no_board",
    ],
)
def test_unconfirmed_or_different_scope_does_not_consume_gaps(issue):
    source = ranking_source()
    query = source["data_availability"]["queries"][0]
    if issue == "reason":
        query["missing"][0]["reason"] = "null_value"
    elif issue == "date":
        query["missing"][0]["date"] = "2026-07-31"
    elif issue == "scope":
        query["request"]["org_codes"] = ["B", "C"]
    elif issue == "unknown":
        query["missing"][0]["org_code"] = "outside"
    elif issue == "truncated":
        query["missing_scope_truncated"] = True
    elif issue == "conflict":
        source["has_fact_conflicts"] = True
    elif issue == "metric":
        query["request"]["metric_codes"] = ["m2"]
    elif issue == "unfinished":
        query["status"] = "unknown"
    elif issue == "no_request":
        query.pop("request")
    elif issue == "no_step":
        source.pop("plan")
    elif issue == "different_task":
        query["task_id"] = "another"
    elif issue == "ambiguous_step":
        steps = source["plan"]["steps"]
        steps.append({**steps[0], "method": "observe", "id": "s2"})
    elif issue == "different_object":
        query["missing"][0]["org_code"] = "A"
    elif issue == "no_board":
        source["observations"] = [o for o in source["observations"] if o["type"] != "ranking"]
    assert grouped_report_gaps([source], source["gaps"]) == source["gaps"]


@pytest.mark.parametrize(
    ("part", "field"),
    [("step", "method"), ("step", "id"), ("task", "task_id"), ("task", "status")],
)
def test_incomplete_history_preserves_original_gaps(part, field):
    source = ranking_source()
    record = source["plan"]["steps"][0] if part == "step" else source["tasks"][0]
    record.pop(field)
    assert grouped_report_gaps([source], source["gaps"]) == source["gaps"]


def test_missing_or_inconsistent_persisted_task_does_not_override_gaps():
    source = ranking_source()
    # 经过存储后，任务和报告中的查询摘要是两份独立的对象。
    task = source["tasks"][0]
    availability = task["data_availability"]
    for incomplete in (None, {**availability, "status": "unknown"},
                       {**availability, "missing_scope_truncated": True}):
        task["data_availability"] = incomplete
        assert grouped_report_gaps([source], source["gaps"]) == source["gaps"]
    task["data_availability"] = availability
    source["plan"]["steps"][0]["metric_refs"] = None
    assert grouped_report_gaps([source], source["gaps"]) == source["gaps"]


def test_same_day_unavailable_metrics_retain_separate_null_reason():
    day = "2026-08-27"
    gaps = [f"{name}在{day}没有可用数据。" for name in ("余额", "利润")]
    gaps.append(f"收入在{day}有记录但指标字段为空。")
    metrics = [
        {"code": code, "name": name}
        for code, name in zip(("m1", "m2", "m3"), ("余额", "利润", "收入"), strict=True)
    ]
    queries = [
        {
            "missing": [
                {
                    "org_code": "A",
                    "metric_code": metric["code"],
                    "date": day,
                    "reason": "null_value" if metric["code"] == "m3" else "no_value",
                }
            ]
        }
        for metric in metrics
    ]
    source = {
        "org_codes": ["A"],
        "org_names": ["甲行"],
        "actual_dates": [day],
        "metric_descriptors": metrics,
        "data_availability": {"queries": queries},
        "gaps": gaps,
    }
    assert grouped_report_gaps([source], gaps) == gaps

    issued = ranking_source("observe", single=True)
    assert len(issued["gaps"]) == 2
    assert grouped_report_gaps([issued], [*issued["gaps"], gaps[-1]]) == [
        gaps[-1], f"测试余额、测试利润在{day}没有可用数据。",
    ]


def test_peer_rank_coverage_keeps_denominator_and_does_not_expand_unrequested_names():
    source = ranking_source()
    original = deepcopy(source["gaps"])
    for focus in ("A", "B", "X", None):
        notes = grouped_report_gaps([source], original, ranking_focus=focus)
        assert (len(notes) == 1 and "排名" in notes[0] and "2家" in notes[0]
                and "测试余额" in notes[0])
        if focus == "A":
            assert "乙行" not in notes[0] and "丙行" not in notes[0] and "3家" in notes[0]
        else:
            assert "乙行、丙行" in notes[0]
    assert source["gaps"] == original


@pytest.mark.parametrize("shared", [False, True])
def test_group_only_identical_same_day_exclusions_in_a_peer_comparison(shared):
    source = ranking_source(mixed=True)
    step = source["plan"]["steps"][1]
    if shared:
        step.update(method="ranking", position="top", top_n=1)
        selected = next(row for row in source["observations"] if row["type"] == "ranking")
        source["observations"].append(dict(selected, step_id=step["id"], metric="m2"))
    original = deepcopy(source)
    notes = grouped_report_gaps([source], source["gaps"], ranking_focus="A")
    assert len(notes) == (1 if shared else 2)
    if shared:
        assert all(item in notes[0] for item in ("2家", "3家", "测试余额", "测试利润"))
        assert "乙行" not in notes[0] and "丙行" not in notes[0]
    else:
        assert any("测试利润" in item and "排名" not in item for item in notes)
    assert source == original
