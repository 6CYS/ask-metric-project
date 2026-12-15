"""隔离验证自然正文、建议和对比归因使用同一份正式依据。"""

from copy import deepcopy

import pytest
from test_analysis_report_claims import deposit_change_source, observation, report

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
    assert "| 指标 | 当期值 | 同比变动 | 环比变动 |" in body
    assert "| 各项存款余额 | 100万元 | 增加9万元 | 减少3万元 |" in body
    assert "基期" in body and "复算" in body and len(answer["gaps"]) == 1
    assert body.count("测试机构") <= 1
    assert answer["report"]["requirement_coverage"][0]["status"] != "covered"
    assert body.startswith(report(draft, **options, preview=True)["preview_text"])

    for changes in ["{{total_mom|change}}", "{{yoy|change}}，{{total_mom|change}}"]:
        reduced = report(changes + "。个人存款{{personal_mom|change}}。", **options)
        summary = reduced["report"]["summary"]
        assert "环比变动" in summary and "减少3万元" in summary
        assert "个人存款余额" in summary and "反向" not in summary
        assert ("增加9万元" in summary) == ("yoy" in changes)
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
    # Python 不裁决自然语言，预览必须等待，原稿中的口径主张不能当成已核定事实。
    if preview:
        assert result["requires_full_summary"] and result["requires_text_check"]
    else:
        assert result["comparison_path"][0]["date_role"] == "observation_only"
        assert result["interpretation_verification"] == "pending"
        assert result["result_completeness"] != "complete"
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
    assert "可核实原始报表" in text
    if preview:
        assert unverified["requires_text_check"]
    else:
        assert unverified["comparison_path"][0]["date_role"] == "observation_only"
        assert unverified["interpretation_verification"] == "pending"
    metric.update(semantic_status="verified", value_basis="本年累计", frequency="monthly")
    metric["description"] = "以本年年初为起点，采用本年累计口径。"
    known = report(body, source=source, explicit_comparison_values=True)
    assert "本年累计" in known["report"]["summary"]
    assert known["comparison_path"][0]["value_basis"] == "本年累计"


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


def checked_summary(draft, source=None, *, insights=None):
    options = dict(source=source or paired(), explicit_comparison_values=True,
                   interpretations=insights)
    answer = report(draft, **options)
    text = answer["report"]["summary"]
    preview = report(draft, preview=True, **options)["preview_text"]
    assert text.endswith(preview) if insights else text == preview
    return text, answer


def direction_note(text, relation):
    return observation(text, "total_mom", "second_total_mom", measure="change", relation=relation)


@pytest.mark.parametrize("mode", ["", "|change"])
@pytest.mark.parametrize("separator", ["，", "。"])
def test_parallel_change_conclusion_uses_both_signs(mode, separator):
    draft = (
        "甲较上月减少{{total_mom}}，而乙则回升{{second_total_mom}}" + separator + "请核对客户结构。"
    ).replace("}}", mode + "}}")
    note = direction_note("两家变动方向相反。", "opposite")
    correct, _ = checked_summary(draft, insights=[note])
    assert "而乙则回升2万元" in correct and "减少3万元" in correct
    assert "两家变动方向相反。" in correct
    wrong, result = checked_summary(draft, insights=[direction_note("两家变动方向一致。", "same")])
    assert "方向一致" not in wrong and "方向相反" not in wrong
    assert result["invalid_interpretations"] == [1] and result["report"]["revision_notes"]
    question = "两家变动方向是否一致？"
    assert question in checked_summary(draft + question)[0]


@pytest.mark.parametrize(
    ("change", "day", "expected"),
    [("-20000", "2026-08-27", "一致"), ("0", "2026-08-27", "持平"), ("20000", "2026-07-31", "")],
)
def test_conclusion_distinguishes_flat_and_non_comparable_values(change, day, expected):
    source = paired()
    other = next(a for a in source["evidence_items"] if a["ref"] == "second_total_mom")
    other.update(value=change, display=change + "元", date=day)
    draft = "甲{{total_mom|change}}，乙{{second_total_mom|change}}。"
    notes = [direction_note("两者方向相反。", "opposite"), direction_note("两家方向一致。", "same"),
             observation("乙机构持平。", "second_total_mom", measure="change", relation="eq")]
    body, result = checked_summary(draft, source, insights=notes)
    assert "方向相反" not in body and "减少3万元" in body
    assert ("方向一致" in body) == (expected == "一致")
    assert ("乙机构持平。" in body) == (expected == "持平")
    assert 1 in result["invalid_interpretations"]


@pytest.mark.parametrize("basis", ["本年累计值", "年初至今累计值", "季度累计口径"])
def test_accumulation_requires_evidence_for_the_referenced_metric_only(basis):
    source = paired()
    source["metric_descriptors"][0].update(semantic_status="catalog_only", description="非累计指标")
    source["metric_descriptors"][2].update(semantic_status="verified", value_basis=basis)
    unknown = "各项存款余额{{total}}。该指标为" + basis + "。"
    known = "个人存款余额{{personal}}。该指标为" + basis + "。"
    note = "建议对照原报表。"
    text, result = checked_summary(unknown + note + known, source)
    proof = {fact["ref"]: fact for fact in result["comparison_path"]}
    assert proof["total"]["date_role"] == "observation_only"
    assert proof["personal"]["value_basis"] == basis
    assert "100万元" in text and "60万元" in text and note in text
    assert result["interpretation_verification"] == "pending"
    assert result["result_completeness"] != "complete"
    for statement in (
        "该指标不是" + basis + "。",
        "该指标是否为" + basis + "？",
        "这是" + basis + "吗？",
    ):
        text, _ = checked_summary("各项存款余额{{total}}。" + statement, source)
        assert statement in text and "累计起点" not in text


@pytest.mark.parametrize("unit", ["人", "家机构", "户", "台"])
def test_uncited_counts_cannot_be_borrowed_from_other_facts(unit):
    for claim in ["本次涉及123" + unit + "。", "余额{{total}}（123" + unit + "）。",
                  "本次涉及一百二十三" + unit + "。"]:
        body, result = checked_summary("余额{{total}}。" + claim)
        assert "123" not in body and "一百二十三" not in body
        assert "100万元" in body and result["partial_analysis"]


def test_sample_count_uses_distinct_valid_organizations_in_one_scope():
    draft = "截至2026-08-27，本次覆盖2家机构。甲{{total}}，乙{{second_total}}。"
    assert "覆盖2家机构" in checked_summary(draft)[0]
    assert "2人" not in checked_summary(draft.replace("2家机构", "2人"))[0]
    source = paired()
    source["evidence_items"] = [a for a in source["evidence_items"] if a["org_code"] == "O1"]
    assert "2家机构" not in checked_summary("本次覆盖2家机构。甲{{total}}。", source)[0]


def test_adjacent_subject_counts_and_period_clarification():
    source = paired()
    source["metric_descriptors"][0].update(semantic_status="catalog_only")
    for note in ("这个数是年初至今累计值。", "该值为本年累计数。"):
        _, result = checked_summary("当日余额{{total}}。" + note, source)
        assert result["comparison_path"][0]["date_role"] == "observation_only"
        assert result["interpretation_verification"] == "pending"
    for note in (
        "这个数是否为本年累计值？",
        "该值并非本年累计数。",
        "还需核实这个数是本年累计值还是当日值。",
    ):
        assert note in checked_summary("当日余额{{total}}。" + note, source)[0]
    draft = "过去3个月，截至2026年8月27日，余额{{total}}。业务覆盖123个客户。"
    text, _ = checked_summary(draft)
    assert "3个月" in text and "123个" not in text


def period_source(values, *, question=None, units=None, comparison="", overrides=None):
    source = paired()
    base, change = source["metric_descriptors"][:2]
    source["metric_descriptors"] = [base]
    source["plan"]["steps"] = [
        dict(
            source["plan"]["steps"][0],
            method="compare",
            metric_refs=["total"],
            comparisons=["mom", "yoy"],
        ),
        dict(source["plan"]["steps"][0], id="s2", method="observe", metric_refs=[]),
    ]
    anchor, template = source["evidence_items"][:2]
    if question:
        source["plan"]["requirements"][0]["question"] = question
    source["evidence_items"] = [anchor]
    draft = "尚无依据的推断直接导致了总额变化。"
    for basis, amounts in values.items():
        for ref, amount in amounts.items():
            code = ref + basis
            unit = (units or {}).get(ref, "元")
            name = base["base_name"] if ref == "total" else ref
            metric = dict(
                change,
                code=code,
                binding_ref=code,
                source_metric_code=ref,
                unit=unit,
                base_name=name,
                name=name + basis,
                value_basis=basis,
            )
            source["metric_descriptors"].append(metric)
            source["plan"]["steps"][1]["metric_refs"].append(code)
            source["evidence_items"].append(
                dict(
                    template,
                    ref=code,
                    metric_code=code,
                    value=amount,
                    unit=unit,
                    display=amount + unit,
                    metric_name=metric["name"],
                )
            )
            if overrides and code in overrides:
                source["evidence_items"][-1].update(overrides[code])
            draft += "{{" + code + "|change}}"
    return source, draft + "。" + comparison


def period_diagnosis(values, *, insights=None, **kwargs):
    source, draft = period_source(values, **kwargs)
    options = dict(
        source=source,
        explicit_comparison_values=True,
        presentation={"profile": "diagnostic"},
        interpretations=insights,
    )
    result = report(draft, **options)
    body = result["report"]["summary"]
    preview = report(draft, preview=True, **options)["preview_text"]
    assert preview in body if insights else body.startswith(preview)
    assert "直接导致" not in body
    if not insights:
        assert "无法确认具体原因" in body
    assert {a["ref"] for a in source["evidence_items"][1:]} <= {
        r for block in result["report"]["body_evidence"] for r in block["evidence_refs"]
    }
    return body


def add_change_rate(source, code, value):
    metric = next(m for m in source["metric_descriptors"] if m["code"] == code)
    fact = next(f for f in source["evidence_items"] if f["ref"] == code)
    rate = code + "增幅"
    name = metric["name"] + "增幅"
    source["metric_descriptors"].append(
        dict(metric, code=rate, binding_ref=rate, name=name, unit="%",
             value_basis=metric["value_basis"] + "增幅", value_encoding="ratio")
    )
    source["plan"]["steps"][1]["metric_refs"].append(rate)
    source["evidence_items"].append(
        dict(fact, metric_code=rate, metric_name=name, unit="%", ref=rate, value=value,
             display=value, value_encoding="ratio")
    )
    return rate


@pytest.mark.parametrize(("with_detail", "missing"), [("较同期", "环比"), ("较上月", "同比")])
def test_two_baselines_keep_rates_and_distinguish_missing_detail(with_detail, missing):
    values = {"较同期": {"total": "-40000"}, "较上月": {"total": "20000"}}
    values[with_detail]["业务甲"] = "-30000"
    source, draft = period_source(values)
    for basis, value in (("较同期", "-0.04"), ("较上月", "0.02")):
        code = "total" + basis
        rate = add_change_rate(source, code, value)
        draft += "{{" + rate + "}}"
    draft += "两期由业务甲直接导致，合计贡献123亿元。"
    options = dict(
        source=source, explicit_comparison_values=True, presentation={"profile": "diagnostic"}
    )
    answer = report(draft, **options)
    text = answer["report"]["summary"]
    assert text.startswith(report(draft, preview=True, **options)["preview_text"])
    assert text.count("减少4万元") == text.count("增加2万元") == 1
    assert "直接导致" not in text and "123亿元" not in text and "业务甲" in text
    assert missing + "分项" in text and text.count("分项") == 1
    by_ref = [set(p["evidence_refs"]) for p in answer["report"]["body_evidence"]]
    for basis in values:
        code = "total" + basis
        assert any({code, code + "增幅"} <= refs for refs in by_ref[:-1])
    assert "4%" in text and "2%" in text


def test_segmented_diagnosis_aligns_partial_rates_by_metric_and_period():
    values = {
        "较同期": {"total": "-40000", "甲项": "30000", "乙项": "-50000"},
        "较上月": {"total": "10000", "甲项": "20000", "乙项": "60000"},
    }
    for k in "丙丁戊己":
        values["较同期"][k + "项"] = "-5000"
        values["较上月"][k + "项"] = "10000"
    source, draft = period_source(values)
    draft = "## 变动说明\n\n" + draft + "\n\n### 对照\n\n"
    for code, value in (("total较同期", "-0.04"), ("total较上月", "0.02"),
                        ("甲项较上月", "0.03"), ("乙项较同期", "-0.05")):
        draft += "{{" + add_change_rate(source, code, value) + "}}。"
    draft += "甲项贡献了123亿元，直接导致总额变化。"
    opts = dict(
        source=source, explicit_comparison_values=True, presentation={"profile": "diagnostic"}
    )
    answer = report(draft, **opts)
    text = answer["report"]["summary"]
    assert text.startswith(report(draft, preview=True, **opts)["preview_text"])
    scope, table, *notes = text.split("\n\n")
    assert "甲机构" in scope and "2026-08-27" in scope
    assert "| 同比变动 | 同比变动率 | 环比变动 | 环比变动率 |" in table
    assert "| 各项存款余额 | 减少4万元 | -4% | 增加1万元 | 2% |" in table
    assert len(table.splitlines()) == 9
    assert "| 甲项 | 增加3万元 | — | 增加2万元 | 3% |" in table
    assert "| 乙项 | 减少5万元 | -5% | 增加6万元 | — |" in table
    assert all("甲项" not in note and "乙项" not in note for note in notes)
    assert "贡献" not in text and "直接导致" not in text and "123亿元" not in text
    assert {f["ref"] for f in source["evidence_items"][1:]} == set(
        answer["report"]["body_evidence"][1]["evidence_refs"]
    )


def test_child_rate_keeps_its_own_change_and_cannot_move_to_another_baseline():
    source, draft = period_source({"较同期": {"total": "10000", "甲项": "-20000"}})
    rate = add_change_rate(source, "甲项较同期", "-0.05")
    draft += "{{" + rate + "}}"
    opts = dict(
        source=source, explicit_comparison_values=True, presentation={"profile": "diagnostic"}
    )
    text = report(draft, **opts)["report"]["summary"]
    assert "| 指标 | 同比变动 | 同比变动率 |" in text and "| 甲项 | 减少2万元 | -5% |" in text
    assert "环比" not in text and text.count("-5%") == 1
    for mismatch in ({"base_date": "2026-07-31"}, {"comparison_role": "difference"}):
        variant = deepcopy(source)
        variant["evidence_items"][-1].update(mismatch)
        mixed = report(draft, **{**opts, "source": variant})["report"]["summary"]
        assert "| 指标" not in mixed and "甲项较同期增幅" in mixed


@pytest.mark.parametrize("question", ["重点看丙项的变动", "不用举丙项的例子", "为什么变化？"])
def test_uneven_observations_keep_selected_facts_without_inferring_focus_from_labels(question):
    values = {
        "较同期": {"total": "-40000", "甲项": "-20000", "乙项": "-80000", "丙项": "-50000"},
        "较上月": {"total": "10000"},
    }
    body = period_diagnosis(values, question=question)
    assert "| 甲项 | 减少2万元 | — |" in body
    assert "| 乙项 | 减少8万元 | — |" in body
    assert "| 丙项 | 减少5万元 | — |" in body
    assert "环比分项" in body and "贡献" not in body
    values["较同期"] = dict(reversed(values["较同期"].items()))
    assert body == period_diagnosis(values, question=question)
    values["较同期"]["乙项"] = "20000"
    mixed = period_diagnosis(values)
    assert "其他指标也均减少" not in mixed and "| 乙项 | 增加2万元 | — |" in mixed


def test_diagnosis_compares_the_same_material_changes_separately_without_inferring_contributions():
    body = period_diagnosis(
        {
            "较同期": {
                "total": "-40000",
                "指标甲": "-90000",
                "指标乙": "-30000",
                "指标丙": "-70000",
            },
            "较上月": {"total": "-20000", "指标乙": "80000", "指标丙": "-10000", "指标甲": "60000"},
        },
        comparison="指标甲环比增加{{指标甲较上月|change}}，但指标乙环比增加{{指标乙较上月|change}}更多，证明了人为干预。",
        insights=[observation("指标甲、乙环比都增加，乙增得更多。", "指标甲较上月", "指标乙较上月",
                              measure="change", relation="lt")],
    )
    opening, org, table, *_ = body.split("\n\n")
    assert opening == "指标甲、乙环比都增加，乙增得更多。" and "甲机构" in org
    assert "| 同比变动 | 环比变动 |" in table
    assert "| 指标甲 | 减少9万元 | 增加6万元 |" in table
    assert "| 指标乙 | 减少3万元 | 增加8万元 |" in table
    # 草稿只明确比较了环比。没有下钻分组时，不借此指定同比重点。
    assert "重点核对" not in body and "减少得比" not in opening
    assert "人为干预" not in body and "贡献" not in body and "指标丙" in body


@pytest.mark.parametrize(("a", "b"), [("-30000", "10000"), ("0", "10000"), ("30000", "30000")])
def test_diagnosis_does_not_force_a_larger_increase_or_decrease(a, b):
    body = period_diagnosis({"较上月": {"total": "20000", "指标甲": a, "指标乙": b}})
    assert "更大" not in body and "指标甲" in body and "指标乙" in body


@pytest.mark.parametrize("extra", ["", "余额{{total}}，"])
def test_comparison_clause_has_local_evidence_and_keeps_its_qualifier(extra):
    draft = (
        "甲机构较上月减少{{total_mom}}，"
        + extra
        + "乙机构增加{{second_total_mom}}。"
    )
    body, result = checked_summary(draft, insights=[
        direction_note("两家变动方向一致。", "same"),
        direction_note("两家方向相反，需关注。", "opposite"),
    ])
    assert result["invalid_interpretations"] == [1]
    assert "方向相反，需关注。" in body and "方向一致" not in body
    assert "减少3万元" in body and "增加2万元" in body


def test_sample_size_does_not_authorize_a_count_of_clients():
    body, _ = checked_summary("甲机构余额{{total}}。样本覆盖2家机构。业务覆盖2家贷款客户。")
    assert "样本覆盖2家机构" in body and "贷款客户" not in body


def test_direction_groups_keep_requested_values_and_do_not_compare_mixed_units():
    values = {
        "较上月": {
            "total": "-10000",
            "甲项": "70000",
            "乙项": "-60000",
            "丙项": "30000",
            "丁项": "20000",
            "戊项": "10000",
        }
    }
    text = period_diagnosis(values, question="上月相比重点看戊项")
    assert "两项变动方向相反" not in text  # 无配对依据，不能把两个峰值签成一组。
    assert "另有3项增加" not in text and "| 戊项 | 增加1万元 |" in text
    values["较上月"]["乙项"] = "60000"
    for unit in ({"total": "万元"}, {"甲项": "万元"}):
        mixed = period_diagnosis(values, units=unit)
        assert "额更大" not in mixed and "甲项" in mixed and "乙项" in mixed


@pytest.mark.parametrize("unit", ["人", "家", "户", "个"])
def test_cited_count_has_to_match_the_signed_unit(unit):
    source = paired()
    source["metric_descriptors"][0].update(unit=unit, quantity_kind="count")
    for fact in source["evidence_items"]:
        if fact["metric_code"] == "total":
            fact.update(unit=unit, value="123", display="123" + unit)
    body, _ = checked_summary("数量为123" + unit + "{{total|cite}}。", source)
    assert "123" + unit in body


def test_authorized_ordinal_and_ranking_count_remain_available():
    from test_analysis_report_tables import amount_ranking

    from ask_metric.application.analysis_execution import _with_ranking_counts

    source = _with_ranking_counts(amount_ranking())
    source["execution_mode"] = "inquiry"
    body, _ = checked_summary("本次后序第1名{{rank-1}}，另有{{rank-1|higher_count}}更高。", source)
    assert "第1名" in body and "家更高" in body


def test_unrelated_peaks_do_not_nominate_an_explanation_or_override_a_verified_comparison():
    values = {
        "较同期": {"total": "-40000", "甲项": "-30000", "乙项": "-20000", "其他": "-90000000"},
        "较上月": {"total": "-30000", "甲项": "40000", "乙项": "60000", "其他": "20000000"},
    }
    body = period_diagnosis(values)
    assert "更大" not in body and "另有" not in body
    comparison = "甲项环比增加，但乙项环比增加得更多。"
    insight = observation(comparison, "甲项较上月", "乙项较上月", measure="change", relation="lt")
    body = period_diagnosis(values, insights=[insight])
    assert comparison in body
    assert "其他的增加额" not in body and "其他的减少额" not in body
    assert "重点核对" not in body and "| 同比变动 |" in body
    for bogus in (
        observation(
            "甲项比自身增加更多。", "甲项较上月", "甲项较上月", measure="change", relation="gt"
        ),
        observation(
            "两者可以合并计算。", "甲项较上月", "乙项较同期", measure="change", relation="gt"
        ),
        observation("甲项环比减少。", "甲项较上月", measure="change", relation="lt"),
        observation(
            "乙项增加得更少。", "甲项较上月", "乙项较上月", measure="change", relation="gt"
        ),
    ):
        text = period_diagnosis(values, insights=[bogus])
        assert bogus["text"] not in text
    mixed = period_diagnosis(
        values,
        insights=[insight],
        overrides={
            "甲项较上月": {"base_date": "2026-07-01"},
            "乙项较上月": {"base_date": "2026-07-31"},
        },
    )
    assert "更多" not in mixed and "更大" not in mixed and "| 指标" not in mixed


def test_diagnosis_single_scope_and_missing_base_label_keep_the_actual_values():
    source = paired()
    source["metric_descriptors"][2].pop("base_name")
    step = source["plan"]["steps"][0]
    source["plan"]["steps"] = [
        dict(step, method="compare", metric_refs=["total"], comparisons=["mom"]),
        dict(step, id="s2"),
    ]
    draft = "总项{{total_mom|change}}，个人{{personal|signed}}。"
    opts = dict(
        source=source, explicit_comparison_values=True, presentation={"profile": "diagnostic"}
    )
    text = report(draft, **opts)["report"]["summary"]
    assert "甲机构" in text and "2026-08-27" in text
    assert "60万元" in text and "减少3万元" in text and "| 指标" not in text


def test_diagnosis_uses_the_unique_related_sibling_pair_without_draft_wording():
    from types import SimpleNamespace

    from ask_metric.application.analysis_lineage import _observation_pair

    keys = {k: (k, k) for k in "abcdefgz"}
    edges = [
        {"parent": "a", "children": ["bridge", "z"], "usage": "navigation_only"},
        {"parent": "bridge", "children": ["b", "e"]},
        {"parent": "b", "children": ["c", "d"]},
        {"parent": "g", "children": ["d", "f"]},  # 不在主项的下钻路径。
    ]
    semantics = SimpleNamespace(
        source_bases={v: [k] for k, v in keys.items()},
        discovery_relations=lambda: edges,
    )
    visible = set(keys.values()) - {keys["e"]}
    expected = ((keys["c"], keys["d"]), keys["b"])
    assert _observation_pair(semantics, visible, keys["a"]) == expected
    edges.append({"parent": "bridge", "children": ["g"]})
    assert _observation_pair(semantics, visible, keys["a"]) == ((), None)
    edges[-1]["kind"] = "ratio"
    assert _observation_pair(semantics, visible, keys["a"]) == expected
    assert _observation_pair(semantics, visible - {keys["c"]}, keys["a"]) == ((), None)


def test_direct_change_keeps_qualified_followup_and_multi_sentence_signs():
    statement = "甲机构的各项存款余额较上月减少{{total_mom}}，建议核实业务明细。"
    assert "建议核实业务明细" in checked_summary(statement)[0]
    for separator in ("。", "。\n\n"):
        body = "甲机构较上月减少{{total_mom}}。乙机构则增加{{second_total_mom}}" + separator
        text, result = checked_summary(body, insights=[direction_note("两家方向一致。", "same")])
        assert "方向一致" not in text and "方向相反" not in text
        assert result["invalid_interpretations"] == [1] and "增加2万元" in text


def test_dated_outlook_cannot_relabel_report_day_or_erase_a_caution():
    first = "甲机构余额{{total}}。"
    for claim in ("预计2026-09-30余额为{{total}}。", "预计至2026年9月末，余额为{{total}}。"):
        body, result = checked_summary(first + claim + "目前无法判断后续走势。")
        assert "预计" not in body and body.count("100万元") == 1
        assert result["partial_analysis"] and "无法判断后续走势" in body


def test_preview_requires_context_when_scope_or_direction_can_carry_over():
    preview = deliver("甲机构{{total_mom}}。", preview=True)
    assert preview["requires_full_summary"]


@pytest.mark.parametrize(("other", "direction"), [("3000000", "低于"), ("800000", "高于")])
def test_unsupported_peer_gap_keeps_the_verified_order_only(other, direction):
    source = paired()
    second = next(f for f in source["evidence_items"] if f["ref"] == "second_total")
    second.update(value=other, display=other + "元")
    text = "甲机构余额{{total}}、乙机构{{second_total}}，两家相差123万元。"
    note = observation("前者" + direction + "后者。", "total", "second_total",
                       relation="lt" if direction == "低于" else "gt")
    result, report_result = checked_summary(text, source, insights=[note])
    assert "123万" not in result and "前者" + direction + "后者" in result
    assert report_result["partial_analysis"]
    second["date"] = "2026-07-31"
    assert "前者" not in checked_summary(text, source, insights=[note])[0]
    mismatch = text.replace("second_total", "second_personal")
    assert "前者" not in checked_summary(mismatch, source, insights=[note])[0]


@pytest.mark.parametrize("word", ["高于", "低于"])
def test_unverified_gap_does_not_leave_a_contradictory_peer_order(word):
    source = paired()
    second = next(f for f in source["evidence_items"] if f["ref"] == "second_total")
    second.update(value="3000000", display="3000000元")
    for a, b in (("{{total}}", "{{second_total}}"),
                 ("100万元{{total|cite}}", "300万元{{second_total|cite}}")):
        note = observation("甲机构" + word + "乙机构。", "total", "second_total",
                           relation="gt" if word == "高于" else "lt")
        text, result = checked_summary(
            f"甲机构余额{a}，乙机构{b}，两家相差123万元。", source, insights=[note]
        )
        assert (
            "高于" not in text
            and text.count("低于") == int(word == "低于")
            and "123万元" not in text
        )
        assert "100万元" in text and "300万元" in text and result["partial_analysis"]


def test_change_wrong_direction_does_not_keep_the_inference():
    text, _ = checked_summary("甲机构的各项存款余额较上月增加{{total_mom}}，表明规模扩张。")
    assert "减少3万元" in text and "扩张" not in text


def test_same_statement_with_previous_subject_does_not_lose_the_qualifier():
    text, _ = checked_summary(
        "甲机构较上月减少{{total_mom}}。乙机构较上月增加{{second_total_mom}}。",
        insights=[direction_note("两家方向相反，需关注。", "opposite")],
    )
    assert "两家方向相反，需关注" in text


def test_navigation_table_uses_only_fact_identities_and_no_draft():
    from types import SimpleNamespace

    from ask_metric.application.analysis_lineage import period_observations

    values = {
        "较同期": {"total": "-5", "分组": "-4", "甲项": "-9", "乙项": "-5", "旁项": "-9000"},
        "较上月": {"total": "-1", "分组": "-2", "甲项": "4", "乙项": "6", "旁项": "9000"},
    }
    source, _ = period_source(values)
    metrics = {m["code"]: m for m in source["metric_descriptors"]}
    facts = source["evidence_items"]
    presentations = {f["ref"]: {"verified_amount": True, "unit": "元"} for f in facts}
    semantics = SimpleNamespace(
        source_bases={
            (m["source_metric_code"], m["base_name"]): [m["source_metric_code"]]
            for m in metrics.values()
        },
        discovery_relations=lambda: [
            {"parent": "total", "children": ["过渡"]},
            {"parent": "过渡", "children": ["分组"]},
            {"parent": "分组", "children": ["甲项", "乙项"]},
        ],
    )
    # 表格生成不再接收模型草稿。打乱取值顺序也应保留同一份按正式期间对齐的事实。
    tables = set()
    for ordered in (facts, list(reversed(facts))):
        [table] = period_observations(
            ordered, metrics, facts[:1], presentations, semantics=semantics
        )
        assert len(table["text"].splitlines()) == 6 and "旁项" not in table["text"]
        assert "| 甲项 | — | {{甲项较同期|change}} | {{甲项较上月|change}} |" in table["text"]
        assert "| 乙项 | — | {{乙项较同期|change}} | {{乙项较上月|change}} |" in table["text"]
        assert "导致" not in table["text"] and "得更多" not in table["text"]
        tables.add(table["text"])
    assert len(tables) == 1
    # 导航只决定对照重点。两期有正式差额、仅一期有增幅的其他指标也应留在表内。
    rate = add_change_rate(source, "旁项较同期", "-0.09")
    metrics[rate] = source["metric_descriptors"][-1]
    presentations[rate] = {"kind": "ratio", "unit": "%"}
    [table] = period_observations(
        facts, metrics, facts[:1], presentations, semantics=semantics,
    )
    assert len(table["text"].splitlines()) == 7
    assert (
        "| 旁项 | — | {{旁项较同期|change}} | {{旁项较同期增幅|signed}} | {{旁项较上月|change}} |"
        in table["text"]
    )
    assert rate in table["evidence_refs"]


def test_repeated_formal_amounts_compare_changes_without_reprinting_or_claiming_cause():
    source = paired()
    item = next(f for f in source["evidence_items"] if f["ref"] == "personal_mom")
    prefix = (
        "各项存款余额较上月{{total_mom|change}}。\n\n个人存款余额较上月{{personal_mom|change}}。"
    )
    refs = ["total_mom", "personal_mom"]
    bad = observation("前项降幅小于后项，导致经营恶化。", *refs, measure="rate", relation="lt")
    for value, greater, smaller, relation in (
        ("-10000", "各项存款余额", "个人存款余额", "gt"),
        ("-50000", "个人存款余额", "各项存款余额", "lt"),
    ):
        item.update(value=value, display=value + "元")
        note = observation(f"{greater}的减少额大于{smaller}的减少额。", *refs,
                           measure="magnitude", relation=relation)
        note["comparisons"].append({"input_refs": refs, "measure": "change", "relation": "same"})
        text, result = checked_summary(prefix, source, insights=[bad, note])
        assert text.count("3万元") == 1
        assert note["text"] in text and result["invalid_interpretations"] == [1]
        assert "降幅" not in text and "经营恶化" not in text
        assert set(result["report"]["body_evidence"][0]["evidence_refs"]) == set(refs)
    for mismatch in (
        {"date": "2026-07-31"},
        {"base_date": "2026-07-31"},
        {"value": "50000", "display": "50000元"},
    ):
        variant = deepcopy(source)
        next(f for f in variant["evidence_items"] if f["ref"] == "personal_mom").update(mismatch)
        assert "减少额大于" not in checked_summary(prefix, variant, insights=[note])[0]
    first_use, _ = checked_summary("两项分别为{{total_mom}}、{{personal_mom}}。", source)
    assert "3万元" in first_use and "5万元" in first_use


@pytest.mark.parametrize("mode", ["", "|change", "|signed"])
@pytest.mark.parametrize("word", ["大于", "小于"])
def test_repeated_order_uses_the_amounts_even_when_both_directions_are_correct(mode, word):
    source = paired()
    child = next(f for f in source["evidence_items"] if f["ref"] == "personal_mom")
    child.update(value="-50000", display="-50000元")
    prefix = (
        "各项存款余额较上月{{total_mom|change}}。\n\n个人存款余额较上月{{personal_mom|change}}。"
    ).replace("|change", mode)
    claim = observation("前者的减少额" + word + "后者。", "total_mom", "personal_mom",
                        measure="magnitude", relation="gt" if word == "大于" else "lt")
    text, result = checked_summary(prefix, source, insights=[claim])
    assert (claim["text"] in text) == (word == "小于")
    assert result.get("invalid_interpretations", []) == ([1] if word == "大于" else [])
    assert text.count("3万元") == text.count("5万元") == 1
    child.update(value="-30000", display="-30000元")
    equal, _ = checked_summary(prefix, source, insights=[claim])
    assert "大于" not in equal and "小于" not in equal


@pytest.mark.parametrize(
    ("value", "word", "expected", "signed"),
    [
        ("-0.0731", "降幅", "降幅为7.31%", "-7.31%"),
        ("0.043", "增幅", "增幅为4.3%", "4.3%"),
        ("0.043", "降幅", "增幅为4.3%", "4.3%"),
        ("-0.0731", "增幅", "降幅为7.31%", "-7.31%"),
        ("0", "降幅", "变动率为0%", "0%"),
    ],
)
@pytest.mark.parametrize("mode", ["", "|signed", "|change"])
def test_formal_rate_direction_is_displayed_once(value, word, expected, signed, mode):
    source, _ = period_source({"较上月": {"total": "-30000"}})
    rate = add_change_rate(source, "total较上月", value)
    draft = "环比" + word + "为{{" + rate + mode + "}}。变动率为{{" + rate + "|signed}}。"
    label = expected.split("为")[0]
    if label != word:
        with pytest.raises(ApplicationError) as error:
            checked_summary(draft, source)
        assert error.value.code == "ANALYSIS_REPORT_NUMBER"
    corrected = draft.replace(word, label, 1)
    if value == "0":
        corrected = corrected.replace("{{" + rate + mode + "}}", "{{" + rate + "|signed}}")
    text, _ = checked_summary(corrected, source)
    assert text == "环比" + expected + "。变动率为" + signed + "。"


def test_formal_rate_name_keeps_its_sign_but_the_prose_uses_a_magnitude():
    source, _ = period_source({"较上月": {"total": "-30000"}})
    rate = add_change_rate(source, "total较上月", "-0.0731")
    name = source["metric_descriptors"][-1]["name"]
    ref = "{{" + rate + "|signed}}"
    text, _ = checked_summary(name + "为" + ref + "。环比**降幅**约为**" + ref + "**。", source)
    assert text == name + "为-7.31%。环比**降幅**约为**7.31%**。"


def nested_attribution():
    from test_report_lineage import two_period_attribution

    from ask_metric.application.metric_semantics import MetricSemantics

    source, service, request = two_period_attribution()
    old = service.semantics(None)
    extra = [
        item.model_copy(update={
            "code": item.code.replace("retail", code), "source_metric_code": code,
            "base_name": label, "name": label + item.value_basis,
        })
        for code, label in [("left", "甲项"), ("right", "乙项")]
        for item in old.items.values() if item.source_metric_code == "retail"
    ]
    edges = old.discovery_relations()
    edges.append(dict(edges[0], id="nested", parent="retail", children=["left", "right"]))
    catalog = MetricSemantics(
        [*old.items.values(), *extra], actor_id="user", secret="unit-test-secret", topics={},
        extensions_document={"relations": edges},
    )
    service.semantics = lambda actor, **kwargs: catalog
    for m in source["metric_descriptors"]:
        m["binding_ref"] = catalog.binding(catalog.descriptor(m["code"]), m["code"])
    source["plan"]["steps"][0]["metric_refs"] = [
        m["binding_ref"] for m in source["metric_descriptors"]
    ]
    source["actual_dates"] = ["2026-08-31"]
    source["evidence_items"] = [
        f for f in source["evidence_items"] if f["metric_code"].endswith(("-mom", "-yoy"))
    ]
    related = deepcopy(source)
    related.update(run_ref="other", metric_descriptors=[], evidence_items=[])
    amounts = {"left-mom": "10000", "right-mom": "40000",
               "left-yoy": "-60000", "right-yoy": "-20000"}
    for code, value in amounts.items():
        metric = catalog.descriptor(code)
        related["metric_descriptors"].append(
            dict(metric, binding_ref=catalog.binding(metric, code))
        )
        related["evidence_items"].append(
            dict(source["evidence_items"][0], ref=code, metric_code=code,
                 metric_name=metric["name"], value=value, display=value + "元")
        )
    related["plan"]["steps"][0]["metric_refs"] = [
        m["binding_ref"] for m in related["metric_descriptors"]
    ]
    service.authorized_evidence = lambda actor, ref: deepcopy(
        source if ref == source["run_ref"] else related
    )
    request.run_refs.append("other")
    request.context_run_refs = ["other"]
    request.explicit_comparison_values = True
    request.value_refs = [
        f["ref"] for f in source["evidence_items"] + related["evidence_items"]
        if f["ref"] != "right-yoy"
    ]
    request.summary = "两期变化由甲项直接导致。" + "。".join(
        "{{" + ref + "|change}}" for ref in request.value_refs
    )
    return related, service, request


def test_direct_observation_drill_compares_only_issued_periods_and_keeps_lineage():
    from ask_metric.application.analysis_report import compose_analysis_report

    _, service, request = nested_attribution()
    draft = request.summary
    for wording in ("核对变化。", "从下一层看，两项变化有何不同？"):
        request.summary = wording + draft
        result = compose_analysis_report(service, object(), request)["report"]
        text = result["summary"]
        assert "| 甲项 | 减少6万元 | 增加1万元 |" in text
        assert "减少额大于" not in text and "增加额大于" not in text
        assert "| 乙项 | 减少2万元 | 增加4万元 |" in text
        assert "最大" not in text and "直接导致" not in text and "贡献" not in text
        assert text.count("测试机构") <= 1 and "无法确认具体原因" in text
        assert result["lineage"]["parent"]["metric_code"] == "total"
        assert result["lineage"]["placement"] == {"after_paragraph": 1}
        assert "right-yoy" in result["body_evidence"][0]["evidence_refs"]
        preview = request.model_copy(update={"preview": True, "lineage_ref": None})
        assert text.startswith(compose_analysis_report(service, object(), preview)["preview_text"])


def test_drill_compares_original_amounts_without_inferring_an_additive_relationship():
    from ask_metric.application.analysis_report import compose_analysis_report

    related, service, request = nested_attribution()
    related["evidence_items"][-1].update(value="-90000", display="-90000元")
    related["evidence_items"][1].update(value="10000", display="10000元")
    text = compose_analysis_report(service, object(), request)["report"]["summary"]
    assert "| 甲项 | 减少6万元 | 增加1万元 |" in text and "减少额大于" not in text
    assert "增加额大于" not in text and "贡献" not in text and "合计" not in text
    assert "| 乙项 | 减少9万元 | 增加1万元 |" in text


@pytest.mark.parametrize("mismatch", ["scope", "date", "baseline", "missing", "unit", "ambiguous"])
def test_drill_cannot_fill_comparison_from_another_scope_or_missing_fact(mismatch):
    from ask_metric.application.analysis_report import compose_analysis_report

    related, service, request = nested_attribution()
    missing = related["evidence_items"][-1]
    if mismatch == "scope":
        related["scope_id"] = "earlier"
    elif mismatch == "date":
        missing["date"] = "2026-07-31"
        related["actual_dates"].append(missing["date"])
    elif mismatch == "baseline":
        missing["base_date"] = "2025-07-31"
    elif mismatch == "ambiguous":
        related["evidence_items"].append(dict(missing, ref="duplicate"))
    elif mismatch == "unit":
        missing["unit"] = "万元"
        related["metric_descriptors"][-1]["unit"] = "万元"
    else:
        related["evidence_items"].pop()
    result = compose_analysis_report(service, object(), request)["report"]
    assert "甲项的减少额大于乙项的减少额" not in result["summary"]
    assert all("right-yoy" not in item["evidence_refs"] for item in result["body_evidence"])


@pytest.mark.parametrize("insights", [[], [{"text": "占比80%", "evidence_refs": ["left-yoy"]}]])
def test_diagnostic_without_valid_interpretation_does_not_manufacture_a_conclusion(insights):
    from ask_metric.application.analysis_report import compose_analysis_report

    _, service, request = nested_attribution()
    request = type(request).model_validate({**request.model_dump(), "interpretations": insights})
    result = compose_analysis_report(service, object(), request)
    text = result["report"]["summary"]
    assert "| 指标" in text and "增加4万元" in text
    assert not any(part in text for part in ("占比80%", "直接导致", "增加额大于", "减少额大于"))
    assert result.get("invalid_interpretations", []) == ([1] if insights else [])
    assert bool(result.get("missing_interpretation")) is (not insights)
    assert result["partial_analysis"]


def test_distinct_reporting_dates_split_facts_without_losing_the_independent_analysis():
    source, draft = period_source({
        "较上月": {"total": "40000", "乙项": "20000", "丙项": "10000"},
        "较同期": {"total": "-30000", "乙项": "-50000", "丙项": "20000"},
    })
    rate = add_change_rate(source, "total较上月", "0.04")
    draft += "{{" + rate + "}}"
    source["actual_dates"].append("2026-07-31")
    for f in source["evidence_items"]:
        if f["ref"].startswith("丙项"):
            f["date"] = "2026-07-31"
    first = "合计环比回升，仍需核对分项口径。"
    mixed = "乙项与丙项口径可比。"
    result = report(
        draft, source=source, explicit_comparison_values=True,
        presentation={"profile": "diagnostic"},
        interpretations=[
            {"text": first, "evidence_refs": ["total较上月", "乙项较上月"]},
            {"text": mixed, "evidence_refs": ["乙项较上月", "丙项较上月"]},
        ],
    )
    text = result["report"]["summary"]
    assert text.startswith(first) and mixed not in text
    assert result["invalid_interpretations"] == [2]
    assert text.count("| 指标 |") == 2
    assert "2026-08-27" in text and "2026-07-31" in text
    assert "| 各项存款余额 | 减少3万元 | 增加4万元 | 4% |" in text
    assert "| 丙项 | 增加2万元 | 增加1万元 |" in text
    parts = text.split("\n\n")
    for n, record in enumerate(result["report"]["body_evidence"], 1):
        assert n == record["paragraph"]
        if parts[n - 1].startswith("|"):
            refs = record["evidence_refs"]
            assert len({f["date"] for f in source["evidence_items"] if f["ref"] in refs}) == 1


def test_unanchored_diagnosis_aligns_levels_and_changes_without_claiming_a_relationship():
    source, draft = period_source({"较上月": {"total": "90000", "子项": "-40000"}})
    source["plan"]["steps"][0]["method"] = "observe"
    source["plan"]["steps"][0].pop("comparisons", None)
    options = dict(
        source=source, explicit_comparison_values=True, presentation={"profile": "diagnostic"},
        interpretations=[{"text": "子项走向与合计相反，还需核对其他项目。",
                          "evidence_refs": ["total较上月", "子项较上月"]}],
    )
    result = report("{{total}}" + draft, **options)
    text = result["report"]["summary"]
    assert "| 当期值 | 环比变动 |" in text
    assert "| 各项存款余额 | 100万元 | 增加9万元 |" in text
    assert "| 子项 | — | 减少4万元 |" in text
    assert text.count("子项走向与合计相反，还需核对其他项目。") == 1


def test_diagnostic_delivers_model_interpretation_with_verified_period_links():
    from ask_metric.application.analysis_report import compose_analysis_report

    _, service, request = nested_attribution()
    analysis = "甲项的收缩更突出，建议分开核对新增和续作客户，判断变化集中在哪类业务。"
    other = "本期两项都有回升，乙项增量更大。客户结构是否同步变化，还要结合续作记录核查。"
    request = type(request).model_validate({
        **request.model_dump(),
        "interpretations": [
            {"text": analysis, "evidence_refs": ["left-yoy"]},
            {"text": "这笔金额为八百万元。", "evidence_refs": ["left-mom"]},
            {"text": other, "evidence_refs": ["left-mom", "right-mom"]},
            {"text": "原值为123。", "evidence_refs": ["left-yoy"]},
            {"text": "未选择的依据。", "evidence_refs": ["right-yoy"]},
            {"text": "混用基期。", "evidence_refs": ["left-yoy", "right-mom"],
             "comparisons": [
                 {"input_refs": ["left-yoy", "right-mom"], "measure": "change", "relation": "lt"}
             ]},
            {"text": "其他运行。", "evidence_refs": ["unknown"]},
        ],
    })
    result = compose_analysis_report(service, object(), request)
    text = result["report"]["summary"]
    assert result["invalid_interpretations"] == [2, 4, 5, 6, 7]
    assert text.count(analysis) == text.count(other) == 1
    assert text.startswith(analysis + "\n\n" + other + "\n\n| 指标")
    assert result["report"]["lineage"]["placement"] == {"after_paragraph": 3}
    changes = result["report"]["presentation"]["changes"]
    assert len(changes) == 8
    for mark in changes:
        assert text[mark["start"]:].startswith(mark["text"])
    assert "| 指标" in text and "增加4万元" in text
    assert not any(part in text for part in (
        "八百万元", "123", "未选择", "混用基期", "其他运行", "直接导致", "增加额大于",
    ))
    paragraph = text.split("\n\n").index(other) + 1
    evidence = next(
        item for item in result["report"]["body_evidence"] if item["paragraph"] == paragraph
    )
    assert set(evidence["evidence_refs"]) == {"left-mom", "right-mom"}


@pytest.mark.parametrize("available", [True, False])
def test_comparison_uses_only_same_turn_unambiguous_intermediate(available):
    from ask_metric.application.analysis_report import compose_analysis_report

    related, service, request = nested_attribution()
    source = service.authorized_evidence(None, request.run_refs[0])
    source["plan"]["steps"][0]["method"] = "compare"
    source["execution_turn_id"] = related["execution_turn_id"] = "current"
    service.authorized_evidence = lambda actor, ref: deepcopy(
        source if ref == source["run_ref"] else related
    )
    request.value_refs = []
    request.summary = "。".join(
        "{{" + ref + "|change}}" for ref in [*request.attribution_refs, "left-mom",
                                              "right-mom", "left-yoy", "right-yoy"]
    )
    if not available:
        related["execution_turn_id"] = "earlier"
    result = compose_analysis_report(service, object(), request)["report"]
    used = {ref for item in result["body_evidence"] for ref in item["evidence_refs"]}
    assert ("retail-yoy:2026-08-31" in used) == available
    assert ("| 个人存款余额 |" in result["summary"]) == available
    assert "乙项的增加额大于甲项的增加额" not in result["summary"]
    assert "导致" not in result["summary"]
