"""排名表的序号与行归属契约；合成回执仅用于隔离校验。"""

import pytest
from test_analysis_filter import ranked_source
from test_analysis_report_claims import evidence, institution_evidence, report

from ask_metric.application.analysis_execution import _with_ranking_counts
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


def ranked_amounts():
    source = ranking_source()
    source["plan"]["steps"][0]["top_n"] = 1
    source["org_codes"].append("O3")
    source["org_names"].append("缺数行")
    source["tasks"] = [{
        "status": "succeeded", "truncated": False, "task_id": "test",
        "request": {"metric_codes": ["total_mom"], "org_codes": source["org_codes"],
                    "time": {"start": "2026-08-27", "end": "2026-08-27"}},
    }]
    metric = next(m for m in source["metric_descriptors"] if m["code"] == "total_mom")
    metric["unit"] = "元"
    for field in ("observations", "evidence_items"):
        source[field] = [x for x in source[field] if x["ref"] != "rank-2"]
        for row in source[field]:
            if row["ref"] == "rank-1":
                # 旧回执已有家数，回读仍须从完整参评原值补算中位数。
                row["higher_count"] = 1
            if row.get("fact_id"):
                row.update(unit="元", step_ids=["s1"],
                           value="10000" if row["org_code"] == "O1" else "40000")
    return source


@pytest.mark.parametrize("preview", [True, False])
def test_ranking_statistics_exclude_missing_values_and_keep_peers_outside_top_n(preview):
    source = _with_ranking_counts(ranked_amounts())
    body = ("同日中位数{{rank-1|median}}，本行减中位数{{rank-1|difference_from_median}}，"
            "均值{{rank-1|mean}}，本行减均值{{rank-1|difference_from_mean}}。"
            "其余机构均值{{rank-1|mean_excluding_self}}，"
            "本行减该均值{{rank-1|difference_from_mean_excluding_self|signed}}。")
    result = report(body, source=source, preview=preview)
    text = result["preview_text"] if preview else result["report"]["summary"]
    assert text == ("同日中位数2.5万元，本行减中位数-1.5万元，均值2.5万元，本行减均值-1.5万元。"
                    "其余机构均值4万元，本行减该均值-3万元。")
    with pytest.raises(ApplicationError):
        report("同日中位数{{other_mom|median}}。", source=source, preview=preview)
    with pytest.raises(ApplicationError):
        report("同日中位数{{rank-1|median}}亿元。", source=source, preview=preview)


@pytest.mark.parametrize("preview", [False, True])
def test_rank_differences_allow_signed_or_absolute_presentation_only(preview):
    source = _with_ranking_counts(ranked_amounts())
    body = (
        "低于中位数{{rank-1|difference_from_median|magnitude}}万元，"
        "相对均值{{rank-1|difference_from_mean|signed}}，"
        "低于其余机构均值{{rank-1|difference_from_mean_excluding_self|magnitude}}。"
    )
    result = report(body, source=source, preview=preview)
    text = result["preview_text"] if preview else result["report"]["summary"]
    assert text == "低于中位数1.5万元，相对均值-1.5万元，低于其余机构均值3万元。"
    for field in ("mean|signed", "mean_excluding_self|signed", "median|magnitude",
                  "higher_count|magnitude", "difference_from_mean|magnitude|signed"):
        with pytest.raises(ApplicationError):
            report("{{rank-1|" + field + "}}", source=source, preview=preview)


def test_small_rank_difference_preserves_original_display_precision_in_magnitude():
    source = ranked_amounts()
    next(a for a in source["evidence_items"] if a["ref"] == "other_mom")["value"] = "10001"
    body = "低于均值{{rank-1|difference_from_mean|magnitude}}。"
    result = report(body, source=_with_ranking_counts(source))
    assert result["report"]["summary"] == "低于均值小于0.01万元。"
    body = "低于其余机构均值{{rank-1|difference_from_mean_excluding_self|magnitude}}。"
    result = report(body, source=_with_ranking_counts(source))
    assert result["report"]["summary"] == "低于其余机构均值小于0.01万元。"


def test_ranking_without_other_observations_cannot_quote_other_mean():
    source = ranked_amounts()
    other = next(row for row in source["evidence_items"] if row["ref"] == "other_mom")
    source["evidence_items"].remove(other)
    source["observations"][0]["comparison_fact_refs"].remove(other["fact_id"])
    rank = next(row for row in source["evidence_items"] if row["ref"] == "rank-1")
    rank["input_refs"].remove(other["ref"])
    checked = _with_ranking_counts(source)
    row = checked["observations"][0]
    assert row["mean"] == "1万元"
    assert "mean_excluding_self" not in row and "difference_from_mean_excluding_self" not in row
    with pytest.raises(ApplicationError):
        report("其他机构平均{{rank-1|mean_excluding_self}}。", source=checked)


def test_ratio_median_uses_unrounded_inputs_and_difference_in_percentage_points():
    source = ranked_amounts()
    metric = next(m for m in source["metric_descriptors"] if m["code"] == "total_mom")
    metric.update(unit="%", value_encoding="ratio", value_basis="当日数")
    for atom in source["evidence_items"]:
        if atom.get("fact_id"):
            atom.update(unit="%", value="0.01225" if atom["org_code"] == "O1" else "0.02445")
    result = _with_ranking_counts(source)
    row = result["observations"][0]
    assert row["median"] == "1.84%" and row["difference_from_median"] == "-0.61个百分点"
    assert "mean" not in row and "mean_excluding_self" not in row
    text = "同业中位数{{rank-1|median}}%，差值{{rank-1|difference_from_median}}个百分点。"
    rendered = report(text, source=result)["report"]["summary"]
    assert rendered == "同业中位数1.84%，差值-0.61个百分点。"
    absolute = "低于中位数{{rank-1|difference_from_median|magnitude}}个百分点。"
    assert report(absolute, source=result)["report"]["summary"] == "低于中位数0.61个百分点。"


def test_odd_group_uses_actual_middle_value_and_keeps_ties():
    source = ranked_amounts()
    other = next(row for row in source["evidence_items"] if row["ref"] == "other_mom")
    source["evidence_items"].append(dict(other, org_code="O3", ref="third", fact_id="third"))
    source["observations"][0]["comparison_fact_refs"].append("third")
    rank = next(row for row in source["evidence_items"] if row["ref"] == "rank-1")
    rank["input_refs"].append("third")
    row = _with_ranking_counts(source)["observations"][0]
    assert row["median"] == "4万元" and row["mean"] == "3万元"
    assert row["difference_from_median"] == "-3万元"
    assert row["higher_count"] == 2
    # 本行也与其中一家并列时，只剔除本行，仍保留另一家同值机构。
    other["value"] = "10000"
    row = _with_ranking_counts(source)["observations"][0]
    assert row["mean"] == "2万元" and row["mean_excluding_self"] == "2.5万元"
    assert row["difference_from_mean_excluding_self"] == "-1.5万元"


@pytest.mark.parametrize("issue", ["truncated", "missing_peer", "mixed_unit", "raw", "partial"])
def test_rechecked_ranking_does_not_reuse_outdated_statistics(issue):
    source = _with_ranking_counts(ranked_amounts())
    assert source["observations"][0]["median"] == "2.5万元"
    other = next(row for row in source["evidence_items"] if row["ref"] == "other_mom")
    if issue == "truncated":
        source["tasks"][0]["truncated"] = True
    elif issue == "missing_peer":
        source["evidence_items"].remove(other)
    elif issue == "mixed_unit":
        other["unit"] = "万元"
    elif issue == "raw":
        other["value_policy"] = "source_raw_v1"
    else:
        source["observations"][0]["comparison_fact_refs"].remove(other["fact_id"])
        rank = next(a for a in source["evidence_items"] if a["ref"] == "rank-1")
        rank["input_refs"].remove(other["ref"])
    checked = _with_ranking_counts(source)
    fields = {"median", "mean", "difference_from_mean", "difference_from_median",
              "mean_excluding_self", "difference_from_mean_excluding_self"}
    for item in checked["observations"] + checked["evidence_items"]:
        assert not fields & item.keys()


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


def test_text_list_numbers_are_not_ranks_and_cannot_authorize_amounts():
    source = evidence()
    source["execution_mode"] = "inquiry"
    checklist = (
        "余额{{total}}，请向经办部门索取资料。\n\n"
        "| 序号 | 资料 | 用途 |\n|---|---|---|\n"
        "| 1 | 期初明细 | 同期核对 |\n| 2 | 业务台账 | 核对汇总范围 |"
    )
    result = report(checklist, source=source)
    assert "期初明细" in result["public_answer"] and "业务台账" in result["public_answer"]
    assert not result["partial_analysis"]
    more = checklist + "\n| 3 | 余额999元 | 测算 |"
    partial = report(more, source=source)
    assert partial["partial_analysis"] and "999元" not in partial["public_answer"]
    assert "业务台账" in partial["public_answer"] and "期初明细" in partial["public_answer"]
    assert "经办部门" in partial["public_answer"] and "未核实" in partial["public_answer"]
    for header in ("名次", "排名", "余额"):
        with pytest.raises(ApplicationError):
            report(checklist.replace("序号", header), source=source)


@pytest.mark.parametrize("amount", ["320万元", "320 万元", "320.00万元"])
def test_checklist_can_refer_to_question_amount_without_reporting_it_as_a_fact(amount):
    source = evidence()
    source["execution_mode"] = "inquiry"
    source["plan"]["requirements"][0]["question"] = f"计划调整{amount}预算，先核对什么？"
    body = ("已查余额{{total}}，请核对以下资料。\n\n"
            "|资料|用途|\n|---|---|\n"
            "|调整320万元预算对应的审批单|核对适用范围|\n"
            "|320万元|未经查证的金额|\n"
            "|调整20万元预算的材料|仅尾数相同|\n"
            "|调整320亿元预算的材料|单位不同|\n"
            "|明细表|确认期间|")
    result = report(body, source=source)
    summary = result["report"]["summary"]
    assert "审批单" in summary and "提问金额" in summary and "明细表" in summary
    assert "20万" not in summary and "亿元" not in summary
    assert "未经查证" not in summary and "尾数" not in summary and "单位不同" not in summary
    assert result["report"]["body_evidence"][1]["evidence_refs"] == []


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
