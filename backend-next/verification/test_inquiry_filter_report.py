"""筛选结果在正式回答和恢复回答中都来自执行器的同一集合。"""

import pytest
from test_analysis_report_claims import evidence, report


def filtered_source(*, with_result=True):
    source = evidence()
    metric = source["metric_descriptors"][0]
    metric.update(unit="元")
    source.update(
        execution_mode="inquiry",
        metric_descriptors=[metric],
        org_codes=["A", "B"],
        org_names=["甲行", "乙行"],
        evidence_items=[],
        rows=[],
    )
    criterion = {"metric_ref": metric["binding_ref"], "operator": "gt", "value": "10", "unit": "元"}
    source["plan"]["steps"][0].update(
        method="filter", metric_refs=[metric["binding_ref"]], criteria=[criterion]
    )
    for code, name, amount in [("A", "甲行", "20"), ("B", "乙行", "8")]:
        source["evidence_items"].append(
            {
                "ref": code,
                "fact_id": code,
                "type": "fact",
                "metric_code": metric["code"],
                "metric_name": metric["name"],
                "org_code": code,
                "org_name": name,
                "date": "2026-08-27",
                "value": amount,
                "unit": "元",
                "display": amount + "元",
                "step_ids": ["s1"],
            }
        )
        source["rows"].append(
            {
                "metric_name": metric["name"],
                "org_name": name,
                "stat_date": "2026-08-27",
                "metric_value": amount + "元",
                "value_role": "分析时点",
            }
        )
    if with_result:
        text = "具备完整数据的2家机构中，1家满足存款余额超过10元，分别为甲行。"
        source["observations"] = [
            {
                "type": "filter",
                "ref": "matched",
                "step_id": "s1",
                "date": "2026-08-27",
                "criteria": [criterion],
                "matched_org_codes": ["A"],
                "covered_org_codes": ["A", "B"],
                "missing_org_codes": [],
                "count": 1,
                "fact_refs": ["A", "B"],
                "text": text,
            }
        ]
        source["evidence_items"].append(
            {
                "ref": "matched",
                "type": "observation",
                "judgment_kind": "filter",
                "input_refs": ["A", "B"],
                "step_ids": ["s1"],
                "display": text,
            }
        )
    else:
        source["complete"] = False
        source["gaps"] = ["查询结果被截断，无法确定符合条件的机构数。"]
        source["evidence_items"].append({"type": "gap", "ref": "g1", "display": source["gaps"][0]})
    return source


@pytest.mark.parametrize("fallback", [False, True])
def test_single_filter_delivers_executed_members_with_their_values(fallback):
    result = report("没有一家达标。{{B|cite}}", source=filtered_source(), fallback=fallback)
    summary = result["report"]["summary"]
    assert "1家满足" in summary and "甲行" in summary and "没有一家" not in summary
    assert {row["org_name"] for row in result["rows"]} == {"甲行"}
    assert "matched" in result["report"]["body_evidence"][0]["evidence_refs"]
    assert "| 甲行 |" in summary and "| 乙行 |" not in summary


@pytest.mark.parametrize("both_match", [False, True])
def test_filtered_rows_keep_the_signed_facts_of_distinct_same_name_organizations(both_match):
    source = filtered_source()
    source["org_names"] = ["同名支行", "同名支行"]
    for atom, row in zip(source["evidence_items"][:2], source["rows"], strict=True):
        atom["org_name"] = row["org_name"] = "同名支行"
    if both_match:
        source["observations"][0].update(matched_org_codes=["A", "B"], count=2)
        source["evidence_items"][1].update(value="18", display="18元")
        source["rows"][1]["metric_value"] = "18元"
    result = report("筛选结果{{matched|cite}}。", source=source)
    expected_values = ["20元", "18元"] if both_match else ["20元"]
    assert [row["metric_value"] for row in result["rows"]] == expected_values


def test_incomplete_filter_cannot_publish_definitive_zero():
    result = report("0家符合。{{B|cite}}", source=filtered_source(with_result=False))
    assert "0家符合" not in result["public_answer"]
    assert "无法确定" in result["public_answer"]
    assert result["partial_analysis"] and result["rows"] == []


def test_filter_with_no_facts_explains_why_there_is_no_count():
    source = filtered_source(with_result=False)
    source["rows"] = []
    source["evidence_items"] = [item for item in source["evidence_items"] if item["type"] == "gap"]
    result = report("{{g1}}", source=source, fallback=True)
    assert source["gaps"][0] in result["public_answer"]
    assert "无法确定" in result["public_answer"]
    assert result["partial_analysis"]


@pytest.mark.parametrize("method", ["observe", "filter"])
@pytest.mark.parametrize("fallback", [False, True])
def test_conflict_without_facts_uses_authorized_query_disclosure(method, fallback):
    from test_inquiry_empty_delivery import empty_delivery

    from ask_metric.application.analysis_report import compose_analysis_report

    source, service, request, snapshot = empty_delivery()
    source["has_fact_conflicts"] = True
    source["plan"]["steps"][0]["method"] = method
    conflict = "同批事实有冲突，请核对来源。"
    snapshot.evidence["data_conflict_notices"] = [conflict]
    request.fallback = fallback
    request.summary = "0家符合。"

    actor = object()
    result = compose_analysis_report(service, actor, request)
    service.tasks.get_task_result.assert_called_once_with("task-1", actor, limit=1)
    assert conflict in result["public_answer"]
    assert "0家符合" not in result["public_answer"]
    assert result["partial_analysis"]


@pytest.mark.parametrize("method", ["observe", "filter"])
def test_verified_empty_task_and_unfinished_task_keep_both_outcomes(method):
    from test_inquiry_empty_delivery import empty_delivery

    from ask_metric.application.analysis_report import compose_analysis_report

    source, service, request, _ = empty_delivery()
    source["plan"]["steps"][0]["method"] = method
    source["tasks"].append({"task_id": "task-2", "status": "failed"})
    source["inquiry_issues"] = [{"stage": "query", "status": "unfinished"}]
    source["gaps"] = ["其余机构取数未完成。"]
    request.fallback = False
    request.summary = "0家符合。"

    actor = object()
    result = compose_analysis_report(service, actor, request)
    service.tasks.get_task_result.assert_called_once_with("task-1", actor, limit=1)
    assert "没有查到记录" in result["public_answer"]
    assert source["gaps"][0] in result["public_answer"]
    assert "0家符合" not in result["public_answer"]
    assert result["partial_analysis"]


def test_finished_filter_judgment_links_the_accepted_and_rejected_facts():
    from test_analysis_comparison_calculation import comparison_fixture

    from ask_metric.domain.analysis_methods import AnalysisStep

    service, context, _, facts, _ = comparison_fixture("20", "8", unit="元", encoding=None)
    facts[1].update(role="current", date=facts[0]["date"], org_code="B", org_name="乙行")
    context["org_codes"].append("B")
    context["org_names"]["B"] = "乙行"
    step = AnalysisStep(
        id="s1",
        method="filter",
        metric_refs=["test-binding"],
        answers=["q1"],
        rationale="筛选",
        criteria=[{"metric_ref": "test-binding", "operator": "gt", "value": "10", "unit": "元"}],
    )
    context["payload"].plan.steps = [step]
    obs = {
        "type": "filter",
        "date": facts[0]["date"],
        "text": "1家达标",
        "count": 1,
        "fact_refs": [f["fact_id"] for f in facts],
        "matched_org_codes": ["A"],
        "covered_org_codes": ["A", "B"],
        "missing_org_codes": [],
        "criteria": [c.model_dump() for c in step.criteria],
    }
    context["state"]["completed_steps"]["s1"] = {
        "step_id": "s1",
        "answers": ["q1"],
        "facts": facts,
        "calculations": [],
        "observations": [obs],
        "tasks": [],
        "gaps": [],
    }
    atoms = service._finish(context)["evidence_items"]
    judgment = next(a for a in atoms if a["type"] == "observation")
    assert judgment.get("judgment_kind") == "filter"
    assert set(judgment["input_refs"]) == {a["ref"] for a in atoms if a["type"] == "fact"}


def test_supplemental_read_cannot_overwrite_a_signed_filter(monkeypatch):
    from copy import deepcopy

    import test_analysis_report_claims as report_fixture

    filtered = filtered_source()
    observed = deepcopy(filtered)
    observed.update(run_ref="run-2", observations=[])
    observed["evidence_items"] = [
        item for item in observed["evidence_items"] if item["type"] == "fact"
    ]
    observed["plan"]["steps"][0].update(method="observe")
    observed["plan"]["steps"][0].pop("criteria")
    original = report_fixture.compose_analysis_report

    def with_supplemental(service, actor, request):
        service.authorized_evidence = lambda _, ref: deepcopy(
            {"run-1": filtered, "run-2": observed}[ref]
        )
        request.run_refs = ["run-2", "run-1"]
        return original(service, actor, request)

    monkeypatch.setattr(report_fixture, "compose_analysis_report", with_supplemental)
    result = report("没有一家达标。{{B|cite}}", source=filtered)
    assert "1家满足" in result["public_answer"]
    assert "没有一家达标" not in result["public_answer"]


def test_formatting_sections_cannot_override_a_single_filter():
    result = report(
        "没有一家达标。{{B|cite}}",
        source=filtered_source(),
        sections=[
            {"title": "达标情况", "text": "没有一家达标。{{B|cite}}", "evidence_refs": ["B"]}
        ],
    )
    assert "1家满足" in result["public_answer"]
    assert "没有一家达标" not in result["public_answer"]


def test_focused_filter_keeps_missing_authorized_organizations_only_when_judgment_is_used():
    from ask_metric.application.analysis_report_view import focused_sources

    source = filtered_source()
    source["org_codes"].append("C")
    source["org_names"].append("丙行")
    source["observations"][0]["missing_org_codes"] = ["C"]
    judgment = focused_sources([source], ["matched"])[0]
    assert judgment["org_codes"] == ["A", "B", "C"]
    assert not judgment["complete"]
    values = focused_sources([source], ["A", "B"])[0]
    assert values["org_codes"] == ["A", "B"]
    assert not values["observations"]
