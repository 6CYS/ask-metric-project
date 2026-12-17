"""用真实交付函数验证普通对话可直接消费有顺序的事实，不靠模型重复抄表。"""

import pytest
from test_analysis_report_claims import observation, report
from test_report_comparison_delivery import peers
from test_required_relations import TARGET, deliver, single_goal_receipt

from ask_metric.core.errors import ApplicationError


@pytest.mark.parametrize("name", ["各项存款余额", "营业收入"])
def test_point_answer_and_preview_identify_the_metric_without_a_second_draft(name):
    source = single_goal_receipt(None)
    for metric in source["metric_descriptors"]:
        metric.update(name=name, base_name=name)
    for fact in source["evidence_items"]:
        fact.update(metric_name=name)
    options = dict(
        source=source,
        explicit_comparison_values=True,
        required_observations=[dict(TARGET, org_codes=["O1"])],
    )
    first = report("{{total}}", preview=True, **options)
    final = report("{{total}}", **options)
    assert first["preview_text"] == final["report"]["summary"]
    assert name in first["preview_text"] and "100万元" in first["preview_text"]
    assert not first.get("requires_full_summary")
    assert not final["partial_analysis"] and not final["narrative_repaired"]


@pytest.mark.parametrize("join", [" ", "\n\n"])
def test_selected_facts_keep_their_identity_and_authors_order_without_implying_a_relation(join):
    body = "{{second_total}}" + join + "{{total}}"
    result = deliver(peers(), body, order=False)
    summary = result["report"]["summary"]
    assert not result["partial_analysis"]
    assert summary.index("乙机构") < summary.index("300万元") < summary.index("甲机构")
    assert summary.index("甲机构") < summary.index("100万元")
    assert "高于" not in summary and "低于" not in summary
    missing = deliver(peers(), body)
    assert missing["missing_comparison_count"] == 1 and missing["partial_analysis"]


def test_model_can_prioritize_a_comparison_and_an_independent_investigation_without_a_table():
    question = "这种差异会不会与续作时点有关？"
    approach = "按到期日分组，核对续作前后的资金去向。"
    plan = {
        "purpose": "follow_up",
        "evidence_refs": ["total"],
        "investigation": {"question": question, "approach": approach},
    }
    order = {
        "evidence_refs": ["total", "second_total"],
        "comparisons": [{"input_refs": ["total", "second_total"], "measure": "value",
                         "relation": "lt"}],
    }
    result = deliver(peers(), "{{total}} {{second_total}}", [order, plan])
    assert "低于" in result["public_answer"]
    assert not result["partial_analysis"]
    assert result["report"]["investigations"][0]["question"] == question
    assert result["report"]["investigations"][0]["approach"] == approach
    opposite = deliver(
        peers(), "{{total}} {{second_total}}",
        [observation("甲更高", "total", "second_total", relation="gt"), plan],
    )
    assert opposite["partial_analysis"] and "甲更高" not in opposite["public_answer"]
    assert opposite["report"]["investigations"][0]["question"] == question


def test_free_text_cannot_be_treated_as_a_selection_or_count_as_the_requested_order():
    result = deliver(peers(), "{{total}} 无疑高于 {{second_total}}，多了999万元。")
    assert "无疑高于" not in result["public_answer"] and "999万元" not in result["public_answer"]
    assert result["partial_analysis"]
    with pytest.raises(ApplicationError) as err:
        deliver(peers(), "{{total}} {{unowned}}")
    assert err.value.code == "ANALYSIS_REPORT_REFERENCE"


@pytest.mark.parametrize("income", [True, False])
@pytest.mark.parametrize("diagnostic", [True, False])
def test_draft_feedback_is_not_an_unanswered_business_question(income, diagnostic):
    from test_required_relations import single_value_case

    options, name, value = single_value_case(income)
    ref = options["source"]["evidence_items"][0]["ref"]
    body = name + "为" + value + "。"
    options["presentation"] = {"profile": "diagnostic" if diagnostic else "brief"}
    control = report(body, **options)
    actual = report(
        body + "本期全辖排名第一。",
        interpretations=[observation("本期变化全部来自新增客户。", ref)],
        **options,
    )
    if not diagnostic:
        assert actual["unbound_paragraphs"] == [1]
    assert actual["invalid_interpretations"] == [1]
    assert actual["gaps"] == control["gaps"]
    for text in (actual["public_answer"], control["public_answer"]):
        assert name in text and "100万元" in text
        assert "第一" not in text and "新增客户" not in text
    assert actual["report"]["requirement_coverage"] == control["report"]["requirement_coverage"]
    assert actual["partial_analysis"] is diagnostic
    assert ("无法确认具体原因" in actual["public_answer"]) is diagnostic


@pytest.mark.parametrize("order", [True, False])
@pytest.mark.parametrize("bound", [True, False])
def test_draft_rejection_cannot_create_or_satisfy_a_comparison_goal(order, bound):
    relation = observation("两端比较", "total", "second_total", relation="lt")
    del relation["text"]
    notes = [relation] if bound else []
    body = "{{total}} {{second_total}}。另有额外支出987万元。"
    result = deliver(peers(), body, notes, order=order)
    missing = order and not bound
    assert result["partial_analysis"] is missing
    assert result["report"]["requirement_coverage"][0]["status"] == (
        "facts_only" if missing else "covered"
    )
    assert ("低于" in result["public_answer"]) is bound
    assert "987" not in result["public_answer"]
    assert result["unbound_paragraphs"] and bool(result["gaps"]) is missing


@pytest.mark.parametrize("join", [" ", "\n\n"])
@pytest.mark.parametrize("other,direction", [("3000000", "lt"), ("1000000", "eq"), ("500000", "gt")])
def test_verified_comparison_delivers_selected_operands_once(join, other, direction):
    relation = {
        "evidence_refs": ["total", "second_total"],
        "comparisons": [
            {"input_refs": ["total", "second_total"], "measure": "value", "relation": direction}
        ],
    }
    plan = {
        "purpose": "follow_up",
        "evidence_refs": ["total"],
        "investigation": {"question": "期限分布是否不同？", "approach": "核对各期限区间的明细。"},
    }
    body = "{{total}}" + join + "{{second_total}}"
    answer = deliver(peers(other), body, [relation, plan])
    report = answer["report"]
    assert not answer["partial_analysis"]
    assert report["summary"].count("万元") == 2
    assert {"lt": "低于", "gt": "高于", "eq": "相等"}[direction] in report["summary"]
    assert report["investigations"][0]["question"] == plan["investigation"]["question"]
    assert len(report["body_evidence"]) == 1
    pair = report["body_evidence"][0]
    assert set(pair.get("chart_refs", pair["evidence_refs"])) == {"total", "second_total"}


def test_an_actual_table_is_not_a_duplicate_of_a_comparison():
    relation = observation("两项对照", "total", "second_total", relation="lt")
    body = "|机构|各项存款余额|\n|---|---|\n|甲机构|{{total}}|\n|乙机构|{{second_total}}|"
    result = deliver(peers(), body, [relation])
    assert "低于" in result["public_answer"]
    assert "|甲机构|" in result["report"]["summary"]
    assert not result["partial_analysis"]


@pytest.mark.parametrize("mode", ["normal", "exhausted", "recovery", "history"])
@pytest.mark.parametrize("combined", [True, False])
def test_displayed_orders_do_not_need_separate_lists_or_displace_signed_findings(mode, combined):
    from test_analysis_report_sources import setup_report_sources
    from test_report_comparison_delivery import peer_changes

    from ask_metric.application.analysis_report import AnalysisReportRequest, compose_analysis_report

    sources, service, _ = setup_report_sources(1, "final")
    sources["run-1"] = peer_changes()[0]
    codes = ["total_mom", "personal_mom"]
    refs = [[code, "second_" + code] for code in codes]
    changes = [
        dict(input_refs=refs[0], measure="change", relation="lt"),
        dict(input_refs=refs[1], measure="change", relation="gt"),
    ]
    values = [r for group in refs for r in group]
    items = ([dict(evidence_refs=values, comparisons=changes)] if combined else [
        dict(evidence_refs=change["input_refs"], comparisons=[change]) for change in changes
    ])
    missing = mode in {"exhausted", "recovery"} and not combined
    if missing:
        items[0] = dict(evidence_refs=refs[0], comparisons=[dict(changes[0], relation="same")])
    answer = compose_analysis_report(service, object(), AnalysisReportRequest(
        run_refs=["run-1"], explicit_comparison_values=True,
        focus_refs=values if mode in {"history", "recovery"} else [],
        context_run_refs=["run-1"] if mode == "history" else [],
        summary="\n\n".join(" ".join("{{" + r + "|signed}}" for r in group) for group in refs),
        fallback=mode == "recovery", preserve_valid_conclusions=mode in {"recovery", "exhausted"},
        required_observations=[dict(TARGET, relation="order", metric_code=c) for c in codes],
        interpretations=items,
    ))
    data = answer["report"]
    assert data["summary"].count("低于") == data["summary"].count("高于") == 1
    assert ("同号" in data["summary"]) is missing
    assert data["summary"].count("万元") == (6 if missing else 4)
    anchors = {ref for p in data["body_evidence"] if "interpretation_index" not in p
               for ref in p["evidence_refs"]}
    assert anchors == set(values)
    assert not answer["partial_analysis"]
