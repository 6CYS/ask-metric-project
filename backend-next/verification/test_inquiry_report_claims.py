"""隔离验证自然正文、建议和对比归因使用同一份正式依据。"""

from copy import deepcopy

import pytest
from test_analysis_report_claims import deposit_change_source, report

from ask_metric.core.errors import ApplicationError


def paired():
    source = deposit_change_source("-30000", personal_day="2026-08-27")
    source.update(org_names=["甲机构", "乙机构"], org_codes=["O1", "O2"])
    source["actual_dates"] = ["2026-08-27", "2026-07-31"]
    facts = [a for a in source["evidence_items"] if a["type"] == "fact"]
    source["evidence_items"] = facts
    for fact in facts:
        fact["org_name"] = "甲机构"
        if fact["ref"] == "corporate":
            fact["date"] = "2026-07-31"
        other = dict(fact, org_name="乙机构", org_code="O2", ref="second_" + fact["ref"])
        if fact["ref"] == "total_mom":
            other.update(value="20000", display="20000元")
        source["evidence_items"] = [*source["evidence_items"], other]
    return source


def deliver(text, **kwargs):
    return report(text, source=paired(), explicit_comparison_values=True, **kwargs)


@pytest.mark.parametrize("literal", ["0.18亿元", "7万元", "5.8倍", "7个百分点", "2.1%"])
def test_repair_keeps_adjacent_facts_and_does_not_publish_unbound_suggestion(literal):
    opening = "甲机构各项存款余额为{{total}}。"
    claim = "乙机构各项存款余额较上月增加" + literal + "。"
    tail = "建议进一步核实统计范围。"
    draft = opening + "\n\n## 建议关注\n\n" + claim + tail
    answer = deliver(draft)
    body = answer["report"]["summary"]
    assert "100万元" in body and tail in body and "乙机构" not in body
    assert literal not in body and "1,800万元" not in body
    assert answer["partial_analysis"] and answer["narrative_repaired"]
    assert answer["report"]["requirement_coverage"][0]["status"] != "covered"
    assert body.startswith(deliver(draft, preview=True)["preview_text"])
    notes = answer["report"]["revision_notes"]
    assert notes and all(set(item) == {"before", "after", "reason"} for item in notes)
    assert not any(s in str(notes) for s in ("乙机构", "甲机构", literal, "{{", "second_"))


def test_multiple_directions_do_not_duplicate_scope_or_lose_following_analysis():
    draft = (
        "截至2026-08-27，甲机构各项存款余额{{total}}，乙机构{{second_total}}。"
        "较上月，甲机构减少{{total_mom}}、乙机构增加{{second_total_mom}}。"
        "两家变动方向不同。"
    )
    answer = deliver(draft)["report"]
    assert answer["summary"].count("2026-08-27") == 1
    assert "减少3万元" in answer["summary"] and "增加2万元" in answer["summary"]
    assert "两家变动方向不同。" in answer["summary"]
    assert answer["summary"] == deliver(draft, preview=True)["preview_text"]
    assert len(answer["body_evidence"]) == 1


@pytest.mark.parametrize(
    "bad",
    [
        "乙机构的各项存款余额当日数为{{total}}。",
        "甲机构的个人存款余额当日数为{{total}}。",
        "截至2026-07-31，甲机构各项存款余额为{{total}}。",
        "甲机构各项存款余额同比{{total_mom|change}}。",
        "甲机构的各项存款余额当日数为100万元{{second_total|cite}}。",
    ],
)
def test_wrong_prose_coordinates_are_not_accepted(bad):
    for preview in [True, False]:
        with pytest.raises(ApplicationError) as error:
            deliver(bad, preview=preview)
        assert error.value.code in {"ANALYSIS_REPORT_REFERENCE", "ANALYSIS_REPORT_NUMBER"}


def test_same_turn_compare_and_diagnose_uses_both_official_periods():
    source = deposit_change_source("-30000", personal_day="2026-08-27")
    source["evidence_items"] = [x for x in source["evidence_items"] if x["type"] == "fact"]
    # 月末正式口径与比较查询使用相同基期，才能把两项缺口合并。
    source.update(analysis_date="2026-08-31", actual_dates=["2026-08-31"])
    for atom in source["evidence_items"]:
        atom["date"] = "2026-08-31"
    metric = source["metric_descriptors"][1]
    metric["source_metric_code"] = "total"
    yearly = dict(
        metric, name="各项存款余额较同期", code="yoy", binding_ref="yoy", value_basis="较同期"
    )
    source["metric_descriptors"].append(yearly)
    fact = deepcopy(source["evidence_items"][1])
    fact.update(
        ref="yoy", metric_code="yoy", metric_name=yearly["name"], value="90000", display="90000元"
    )
    source["evidence_items"].append(fact)
    source["plan"]["steps"] = [
        dict(
            source["plan"]["steps"][0],
            method="compare",
            metric_refs=["total"],
            comparisons=["mom", "yoy"],
        ),
        dict(
            source["plan"]["steps"][0],
            id="s2",
            metric_refs=["yoy", "total_mom", "personal_mom", "personal", "corporate"],
        ),
    ]
    source.update(
        complete=False,
        gaps=[
            "各项存款余额当日数在2025-08-31、2026-07-31没有可用数据。",
            *[
                f"各项存款余额当日数缺少{day}的观测值，无法用两期取值计算2026-08-31与该日的差额。"
                for day in ("2025-08-31", "2026-07-31")
            ],
        ],
    )
    draft = (
        "余额{{total}}，同比{{yoy|change}}，环比{{total_mom|change}}。\n\n"
        "个人存款{{personal_mom|change}}直接导致总额变动。"
    )
    options = dict(
        source=source, explicit_comparison_values=True, presentation={"profile": "diagnostic"}
    )
    answer = report(draft, **options)
    body = answer["report"]["summary"]
    assert "直接导致" not in body and "无法确认具体原因" in body
    assert "较同期增加9万元" in body and "较上月减少3万元" in body
    assert "基期" in body and "复算" in body and len(answer["gaps"]) == 1
    assert body.count("测试机构") <= 1
    assert answer["report"]["requirement_coverage"][0]["status"] != "covered"
    assert body.startswith(report(draft, **options, preview=True)["preview_text"])

    for changes in ["{{total_mom|change}}", "{{yoy|change}}，{{total_mom|change}}"]:
        reduced = report(changes + "。个人存款{{personal_mom|change}}。", **options)
        summary = reduced["report"]["summary"]
        assert "较上月减少3万元" in summary and "反向" in summary
        assert ("较同期增加9万元" in summary) == ("yoy" in changes)
        assert "无法确认具体原因" in summary and "100万元" not in summary
        assert reduced["report"]["requirement_coverage"][0]["status"] == "facts_only"


@pytest.mark.parametrize(
    "bad",
    [
        "乙机构各项存款余额为{{personal}}。",
        "甲机构的各项存款余额为{{personal}}。",
        "甲机构的各项存款余额同比为{{total}}。",
        "甲机构各项存款余额环比减少{{second_total_mom|signed}}。",
        "乙机构各项存款余额较上月减少{{second_total_mom|signed}}。",
    ],
)
def test_basis_and_qualified_base_name_cannot_borrow_other_fact(bad):
    for preview in (True, False):
        with pytest.raises(ApplicationError):
            deliver(bad, preview=preview)
        answer = deliver("甲机构个人存款余额为{{personal}}。" + bad, preview=preview)
        body = answer["preview_text"] if preview else answer["report"]["summary"]
        assert "60万元" in body and body.count("万元") == 1


@pytest.mark.parametrize(
    "claim", ["建议增量1万亿元。", "上期为6.2亿元。", "上期{{total|cite}}（5亿元）。"]
)
@pytest.mark.parametrize("before", [True, False])
def test_table_does_not_exempt_adjacent_prose(claim, before):
    table = "|指标|值|\n|-|-|\n|个人|{{personal}}|"
    draft = "\n".join([claim, table] if before else [table, claim])
    answer = deliver(draft)
    body = answer["report"]["summary"]
    assert body.strip() == table.replace("{{personal}}", "60万元")
    assert answer["partial_analysis"]
    assert body == deliver(draft, preview=True)["preview_text"]


def test_value_cited_only_as_context_is_not_a_business_answer():
    assert (
        deliver("还需核实。{{total|cite}}")["report"]["requirement_coverage"][0]["status"]
        != "covered"
    )
    assert (
        deliver("甲机构各项存款余额为100万元{{total|cite}}。")["report"]["requirement_coverage"][0][
            "status"
        ]
        == "covered"
    )


def test_parallel_formal_changes_retain_analysis_and_remove_only_uncalculated_ratio():
    draft = (
        "甲机构各项存款余额{{total}}，乙机构{{second_total}}，甲约为乙的2.4倍；"
        "较上月分别减少{{total_mom}}和{{second_total_mom}}，两者方向不同。"
    )
    result = deliver(draft)
    assert result["partial_analysis"]
    answer = result["report"]
    assert "甲机构各项存款余额100万元，乙机构100万元" in answer["summary"]
    assert "分别减少3万元和增加2万元，两者方向不同" in answer["summary"]
    assert "倍" not in answer["summary"]
    assert answer["revision_notes"]


@pytest.mark.parametrize("truncated", [True, False])
def test_rank_gap_lists_only_merge_when_receipt_has_the_exact_missing_sample(truncated):
    from ask_metric.application.analysis_report_coverage import grouped_report_gaps

    source = paired()
    source["data_availability"] = {
        "queries": [
            {
                "missing_scope_truncated": truncated,
                "missing": [
                    {
                        "org_code": code,
                        "metric_code": "total",
                        "reason": "no_value",
                        "date": "2026-07-31",
                    }
                    for code in source["org_codes"]
                ],
            }
        ]
    }
    details = [
        f"{name}的各项存款余额当日数在2026-07-31未取得可用数值。" for name in source["org_names"]
    ]
    notes = details + [
        "各项存款余额当日数在2026-07-31有2家机构未取得有效值。排名仅覆盖实际有数据的机构。"
    ]
    grouped = grouped_report_gaps([source], notes)
    assert len(grouped) == (3 if truncated else 1)
    assert grouped_report_gaps([source], details) == details


def test_duplicated_literal_is_distinct_from_omitted_unverified_calculation():
    valid = deliver("甲机构各项存款余额{{total}}，即100万元。")
    invalid = deliver("甲机构各项存款余额{{total}}，约为上期2倍。")
    assert (
        valid["report"]["summary"] == invalid["report"]["summary"] == "甲机构各项存款余额100万元。"
    )
    assert invalid["partial_analysis"] and not valid["partial_analysis"]


@pytest.mark.parametrize("preview", [True, False])
def test_unconfirmed_observation_is_not_an_annual_or_monthly_accumulation(preview):
    source = paired()
    metric = source["metric_descriptors"][0]
    metric.update(semantic_status="catalog_only", value_basis="当日数")
    source["metric_descriptors"] = [metric]
    source["evidence_items"] = source["evidence_items"][:1]
    source["plan"]["steps"][0]["metric_refs"] = [metric["binding_ref"]]
    body = (
        "报表日期属于第三季度。当日余额{{total}}。\n\n该指标属于**本年累计**口径。"
        "因此，{{total}} 反映的是**自2026年年初至8月27日的累计金额**。\n\n可核实原始报表。"
    )
    result = report(body, source=source, explicit_comparison_values=True, preview=preview)
    text = result["preview_text"] if preview else result["report"]["summary"]
    assert "第三季度" in text and "100万元" in text and "可核实原始报表" in text
    assert "本年累计" not in text and "年初至" not in text and "累计起点" in text
    if preview:
        assert result["requires_full_summary"]
    else:
        assert result["partial_analysis"] and result["report"]["revision_notes"]
    for note in (
        "无法确定是否为月度累计值。",
        "需核实累计起点。",
        "无法核实自2026年年初至8月27日的累计金额。",
    ):
        ok = report("当日余额{{total}}。" + note, source=source, explicit_comparison_values=True)
        assert note in ok["report"]["summary"]
    metric["description"] = "非累计指标"
    alternative = body.replace("属于**本年累计**口径", "按本年累计口径统计")
    unverified = report(
        alternative, source=source, explicit_comparison_values=True, preview=preview
    )
    text = unverified["preview_text"] if preview else unverified["report"]["summary"]
    assert "本年累计" not in text and "累计起点" in text
    metric.update(semantic_status="verified", value_basis="本年累计", frequency="monthly")
    metric["description"] = "以本年年初为起点，采用本年累计口径。"
    known = report(body, source=source, explicit_comparison_values=True)
    assert "本年累计" in known["report"]["summary"]


def test_repeated_formal_scope_projects_as_one_comparison_not_two_lists():
    text = "各项存款余额变化分别为{{total_mom}}（{{second_total_mom}}）。"
    answer = deliver(text)["report"]["summary"]
    assert answer.count("各项存款余额") == 1
    assert "甲机构减少3万元" in answer and "乙机构增加2万元" in answer


@pytest.mark.parametrize("preview", [True, False])
def test_coordinate_scope_survives_prefixes_and_possessive_phrasing(preview):
    source = paired()
    other = next(a for a in source["evidence_items"] if a["ref"] == "second_total")
    other.update(value="3000000", display="3000000元")
    opts = dict(source=source, preview=preview, explicit_comparison_values=True)
    for text in (
        "就乙机构而言，各项存款余额当日数为{{total}}。",
        "从报表看，截至2026-07-31，甲机构各项存款余额为{{total}}。",
        "乙机构的各项存款余额为{{total}}的水平。",
        "数据中乙机构的各项存款余额为{{total}}。",
        "从报表看，截至2026年7月31日，甲机构各项存款余额为{{total}}的水平。",
    ):
        with pytest.raises(ApplicationError):
            report(text, **opts)
    for text in (
        "就乙机构而言，各项存款余额当日数为{{second_total}}。",
        "与乙机构比较，甲机构的各项存款余额为{{total}}。",
        "按统计报表，截至2026年8月27日，甲机构各项存款余额为{{total}}。",
        "甲机构的各项存款余额为{{total}}的水平。",
    ):
        report(text, **opts)


@pytest.mark.parametrize(
    ("day", "queried", "same"),
    [
        ("2026-04-30", "2026-03-30", False),
        ("2026-02-28", "2026-01-28", False),
        ("2026-04-18", "2026-03-18", False),
        ("2026-05-31", "2026-04-30", True),
    ],
)
def test_baseline_notice_only_merges_identical_verified_dates(day, queried, same):
    from datetime import date

    from ask_metric.application.analysis_execution import missing_comparison_baseline
    from ask_metric.application.analysis_report_coverage import comparison_gaps

    source = deposit_change_source("-30000")
    base, change = source["metric_descriptors"][:2]
    source["metric_descriptors"] = [base, change]
    source["plan"]["steps"] = [
        dict(
            source["plan"]["steps"][0],
            method="compare",
            metric_refs=["total"],
            comparisons=["mom"],
        )
    ]
    source["evidence_items"] = [
        dict(a, date=day) for a in source["evidence_items"] if a["ref"] in {"total", "total_mom"}
    ]
    source["gaps"] = [missing_comparison_baseline(base["name"], day, date.fromisoformat(queried))]
    notes = comparison_gaps([source], {"total_mom"})
    assert ("无法独立复算" in notes[0]) == same
    if not same:
        assert notes == source["gaps"]
