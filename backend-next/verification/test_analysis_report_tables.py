"""排名表的序号与行归属契约；合成回执仅用于隔离校验。"""

import pytest
from test_analysis_filter import ranked_source
from test_analysis_report_claims import institution_evidence, report

from ask_metric.core.errors import ApplicationError


def ranking_source():
    source = institution_evidence()
    step = source["plan"]["steps"][0]
    step.update(method="ranking", position="bottom", top_n=2)
    facts = [atom for atom in source["evidence_items"] if atom["ref"] in {"total_mom", "other_mom"}]
    for fact in facts:
        fact["fact_id"] = "fact-" + fact["ref"]
    inputs = [fact["ref"] for fact in facts]
    for rank, fact in enumerate(facts, 1):
        ref = f"rank-{rank}"
        source["observations"].append({
            "ref": ref, "type": "ranking", "metric": "total_mom", "step_id": "s1",
            "rank": rank, "position": "bottom", "date": fact["date"],
            "org_code": fact["org_code"], "fact_refs": [fact["fact_id"]],
            "comparison_fact_refs": [item["fact_id"] for item in facts],
        })
        source["evidence_items"].append({
            "ref": ref, "type": "observation", "judgment_kind": "ranking",
            "rank": rank, "position": "bottom", "date": fact["date"],
            "org_code": fact["org_code"], "input_refs": inputs, "step_ids": ["s1"],
            "display": f"本次机构集合内后序第{rank}位：{fact['org_name']}。",
        })
    return source


def table(first_rank="1", first_ref="total_mom", header="排名（后序）"):
    return (
        f"| {header} | 机构 | 各项存款余额较上月 |\n"
        "|---|---|---|\n"
        f"| {first_rank} | 测试甲农村商业银行 | {{{{{first_ref}}}}} |\n"
        "| 2 | 测试乙农村商业银行 | {{other_mom}} |"
    )


def test_verified_ranking_table_preserves_ordinals_and_includes_rank_evidence():
    result = report(table(), source=ranking_source())
    assert "| 1 | 测试甲农村商业银行 | -3.25亿元 |" in result["report"]["summary"]
    refs = set(result["report"]["body_evidence"][0]["evidence_refs"])
    assert {"rank-1", "rank-2", "total_mom", "other_mom"} <= refs


def cited_table(**kwargs):
    return table(**kwargs).replace("{{total_mom}}", "-3.25亿元{{total_mom|cite}}").replace(
        "{{other_mom}}", "-1.50亿元{{other_mom|cite}}"
    )


def test_cited_values_use_the_same_verified_ranking_as_display_references():
    result = report(cited_table(), source=ranking_source())
    assert "| 1 | 测试甲农村商业银行 | -3.25亿元 |" in result["report"]["summary"]
    refs = set(result["report"]["body_evidence"][0]["evidence_refs"])
    assert {"rank-1", "rank-2", "total_mom", "other_mom"} <= refs


@pytest.mark.parametrize("body", [
    cited_table(first_rank="2"),
    cited_table(header="排名（前序）"),
    cited_table(first_ref="other_mom"),
])
def test_citations_do_not_authorize_wrong_rank_direction_or_institution(body):
    with pytest.raises(ApplicationError) as caught:
        report(body, source=ranking_source())
    assert caught.value.code == "ANALYSIS_REPORT_NUMBER"


@pytest.mark.parametrize("missing_observation", [False, True])
def test_citations_require_rank_evidence_within_the_executed_top_n(missing_observation):
    source = ranking_source()
    if missing_observation:
        source["observations"] = []
    else:
        source["plan"]["steps"][0]["top_n"] = 1
    with pytest.raises(ApplicationError) as caught:
        report(cited_table(), source=source)
    assert caught.value.code == "ANALYSIS_REPORT_NUMBER"


@pytest.mark.parametrize("body,code", [
    (table(first_rank="2"), "ANALYSIS_REPORT_NUMBER"),
    (table(header="排名（前序）"), "ANALYSIS_REPORT_NUMBER"),
    (table(first_ref="personal"), "ANALYSIS_REPORT_NUMBER"),
])
def test_wrong_rank_direction_and_metric_remain_rejected(body, code):
    with pytest.raises(ApplicationError) as caught:
        report(body, source=ranking_source())
    assert caught.value.code == code


def test_table_requires_actual_ranking_observation():
    source = ranking_source()
    source["observations"] = []
    with pytest.raises(ApplicationError) as caught:
        report(table(), source=source)
    assert caught.value.code == "ANALYSIS_REPORT_NUMBER"






def test_ranking_for_another_date_cannot_authorize_table_ordinal():
    source = ranking_source()
    source["observations"][0]["date"] = "2026-08-26"
    with pytest.raises(ApplicationError) as caught:
        report(table(), source=source)
    assert caught.value.code == "ANALYSIS_REPORT_NUMBER"




def test_ranking_table_requires_a_fact_reference_in_its_row():
    body = "| 机构 | 排名 |\n|---|---|\n| 测试甲农村商业银行 | 1 |"
    with pytest.raises(ApplicationError) as caught:
        report(body, source=ranking_source())
    assert caught.value.code == "ANALYSIS_REPORT_NUMBER"


def test_natural_ordinal_does_not_create_implicit_ranking_evidence():
    result = report("测试甲农村商业银行位于本次后序第1位，{{total_mom}}。", source=ranking_source())
    assert "后序第1位" in result["report"]["summary"]
    refs = {ref for item in result["report"]["body_evidence"] for ref in item["evidence_refs"]}
    assert refs == {"total_mom"}


def ranked_detail_source():
    source = ranking_source()
    facts = [atom for atom in source["evidence_items"] if atom.get("fact_id")]
    source["columns"] = ["org_name", "metric_value"]
    source["rows"] = [
        {"metric_code": fact["metric_code"], "metric_name": fact["metric_name"],
         "org_code": fact["org_code"], "org_name": fact["org_name"], "stat_date": fact["date"],
         "metric_value": fact["display"], "value_role": "分析时点"}
        for fact in reversed(facts)
    ]
    return source


@pytest.mark.parametrize("position", ["top", "bottom"])
def test_brief_answer_delivers_all_signed_ranks_in_order_even_when_values_tie(position):
    source = ranked_detail_source()
    source["plan"]["steps"][0]["position"] = position
    for atom in source["evidence_items"]:
        if atom.get("fact_id"):
            atom.update(value="10", display="10元")
        if atom.get("judgment_kind") == "ranking":
            atom["position"] = position
    for item in source["observations"]:
        item["position"] = position
    for row in source["rows"]:
        row["metric_value"] = "10元"
    source["org_codes"].append("O3")
    source["org_names"].append("缺数机构")
    result = report("测试甲的观测值为{{total_mom}}。", source=source)
    assert "rank" in result["columns"]
    assert [(row["org_code"], row["rank"], row["rank_position"]) for row in result["rows"]] == [
        ("O1", 1, position), ("O2", 2, position),
    ]


def test_top_n_leaves_comparison_facts_outside_the_signed_list_unranked():
    source = ranked_detail_source()
    source["plan"]["steps"][0]["top_n"] = 1
    result = report("测试甲的观测值为{{total_mom}}。", source=source)
    assert [(row["org_code"], row.get("rank")) for row in result["rows"]] == [
        ("O1", 1), ("O2", None),
    ]


@pytest.mark.parametrize("disagreement", ["rank", "direction", "cohort"])
def test_conflicting_positions_or_comparison_populations_do_not_define_one_ranking(disagreement):
    source = ranked_detail_source()
    second = source["observations"][1]
    judgment = next(item for item in source["evidence_items"] if item["ref"] == second["ref"])
    if disagreement == "rank":
        second["rank"] = judgment["rank"] = 1
    elif disagreement == "direction":
        steps = source["plan"]["steps"]
        steps.append({**steps[0], "id": "s2", "position": "top"})
        second.update(position="top", step_id="s2")
        judgment.update(position="top", step_ids=["s2"])
    else:
        second["comparison_fact_refs"] = second["fact_refs"]
        judgment["input_refs"] = ["other_mom"]
        second["rank"] = judgment["rank"] = 1
    result = report("测试甲的观测值为{{total_mom}}。", source=source)
    assert "rank" not in result["columns"]
    assert all("rank" not in row for row in result["rows"])


def test_old_or_out_of_population_ordinals_do_not_assign_a_detail_rank():
    source = ranked_detail_source()
    source["observations"][0].pop("rank")
    source["observations"][1]["rank"] = 3
    source["plan"]["steps"][0]["top_n"] = 5
    next(item for item in source["evidence_items"] if item["ref"] == "rank-2")["rank"] = 3
    result = report("测试甲的观测值为{{total_mom}}。", source=source)
    assert "rank" not in result["columns"]
    assert all("rank" not in row for row in result["rows"])


@pytest.mark.parametrize("extra_fact", ["M-D", "M-A", "R-A"])
def test_rank_filter_draft_cannot_add_nonmembers_or_failed_members_to_details(extra_fact):
    _, _, _, source = ranked_source()
    filtered = next(o for o in source["observations"] if o["type"] == "filter")
    fact = next(a for a in source["evidence_items"] if a.get("fact_id") == extra_fact)
    body = "{{" + filtered["ref"] + "}}\n\n补充数值为{{" + fact["ref"] + "}}。"
    result = report(body, source=source)
    assert {row["org_code"] for row in result["rows"]} == {"B", "C"}
    assert "补充取值" not in result["public_answer"]


def test_rank_filter_retains_a_nonmember_with_an_independent_observation_requirement():
    _, _, _, source = ranked_source()
    filtered = next(o for o in source["observations"] if o["type"] == "filter")
    fact = next(a for a in source["evidence_items"] if a.get("fact_id") == "M-D")
    source["plan"]["requirements"].append({"id": "q2", "question": "另查丁行余额"})
    source["plan"]["steps"].append({"id": "observe", "method": "observe",
                                    "metric_refs": ["cash"], "answers": ["q2"]})
    fact["step_ids"].append("observe")
    body = "{{" + filtered["ref"] + "}}\n\n另查余额为{{" + fact["ref"] + "}}。"
    result = report(body, source=source)
    assert {(r["org_code"], r["metric_code"]) for r in result["rows"]} == {
        ("B", "M"), ("B", "R"), ("C", "M"), ("C", "R"), ("D", "M"),
    }
    assert "补充取值" not in result["public_answer"]
    assert result["report"]["summary"].count("另查余额为") == 1
    assert result["report"]["body_evidence"][1]["evidence_refs"] == [fact["ref"]]


def test_one_ranking_shared_by_two_filter_requirements_is_not_a_separate_requirement():
    from ask_metric.application.analysis_filter_report import companion_refs

    _, _, _, source = ranked_source()
    rank_step, filter_step = source["plan"]["steps"]
    rank_step["answers"] = ["q1", "q2"]
    source["plan"]["requirements"].append({"id": "q2", "question": "另一个榜内筛选"})
    source["plan"]["steps"].append({**filter_step, "id": "other_filter", "answers": ["q2"]})
    assert companion_refs(source) == (set(), set(), [])
