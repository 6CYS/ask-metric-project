"""按生产回执的坐标和依赖边界验证问数交付。"""

from copy import deepcopy

import pytest
from test_analysis_report_claims import observation, report
from test_analysis_report_tables import ranking_source
from test_comparison_groups import FIRST, receipt
from test_report_comparison_delivery import peers, trend

from ask_metric.application.analysis_report_view import focused_sources
from ask_metric.application.verified_findings import comparison_groups
from ask_metric.core.errors import ApplicationError


def test_three_peers_and_independent_gap_keep_only_comparable_pairs():
    source = receipt(("A", FIRST, "1"), ("B", FIRST, "2"), ("C", FIRST, "3"))
    source["complete"] = False
    source["gaps"] = ["未返回"]
    source["tasks"] = [
        {"task_id": "aux", "status": "succeeded", "request": {"metric_codes": ["y"]}}
    ]
    source["evidence_items"].append({
        "ref": "g", "type": "gap", "missing_task_id": "aux", "display": "未返回",
    })
    assert [p["input_refs"] for p in comparison_groups(source)] == [
        ["f1", "f2"], ["f1", "f3"], ["f2", "f3"],
    ]


def test_focus_does_not_create_a_new_adjacent_pair():
    original = trend()
    view, = focused_sources([original], ["jun", "aug"])
    assert not comparison_groups(view)
    assert len(comparison_groups(original)) == 2


def test_all_points_in_a_note_do_not_cover_the_missing_interior_edge():
    source = trend()
    source["actual_dates"].append("2026-09-30")
    source["evidence_items"].append(dict(
        source["evidence_items"][-1], ref="sep", date="2026-09-30",
        value="1400000", display="1400000元",
    ))
    row = deepcopy(source["rows"][-1])
    row.update(stat_date="2026-09-30", metric_value="1400000元")
    source["rows"].append(row)
    source["row_count"] += 1
    note = observation("四期从未回落。", "jun", "jul", "aug", "sep")
    note["comparisons"] = [
        {"input_refs": pair, "measure": "value", "relation": "lt"}
        for pair in (["jun", "jul"], ["aug", "sep"])
    ]
    result = report(
        "{{jun}}、{{jul}}、{{aug}}、{{sep}}。", source=source,
        explicit_comparison_values=True, interpretations=[note],
    )
    assert result["interpretation_issues"] == {"1": "comparison"}
    assert note["text"] not in result["public_answer"]


@pytest.mark.parametrize("mode", ["org", "org_unit", "day", "rank"])
@pytest.mark.parametrize("swapped", [True, False])
def test_columns_and_ranking_use_original_cell_identity(mode, swapped):
    formats = []
    if mode.startswith("org"):
        source, titles, refs = peers(), ["甲机构", "乙机构"], ["total", "second_total"]
    elif mode == "day":
        source, titles, refs = trend(), ["2026-06-30", "2026-07-31"], ["jun", "jul"]
    else:
        source, titles, refs = (
            ranking_source(), ["测试甲农村商业银行", "测试乙农村商业银行"], ["rank-1", "rank-2"],
        )
        formats = [{"ref": ref, "kind": "ranking"} for ref in refs]
    if mode == "org_unit":
        titles = [v + "（万元）" for v in titles]
    if swapped:
        refs.reverse()
    cells = "|".join("{{" + r + "}}" for r in refs)
    text = "|" + "|".join(titles) + "|\n|---|---|\n|" + cells + "|"
    try:
        # 万元表头须与实际展示一致。历史原值协议及错标单位由跨版本对照单测覆盖。
        result = report(
            text, source=source, value_formats=formats, explicit_comparison_values=mode == "org_unit"
        )
    except ApplicationError as error:
        assert swapped and error.code in ("ANALYSIS_REPORT_REFERENCE", "ANALYSIS_REPORT_NUMBER")
    else:
        if swapped:
            assert result["partial_analysis"] and "|---|" not in result["public_answer"]
        else:
            assert "|---|" in result["public_answer"]


def test_authorized_trend_requires_the_interior_when_a_note_omits_one_point():
    source = trend()
    for ref, day, value in [("sep", "2026-09-30", "1300000"), ("oct", "2026-10-31", "1400000")]:
        source["actual_dates"].append(day)
        source["evidence_items"].append(dict(
            source["evidence_items"][0], ref=ref, date=day, value=value, display=value + "元",
        ))
        source["rows"].append(dict(source["rows"][0], stat_date=day, metric_value=value + "元"))
        source["row_count"] += 1
    source["requested_end"] = "2026-10-31"
    note = observation("首段和末段各有回升。", "jun", "jul", "sep", "oct")
    note["comparisons"] = [
        {"input_refs": pair, "measure": "value", "relation": "lt"}
        for pair in (["jun", "jul"], ["sep", "oct"])
    ]
    result = report(
        "{{jun}}、{{jul}}、{{aug}}、{{sep}}、{{oct}}。", source=source,
        explicit_comparison_values=True, interpretations=[note],
    )
    assert note["text"] in result["public_answer"]
    assert result["partial_analysis"] and result["missing_comparison_count"] == 2


def test_no_silent_inversion_by_the_numeric_placeholder():
    from test_analysis_report_claims import evidence

    with pytest.raises(ApplicationError) as exc:
        report("总额不曾增加{{total_mom|change}}。", source=evidence("-30000"))
    assert exc.value.code == "ANALYSIS_REPORT_NUMBER"


@pytest.mark.parametrize("notes", [None, [], [observation("可核对客户结构。", "jun")]])
def test_axis_is_not_trimmed_by_the_conclusions_in_the_answer(notes):
    result = report(
        "甲机构余额从{{jun}}到{{aug}}，一路向上。", source=trend(),
        explicit_comparison_values=True, interpretations=notes, presentation={"profile": "trend"},
    )
    assert result["partial_analysis"] and result["missing_comparison_count"] == 2
    # 核实完整授权时间轴和最终文字。省略中间点不会使首尾比较变成持续上涨。
    points = sorted(
        (a["date"], int(a["value"])) for a in result["evidence_items"] if a["type"] == "fact"
    )
    assert [value for _, value in points] == [1000000, 1500000, 1200000]
    assert "一路向上" not in result["public_answer"]
    assert result["report"]["requirement_coverage"][0]["status"] != "covered"


@pytest.mark.parametrize("reverse", [False, True])
def test_independent_note_may_reuse_both_sides_of_a_checked_comparison(reverse):
    refs = ("total", "second_total")
    comparison = observation("甲机构余额低于乙机构。", *refs, relation="lt")
    advice = observation("两家可分别核对大额存款到期结构。", *refs)
    notes = [comparison, advice]
    result = report(
        "甲机构{{total}}，乙机构{{second_total}}。", source=peers(),
        explicit_comparison_values=True, interpretations=notes[::-1] if reverse else notes,
    )
    assert not result.get("interpretation_issues")
    assert all(note["text"] in result["public_answer"] for note in notes)


@pytest.mark.parametrize("axis", ["机构", "时点"])
def test_broken_comparison_never_owns_independent_advice(axis):
    if axis == "机构":
        source, refs = peers(), ("total", "second_total")
        draft = "甲机构{{total}}，乙机构{{second_total}}。"
    else:
        source, refs = trend(), ("jun", "jul")
        draft = "依次为{{jun}}、{{jul}}和{{aug}}。"
    advice = observation("建议单独核对结转明细。", *refs)
    wrong = observation("前者的余额更高。", *refs, relation="gt")
    for notes in ([wrong, advice], [advice]):
        result = report(
            draft, source=source, explicit_comparison_values=True, interpretations=notes,
        )
        assert advice["text"] in result["public_answer"]
        assert wrong["text"] not in result["public_answer"]
        assert result["partial_analysis"] and result["missing_comparison_count"]
        assert result["report"]["requirement_coverage"][0]["status"] != "covered"


def test_observation_basis_in_the_proof_is_per_metric_and_independent_of_grammar():
    from test_inquiry_report_claims import checked_summary, paired

    source = paired()
    metric = source["metric_descriptors"][0]
    metric.update(semantic_status="catalog_only", description="非累计指标")
    for wording in ("这里报的是本年累计值。", "该指标为本年累计值。"):
        for draft, notes in [
            ("当日余额{{total}}。" + wording, None),
            ("当日余额{{total}}。", [observation(wording, "total")]),
        ]:
            _, result = checked_summary(draft, source, insights=notes)
            assert result["comparison_path"][0]["date_role"] == "observation_only"
            assert result["interpretation_verification"] == "pending"
            assert result["result_completeness"] != "complete"
    metric.update(semantic_status="verified", value_basis="本年累计", frequency="monthly")
    _, result = checked_summary("当日余额{{total}}。这里报的是本年累计值。", source)
    assert result["comparison_path"][0]["value_basis"] == "本年累计"
    assert result["comparison_path"][0]["frequency"] == "monthly"
