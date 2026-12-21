"""筛选结果在正式回答和恢复回答中都来自执行器的同一集合。"""

import pytest
from test_analysis_report_claims import evidence, report


@pytest.mark.parametrize("preview", [False, True])
def test_summary_only_filter_gives_count_without_supplementary_names(preview):
    result = report("{{matched}}", source=filtered_source(), summary_only=True, preview=preview)
    answer = result["preview_text" if preview else "public_answer"]
    assert "甲行" not in answer and "乙行" not in answer and "1家" in answer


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
    # 恢复只用签发的结论，正常对照说明不需要复述达标机构。
    draft = "没有一家达标。{{B|cite}}" if fallback else "建议核查乙行的流失原因。{{B|cite}}"
    result = report(draft, source=filtered_source(), fallback=fallback)
    summary = result["report"]["summary"]
    assert "1家满足" in summary and "甲行" in summary and "没有一家" not in summary
    assert {row["org_name"] for row in result["rows"]} == {"甲行"}
    assert "matched" in result["report"]["body_evidence"][-2]["evidence_refs"]
    if not fallback:
        assert summary.startswith("建议核查乙行的流失原因。")
    assert "| 甲行 |" in summary and "| 乙行 |" not in summary


@pytest.mark.parametrize("body", [
    "{{matched}}", "请留意缺失数据。{{matched|cite}}", "甲行余额为{{A}}。",
])
def test_filter_members_appear_once_when_detail_is_visible(body):
    source = filtered_source()
    source["observations"][0]["count_text"] = "具备完整数据的2家机构中，1家满足存款余额超过10元。"
    result = report(body, source=source)
    summary = result["report"]["summary"]
    assert summary.count("甲行") == 1 and summary.count("20元") == 1
    assert summary.count("1家满足存款余额超过10元") == 1
    assert {r["org_code"] for r in result["rows"]} == {"A"}
    if "|cite" in body:
        assert "请留意缺失数据" in summary
    compact = report("", source=source, fallback=True, fallback_summary=True)
    assert "甲行" in compact["report"]["summary"] and "| 机构 |" not in compact["report"]["summary"]


@pytest.mark.parametrize("outcome", ["matched", "no_match", "unverified"])
def test_timeout_summary_distinguishes_filter_outcomes(outcome):
    source = filtered_source(with_result=outcome != "unverified")
    if outcome == "no_match":
        observation = source["observations"][0]
        observation["criteria"][0]["value"] = "30"
        observation.update(count=0, matched_org_codes=[], text="具备完整数据的2家机构中，0家满足存款余额超过30元。")
        source["evidence_items"][-1]["display"] = observation["text"]
    result = report("", source=source, fallback=True, fallback_summary=True)
    summary = result["report"]["summary"]
    if outcome == "unverified":
        assert "无法确定达标机构和家数" in summary and source["gaps"][0] in summary
    else:
        assert source["observations"][0]["text"] in summary
        assert "matched" in result["report"]["body_evidence"][0]["evidence_refs"]
    assert "| 机构 |" not in summary
    assert result["row_count"] == (1 if outcome == "matched" else 0)
    if not result["row_count"]:
        assert "展开数据明细" not in summary


@pytest.mark.parametrize("explicit", [False, True])
def test_filter_explanation_does_not_expand_members_or_chart_to_all_candidates(explicit):
    draft = "{{matched}}\n\n可对照未入选机构的余额{{B}}进一步分析。"
    options = dict(source=filtered_source(), explicit_comparison_values=explicit)
    preview = report(draft, preview=True, **options)
    final = report(draft, **options)
    delta = report(draft.split("\n\n")[1], preview=True, **options)
    amount = "小于0.01万元" if explicit else "8元"
    explanation = f"可对照未入选机构的余额{amount}进一步分析。"
    assert delta["preview_text"] == explanation
    assert explanation in preview["preview_text"]
    assert preview["body_evidence"][0]["chart_refs"] == []
    assert final["report"]["body_evidence"][0]["chart_refs"] == []
    assert {row["org_name"] for row in final["rows"]} == {"甲行"}
    assert explanation in final["report"]["summary"]
    assert final["report"]["body_evidence"][1]["evidence_refs"] == ["B"]


@pytest.mark.parametrize("preview", [False, True])
@pytest.mark.parametrize("multiple_conditions", [False, True])
def test_filter_table_keeps_its_sources_and_only_skips_redundant_auto_charts(
    preview, multiple_conditions,
):
    source = filtered_source()
    if multiple_conditions:
        step = source["plan"]["steps"][0]
        observation = source["observations"][0]
        upper_bound = {**step["criteria"][0], "operator": "lt", "value": "30"}
        step["criteria"].append(upper_bound)
        observation["criteria"].append(upper_bound)
        observation["text"] = "2家机构中，1家满足存款余额大于10元且小于30元，分别为甲行。"
        source["evidence_items"][-1]["display"] = observation["text"]

    result = report("筛选结果{{matched|cite}}。", source=source, preview=preview)
    view = result if preview else result["report"]
    summary = view["preview_text" if preview else "summary"]
    assert summary.startswith("筛选结果。")
    assert view["body_evidence"][0]["chart_refs"] == []
    if preview:
        # 流式预览只渲染当前正文，完整名单在正式交付时补齐。
        assert "| 甲行 |" not in summary
        return
    assert summary.count(source["observations"][0]["text"]) == 1
    assert "| 甲行 |" in summary and "| 乙行 |" not in summary
    table = view["body_evidence"][2]
    assert table["evidence_refs"] == ["matched", "A"]
    assert table.get("chart_refs", table["evidence_refs"]) == (
        [] if multiple_conditions else ["matched", "A"]
    )
    assert view["presentation"].get("default_result_view") == (
        "table" if multiple_conditions else None
    )


@pytest.mark.parametrize("judgment", ["{{matched}}", "{{matched|cite}}", ""])
def test_displayed_matched_values_need_no_second_table(judgment):
    source = filtered_source()
    source["gaps"] = ["丙行缺少同日数据。"]
    source["complete"] = False
    draft = f"{judgment}甲行余额为{{{{A}}}}，建议跟踪后续变化。"
    result = report(draft, source=source)
    summary = result["report"]["summary"]
    assert summary.count("20元") == 1
    assert summary.count(source["observations"][0]["text"]) == 1
    assert "建议跟踪后续变化" in summary and "丙行缺少同日数据" in summary
    assert "| 机构 |" not in summary
    assert [row["org_name"] for row in result["rows"]] == ["甲行"]


def test_partly_displayed_match_still_includes_the_full_signed_table():
    source = filtered_source()
    source["observations"][0].update(matched_org_codes=["A", "B"], count=2)
    source["evidence_items"][1].update(value="18", display="18元")
    source["rows"][1]["metric_value"] = "18元"
    result = report("甲行余额为{{A}}，另可对照乙行。{{B|cite}}", source=source)
    assert "| 甲行 | 20元 |" in result["public_answer"]
    assert "| 乙行 | 18元 |" in result["public_answer"]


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
    assert "未取得可用数值" in result["public_answer"]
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
    result = report("没有一家达标。{{B|cite}}", source=filtered, fallback=True)
    assert "1家满足" in result["public_answer"]
    assert "没有一家达标" not in result["public_answer"]


@pytest.mark.parametrize("fallback", [False, True])
def test_formatting_sections_cannot_override_a_single_filter(fallback):
    rejected = "没有一家达标。{{B|cite}}"
    result = report(
        rejected if fallback else "乙行余额为{{B}}。",
        source=filtered_source(),
        fallback=fallback,
        sections=[{
            "title": "对照分析",
            "text": rejected if fallback else "建议核查乙行余额变化。{{B|cite}}",
            "evidence_refs": ["B"],
        }],
    )
    if not fallback:
        assert result["report"]["sections"] == [{
            "title": "对照分析", "text": "建议核查乙行余额变化。", "evidence_refs": ["B"],
        }]
        assert {row["org_code"] for row in result["rows"]} == {"A"}
    assert "1家满足" in result["public_answer"]
    assert "没有一家达标" not in result["public_answer"]


@pytest.mark.parametrize("value_text", ["", "乙行当天的存款余额为{{B}}。",
                                         "| 机构 | 存款 |\n|---|---|\n| 乙行 | {{B}} |"])
def test_single_filter_can_reuse_a_rejected_members_value_in_a_separate_answer(value_text):
    source = filtered_source()
    text = "建议另查乙行的客户结构。{{B|cite}}\n\n" + value_text
    result = report(text, source=source)
    summary = result["report"]["summary"]
    assert "1家满足" in summary and "分别为甲行" in summary
    assert "建议另查乙行的客户结构。" in summary
    assert "| 乙行 |" not in summary.split("分别为甲行。")[-1]
    assert ("8元" in summary) == bool(value_text)
    # 对照值可单独展示，只有独立查询步骤才能将它纳入结果明细。
    assert {r["org_name"] for r in result["rows"]} == {"甲行"}
    if value_text:
        assert "8元" in summary.split("分别为甲行。")[0]
        assert result["report"]["body_evidence"][1]["evidence_refs"] == ["B"]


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


@pytest.mark.parametrize("split", [False, True])
@pytest.mark.parametrize("fallback", [False, True])
def test_filter_and_independent_observation_both_answered(split, fallback):
    from copy import deepcopy
    from types import SimpleNamespace

    from ask_metric.application.analysis_report import (
        AnalysisReportRequest,
        compose_analysis_report,
    )

    source = filtered_source()
    sources = {"run-1": source}
    observation = {"id": "q2", "question": "乙行的存款具体是多少？"}
    step = {**source["plan"]["steps"][0], "id": "s2", "method": "observe", "answers": ["q2"]}
    step.pop("criteria")
    if split:
        separate = deepcopy(source)
        separate.update(run_ref="run-2", org_codes=["B"], org_names=["乙行"], observations=[],
                        evidence_items=[{**source["evidence_items"][1],
                                         "ref": "extra.B", "step_ids": ["s2"]}],
                        rows=[source["rows"][1]], row_count=1)
        separate["plan"].update(steps=[step], requirements=[observation])
        sources["run-2"] = separate
    else:
        source["plan"]["requirements"].append(observation)
        source["plan"]["steps"].append(step)
        source["evidence_items"][1]["step_ids"].append("s2")
    semantics = SimpleNamespace(resolve=lambda _: None, items={})
    service = SimpleNamespace(authorized_evidence=lambda _, ref: deepcopy(sources[ref]),
                              semantics=lambda _: semantics)
    text = "乙行存款为{{" + ("extra.B" if split else "B") + "}}。"
    if fallback:
        text = "没有一家达标。" + text
    result = compose_analysis_report(service, object(), AnalysisReportRequest(
        run_refs=list(sources), summary=text, fallback=fallback,
    ))
    assert "没有一家" not in result["public_answer"] and "1家满足" in result["public_answer"]
    assert "8元" in result["public_answer"] and "乙行" in result["public_answer"]
    assert {row["org_name"] for row in result["rows"]} == {"甲行", "乙行"}
    assert len(result["report"]["requirement_coverage"]) == 2
    assert all(r["status"] == "covered" for r in result["report"]["requirement_coverage"])


def test_separate_value_of_another_same_name_bank_survives_filter_projection():
    source = filtered_source()
    source["org_names"] = ["同名支行", "同名支行"]
    for atom, row in zip(source["evidence_items"][:2], source["rows"], strict=True):
        atom["org_name"] = row["org_name"] = "同名支行"
    # B 不在达标名单内，仅正文引用它时不扩展筛选明细。
    result = report("另一家取值为{{B}}。", source=source)
    assert {(row["org_code"], row["metric_value"]) for row in result["rows"]} == {
        ("A", "20元"),
    }
    assert "另一家取值为8元。" in result["public_answer"]
    assert "补充取值" not in result["public_answer"]


@pytest.mark.parametrize(("unit", "expected"), [(None, "20元"), ("万元", "200,000元")])
def test_signed_filter_renders_with_frozen_source_unit_or_legacy_yuan(unit, expected):
    source = filtered_source()
    metric = source["metric_descriptors"][0]
    metric.update(value_policy="source_raw_v1", unit=None)
    for fact in source["evidence_items"]:
        if fact["type"] == "fact":
            fact["unit"] = None
    if unit is not None:
        source["observations"][0]["source_units"] = {metric["binding_ref"]: unit}
    result = report("", source=source, fallback=True)
    assert expected in result["public_answer"]


@pytest.mark.parametrize("method, kind, text", [
    ("ranking", "ranking", "本次有数据的机构集合内前序第1位：甲行，取值20元。"),
    ("compare", "comparison", "甲行存款较上月末增加12元。"),
])
@pytest.mark.parametrize("with_analysis", [False, True])
def test_filter_judgment_and_separate_signed_method_survive_together(
    method, kind, text, with_analysis,
):
    source = filtered_source()
    source["plan"]["requirements"].append({"id": "q2", "question": "请另外给出比较结果"})
    step = {**source["plan"]["steps"][0], "method": method, "id": "s2", "answers": ["q2"]}
    step.pop("criteria")
    source["plan"]["steps"].append(step)
    src = {"type": kind, "step_id": "s2", "ref": "other", "text": text,
           "metric": source["metric_descriptors"][0]["code"], "fact_refs": ["A", "B"]}
    if method == "ranking":
        src.update(date="2026-08-27", org_code="A", rank=1, comparison_fact_refs=["A", "B"])
    else:
        base = {**source["evidence_items"][0], "ref": "base", "fact_id": "base", "step_ids": ["s2"],
                "date": "2026-07-31", "value": "8", "display": "8元"}
        source["evidence_items"].append(base)
        source["rows"].append({
            **source["rows"][0], "stat_date": base["date"],
            "metric_value": "8元", "value_role": "比较基期",
        })
        src["fact_refs"] = ["A", "base"]
    source["observations"].append(src)
    source["evidence_items"].append({"ref": "other", "type": "observation", "display": text,
                                     "step_ids": ["s2"], "input_refs": src["fact_refs"]})
    for atom in source["evidence_items"][:2]:
        if atom["ref"] in src["fact_refs"]:
            atom["step_ids"].append("s2")
    draft = (
        "{{matched}}\n\n建议核查甲行的客户集中度。{{other|cite}}"
        if with_analysis else "没有一家达标。{{B|cite}}"
    )
    result = report(draft, source=source, fallback=not with_analysis,
                    explicit_comparison_values=with_analysis)
    assert "没有一家" not in result["public_answer"] and "1家满足" in result["public_answer"]
    assert text in result["public_answer"]
    assert all(r["status"] == "covered" for r in result["report"]["requirement_coverage"])
    if with_analysis:
        summary = result["report"]["summary"]
        assert summary.count(source["observations"][0]["text"]) == 1
        assert summary.count(text) == 1
        assert "| 甲行 |" in summary and "| 乙行 |" not in summary
        assert summary.count("建议核查甲行的客户集中度。") == 1
        paragraphs = summary.split("\n\n")
        assert any(
            "other" in item["evidence_refs"]
            and "建议核查甲行" in paragraphs[item["paragraph"] - 1]
            for item in result["report"]["body_evidence"]
        )
