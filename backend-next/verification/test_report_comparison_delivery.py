"""普通业务对比、时序表述按各自的已查事实核验，预览和正式交付一致。"""

import pytest
from test_analysis_report_claims import evidence, report
from test_inquiry_report_claims import paired


def checked(source, text, profile="brief"):
    options = dict(
        source=source, explicit_comparison_values=True, presentation={"profile": profile}
    )
    result = report(text, **options)
    body = result["report"]["summary"]
    preview = report(text, preview=True, **options)
    assert body.startswith(preview["preview_text"])
    return body, result


def peers(other="3000000"):
    source = paired()
    second = next(a for a in source["evidence_items"] if a["ref"] == "second_total")
    second.update(value=other, display=other + "元")
    return source


@pytest.mark.parametrize(
    "draft",
    [
        "甲机构余额{{total}}，高于乙机构{{second_total}}。",
        "甲机构余额{{total}}，高于乙机构余额{{second_total}}。",
        "甲机构余额{{total}}，乙机构{{second_total}}。前者高于后者。",
        "甲机构余额{{total}}，乙机构{{second_total}}，前者高于后者。",
        "甲机构比乙机构少123万元，二者分别为{{total}}、{{second_total}}。",
    ],
)
def test_peer_order_is_checked_even_without_a_trailing_amount(draft):
    text, result = checked(peers(), draft)
    assert "低于" in text and "高于" not in text and "123" not in text
    assert "100万元" in text and "300万元" in text
    if "123" in draft:
        assert result["partial_analysis"]


def peer_changes():
    source = peers()
    for fact in source["evidence_items"]:
        amount = {
            "second_personal": "1200000",
            "total_mom": "-70000",
            "second_total_mom": "-30000",
            "personal_mom": "-20000",
            "second_personal_mom": "-40000",
        }.get(fact["ref"])
        if amount:
            fact.update(value=amount, display=amount + "元")
    draft = (
        "甲机构各项存款余额{{total}}，乙机构{{second_total}}。"
        "甲机构{{total_mom|change}}，乙机构{{second_total_mom|change}}。\n\n"
        "甲机构个人存款余额{{personal}}，乙机构{{second_personal}}。"
        "甲机构{{personal_mom|change}}，乙机构{{second_personal_mom|change}}。"
    )
    return source, draft


@pytest.mark.parametrize("gap", ["，相差999万元", ""])
def test_opposite_leaders_are_compared_by_metric_not_by_organization(gap):
    source, draft = peer_changes()
    draft = draft.replace("{{second_total}}。", "{{second_total}}" + gap + "。")
    draft = "两项指标乙机构降幅都更大。\n\n" + draft + "乙机构两项降幅都更大。"
    text, result = checked(source, draft)
    assert "甲机构的各项存款余额减少更多" in text
    assert "乙机构的个人存款余额减少更多" in text
    assert "999万元" not in text and "降幅都更大" not in text
    assert "变动率" in text and "减少7万元" in text and "减少4万元" in text
    cited = set(result["report"]["body_evidence"][1]["evidence_refs"])
    assert cited == {a["ref"] for a in source["evidence_items"] if "corporate" not in a["ref"]}


@pytest.mark.parametrize("repeat", ["甲机构余额{{total}}。", "{{total|cite}}", ""])
def test_repetition_or_missing_gap_is_not_a_reason_to_drop_independent_analysis(repeat):
    source, draft = peer_changes()
    if not repeat:
        draft = draft.replace("{{second_total}}。", "{{second_total}}，相差999万元。")
    note = "两家存款规模存在差异。建议分别查阅客群结构。"
    text, _ = checked(source, draft + "\n\n" + note + repeat)
    assert note in text and "999万元" not in text and "变动率" not in text


def test_rate_correction_preserves_independent_analysis_and_followup():
    source, draft = peer_changes()
    note = "建议进一步核对两家明细。"
    observation = "两家个人存款规模存在差异。乙机构面临更大收缩压力。"
    text, _ = checked(source, draft + "乙机构降幅更大。" + observation + "\n\n" + note)
    assert "降幅更大" not in text and "变动率" in text
    assert "个人存款余额高于甲机构" in text and note in text and text.count("减少7万元") == 1
    assert "收缩压力" not in text


def test_embedded_rate_order_in_a_comparison_cannot_borrow_the_amounts():
    source, draft = peer_changes()
    draft = "乙机构的两项金额均高于甲机构，但乙机构的降幅更大。\n\n**存款**\n" + draft
    draft = draft.replace(
        "{{second_total_mom|change}}。",
        "{{second_total_mom|change}}，乙机构的存款降幅明显大于甲机构。",
    )
    text, _ = checked(source, draft)
    assert "降幅" not in text and "变动率" in text
    assert "乙机构的各项存款余额、个人存款余额高于甲机构" in text
    assert text.count("减少7万元") == 1 and "**存款**" not in text


def peer_tables():
    return (
        "| 机构 | 各项存款余额 | 环比变动 |\n|---|---:|---:|\n"
        "| 甲机构 | {{total}} | {{total_mom|change}} |\n"
        "| 乙机构 | {{second_total}} | {{second_total_mom|change}} |\n\n"
        "| 机构 | 个人存款余额 | 环比变动 |\n|---|---:|---:|\n"
        "| 甲机构 | {{personal}} | {{personal_mom|change}} |\n"
        "| 乙机构 | {{second_personal}} | {{second_personal_mom|change}} |"
    )


def test_verified_tables_do_not_exempt_surrounding_peer_claims_from_validation():
    source, draft = peer_changes()
    answer = "乙机构的个人存款余额降幅更大。\n\n" + peer_tables() + "\n\n" + draft
    text, result = checked(source, answer + "乙机构的两项减少额都更大。建议核查报表明细。")
    assert "甲机构的各项存款余额减少更多" in text and "乙机构的个人存款余额减少更多" in text
    assert "两项减少额都更大" not in text and text.count("减少7万元") == 1
    assert text.count("建议核查报表明细") == 1 and len(result["report"]["body_evidence"]) == 4
    assert text.count("| 指标 |") == 1


@pytest.mark.parametrize("label", ["降幅金额都更大", "减少额均更大", "变动额都更大"])
def test_aggregate_amount_order_requires_the_same_leader_across_measures(label):
    source, _ = peer_changes()
    conclusion = "两项指标都是乙机构的" + label + "。"
    text, _ = checked(source, peer_tables() + "\n\n" + conclusion)
    assert conclusion not in text and "甲机构的各项存款余额减少更多" in text
    assert "乙机构的个人存款余额减少更多" in text
    question = conclusion.replace("。", "吗？")
    assert question in checked(source, peer_tables() + "\n\n" + question)[0]


def test_verified_tables_without_a_failed_claim_retain_their_original_layout():
    source, _ = peer_changes()
    text, _ = checked(source, peer_tables() + "\n\n建议进一步核实两家的统计范围。")
    assert text.count("| 机构 |") == 2 and "建议进一步核实两家的统计范围" in text


def test_repeated_changes_cannot_change_the_axis_of_a_peer_comparison():
    source, draft = peer_changes()
    next(a for a in source["evidence_items"] if a["ref"] == "second_personal_mom").update(
        base_date="2026-07-30"
    )
    extra = "甲机构两项变动{{total_mom|change}}和{{personal_mom|change}}。"
    text, _ = checked(source, draft + "\n\n" + extra)
    assert "减少额大于" not in text and "减少7万元" in text


@pytest.mark.parametrize("mode", ["change", "signed"])
def test_amount_is_not_labeled_as_a_rate(mode):
    source, draft = peer_changes()
    draft = draft.replace("甲机构{{total_mom|change}}", "甲机构降幅为{{total_mom|" + mode + "}}")
    text, _ = checked(source, draft)
    assert "降幅" not in text and "7万元" in text


@pytest.mark.parametrize("question", ["哪家降幅更大？", "建议核实是否乙机构降幅更大。"])
def test_questions_about_rate_comparison_are_not_conclusions(question):
    source, draft = peer_changes()
    text, _ = checked(source, draft + question)
    assert question in text


def test_equal_peers_cannot_imply_an_order():
    text, _ = checked(peers("1000000"), "甲机构余额{{total}}，低于乙机构{{second_total}}。")
    assert "低于" not in text and text.count("100万元") == 2


def test_verified_peer_text_and_independent_suggestion_survive():
    draft = "甲机构余额{{total}}，低于乙机构{{second_total}}。建议分别查阅两家明细。"
    text, result = checked(peers(), draft)
    assert text == "甲机构余额100万元，低于乙机构300万元。建议分别查阅两家明细。"
    assert not result["partial_analysis"]


def test_direction_pair_keeps_a_comparison_without_inventing_its_cause():
    draft = "甲机构较上月{{total_mom|direction}}，乙机构较上月{{second_total_mom|direction}}"
    text, _ = checked(peers(), draft + "，两家方向相反。")
    assert "减少" in text and "增加" in text and "方向相反" in text
    text, _ = checked(peers(), draft + "。两家方向相反。")
    assert text.count("方向相反") == 1
    text, _ = checked(peers(), draft + "，走势分化。")
    assert "方向相反" in text
    text, _ = checked(peers(), draft + "，这是政策变化导致的。")
    assert "政策" not in text


def test_same_change_claim_is_not_accepted_for_opposite_signs():
    draft = "甲机构较上月减少{{total_mom}}，乙机构较上月增加{{second_total_mom}}。"
    text, _ = checked(peers(), draft + "两家均增长。")
    assert "均增长" not in text and "方向相反" in text
    text, _ = checked(peers(), draft + "两家是否均增长？")
    assert "两家是否均增长？" in text


def trend():
    source = evidence()
    base = paired()
    metric = base["metric_descriptors"][0]
    fact = base["evidence_items"][0]
    source.update(
        execution_mode="inquiry",
        date_selection="available_in_range",
        requested_start="2026-06-01",
        requested_end="2026-08-31",
        actual_dates=["2026-06-30", "2026-07-31", "2026-08-27"],
        org_names=["甲机构"],
        metric_descriptors=[metric],
        evidence_items=[],
        rows=[],
        row_count=3,
        tasks=[{"task_id": "t", "status": "succeeded"}],
    )
    source["plan"]["steps"][0].update(method="trend", metric_refs=[metric["binding_ref"]])
    for ref, day, value in zip(
        ["jun", "jul", "aug"],
        source["actual_dates"],
        ["1000000", "1500000", "1200000"],
        strict=True,
    ):
        point = dict(fact, ref=ref, date=day, value=value, display=value + "元")
        source["evidence_items"].append(point)
        source["rows"].append(
            dict(
                metric_name=metric["name"],
                org_name=point["org_name"],
                stat_date=day,
                metric_value=point["display"],
                value_role="分析时点",
            )
        )
    return source


@pytest.mark.parametrize("difference", ["增加50万元", "增加599万元"])
def test_unsupported_intermediate_calculation_keeps_the_two_verified_movements(difference):
    draft = "甲机构余额由{{jun}}升至{{jul}}，" + difference + "，随后回落至{{aug}}。"
    text, result = checked(trend(), draft, "trend")
    assert text == "甲机构余额由100万元升至150万元，随后回落至120万元。"
    assert result["partial_analysis"]
    assert set(result["report"]["body_evidence"][0]["evidence_refs"]) == {"jun", "jul", "aug"}


@pytest.mark.parametrize("split", ["，", "。"])
def test_sequence_supports_a_turning_point_not_continuous_increase(split):
    draft = "甲机构余额依次为{{jun}}、{{jul}}和{{aug}}" + split
    text, _ = checked(trend(), draft + "持续上升。", "trend")
    assert "持续上升" not in text and "先升后降" in text
    text, _ = checked(trend(), draft + "持续增长。", "trend")
    assert "持续增长" not in text and "先升后降" in text
    text, result = checked(trend(), draft + "先升后降。", "trend")
    assert "先升后降" in text and not result["partial_analysis"]


def test_each_trend_movement_uses_adjacent_observations():
    draft = "甲机构余额由{{jun}}跌至{{jul}}，之后回升至{{aug}}。"
    text, _ = checked(trend(), draft, "trend")
    assert "跌至" not in text and "回升" not in text
    assert "100万元" in text and "150万元" in text and "120万元" in text


@pytest.mark.parametrize("variation", [{"date": "2026-07-31"}, {"value_encoding": "unverified"}])
def test_different_date_or_encoding_cannot_support_a_direct_ordering(variation):
    source = peers()
    next(a for a in source["evidence_items"] if a["ref"] == "second_total").update(variation)
    text, result = checked(source, "甲机构余额{{total}}，高于乙机构{{second_total}}。")
    assert "高于" not in text and "低于" not in text
    assert "100万元" in text and "300万元" in text and result["partial_analysis"]


def test_trend_question_and_unrelated_comment_do_not_assert_a_path():
    draft = "甲机构余额依次为{{jun}}、{{jul}}和{{aug}}。"
    question = "是否持续上升？"
    text, _ = checked(trend(), draft + question, "trend")
    assert question in text
    text, _ = checked(trend(), draft + "另看其他机构。持续上升。", "trend")
    assert "先升后降" not in text


def test_unverified_intermediate_does_not_keep_its_causal_inference():
    draft = "甲机构余额由{{jun}}升至{{jul}}，增加999万元，因此政策奏效，随后回落至{{aug}}。"
    text, result = checked(trend(), draft, "trend")
    assert "999" not in text and "政策" not in text and result["partial_analysis"]
    assert "升至150万元" in text and "回落至120万元" in text


def test_peer_repair_does_not_break_markdown_or_remove_an_anchored_suggestion():
    source, draft = peer_changes()
    draft = draft.replace("甲机构{{total_mom|change}}", "甲机构**降幅**为{{total_mom|change}}")
    text, _ = checked(source, draft)
    assert text.count("**") % 2 == 0 and "降幅" not in text
    text, _ = checked(
        source,
        draft + "乙机构降幅更大。\n\n建议核对个人存款余额{{personal}}，结合意外变动谨慎判断。",
    )
    assert "结合意外变动谨慎判断" in text and "降幅更大" not in text
