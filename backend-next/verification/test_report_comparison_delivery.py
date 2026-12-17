"""普通业务对比、时序表述按各自的已查事实核验，预览和正式交付一致。"""

import pytest
from test_analysis_report_claims import evidence, observation, report
from test_inquiry_report_claims import paired

from ask_metric.core.errors import ApplicationError


def checked(source, text, profile="brief", *, insights=None, required=()):
    options = dict(
        source=source, explicit_comparison_values=True, presentation={"profile": profile},
        interpretations=insights, required_observations=required,
    )
    result = report(text, **options)
    body = result["report"]["summary"]
    preview = report(text, preview=True, **options)
    assert preview["preview_text"] in body
    return body, result


def peers(other="3000000"):
    source = paired()
    second = next(a for a in source["evidence_items"] if a["ref"] == "second_total")
    second.update(value=other, display=other + "元")
    return source


BALANCES = "甲机构余额{{total}}，乙机构余额{{second_total}}。"
HISTORY = "甲机构余额依次为{{jun}}、{{jul}}和{{aug}}。"


def balance_order(text, relation):
    return observation(text, "total", "second_total", relation=relation)


def rate_order(text):
    return observation(text, "second_total_mom", "total_mom", measure="rate", relation="gt")


def trend_note(text, first="lt", second="gt"):
    note = observation(text, "jun", "jul", "aug")
    note["comparisons"] = [
        {"input_refs": ["jun", "jul"], "measure": "value", "relation": first},
        {"input_refs": ["jul", "aug"], "measure": "value", "relation": second},
    ]
    return note


@pytest.mark.parametrize("claim, relation", [
    ("甲机构余额{{total}}，高于乙机构{{second_total}}。", "gt"),
    ("甲机构余额{{total}}，高于乙机构余额{{second_total}}。", "gt"),
    ("甲机构余额{{total}}，乙机构{{second_total}}。前者高于后者。", "gt"),
    ("甲机构余额{{total}}，乙机构{{second_total}}，前者高于后者。", "gt"),
    ("甲机构比乙机构少123万元，二者分别为{{total}}、{{second_total}}。", "lt"),
])
def test_peer_order_is_checked_even_without_a_trailing_amount(claim, relation):
    text, result = checked(peers(), BALANCES, insights=[balance_order(claim, relation)])
    assert "低于" not in text and "高于" not in text and "123" not in text
    assert "100万元" in text and "300万元" in text
    assert result["invalid_interpretations"] == [1] and result["partial_analysis"]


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


def both_changes(text):
    pairs = [["total_mom", "second_total_mom"], ["personal_mom", "second_personal_mom"]]
    note = observation(text, *pairs[0], *pairs[1])
    note["comparisons"] = [
        {"input_refs": refs, "measure": "magnitude", "relation": "lt"} for refs in pairs
    ]
    return note


@pytest.mark.parametrize("gap", ["，相差999万元", ""])
def test_opposite_leaders_are_compared_by_metric_not_by_organization(gap):
    source, draft = peer_changes()
    draft = draft.replace("{{second_total}}。", "{{second_total}}" + gap + "。")
    text, result = checked(source, draft, insights=[
        rate_order("两项指标乙机构降幅都更大。"), both_changes("乙机构两项减少额都更大。"),
    ])
    assert "减少更多" not in text and "变动率" not in text
    assert "999万元" not in text and "降幅都更大" not in text
    assert result["invalid_interpretations"] == [1, 2]
    assert result["partial_analysis"] and "减少7万元" in text and "减少4万元" in text
    # 无效判断不触发整批补写。保留两段取值的原顺序，单独核验仍成立的个人存款比较。
    comparison, total, personal = result["report"]["body_evidence"]
    assert comparison["interpretation_index"] == 2
    assert comparison["evidence_refs"] == ["personal_mom", "second_personal_mom"]
    assert result["comparison_feedback"]["2"] == {"1": ["gt"]}
    first = text.split("\n\n")[0]
    assert "两项减少额都更大" not in text
    assert "绝对值" in first and first.index("2万元") < first.index("低于") < first.index("4万元")
    for record, code in zip([total, personal], ["total", "personal"], strict=True):
        assert "interpretation_index" not in record
        assert set(record["evidence_refs"]) == {
            code, "second_" + code, code + "_mom", "second_" + code + "_mom",
        }
    cited = {r for part in result["report"]["body_evidence"] for r in part["evidence_refs"]}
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
    finding = "两家个人存款规模存在差异。"
    text, result = checked(source, draft, insights=[
        rate_order("乙机构降幅更大。乙机构面临更大收缩压力。"),
        observation(finding, "personal", "second_personal", relation="lt"),
        observation(note, "second_total"),
    ])
    assert "降幅更大" not in text and "变动率" not in text and result["partial_analysis"]
    assert finding in text and note in text and text.count("减少7万元") == 1
    assert "收缩压力" not in text


def test_embedded_rate_order_in_a_comparison_cannot_borrow_the_amounts():
    source, draft = peer_changes()
    claim = "乙机构的两项金额均高于甲机构，但乙机构的降幅更大。"
    text, result = checked(source, "**存款**\n" + draft, insights=[rate_order(claim)])
    assert "降幅" not in text and "变动率" not in text and result["partial_analysis"]
    assert "高于甲机构" not in text and "个人存款余额60万元" in text
    assert text.count("减少7万元") == 1 and text.startswith("**存款**\n")


def peer_tables():
    return (
        "| 机构 | 各项存款余额 | 环比变动 |\n|---|---:|---:|\n"
        "| 甲机构 | {{total}} | {{total_mom|change}} |\n"
        "| 乙机构 | {{second_total}} | {{second_total_mom|change}} |\n\n"
        "| 机构 | 个人存款余额 | 环比变动 |\n|---|---:|---:|\n"
        "| 甲机构 | {{personal}} | {{personal_mom|change}} |\n"
        "| 乙机构 | {{second_personal}} | {{second_personal_mom|change}} |"
    )


@pytest.mark.parametrize("claim, refs, measure, relation", [
    ("乙机构的个人存款余额高于甲机构。", ["personal", "second_personal"], "value", "lt"),
    ("甲机构各项存款余额低于乙机构。", ["second_total", "total"], "value", "gt"),
    ("甲机构的各项存款余额减少更多。", ["second_total_mom", "total_mom"], "magnitude", "lt"),
    ("乙机构的个人存款余额回落更多。", ["personal_mom", "second_personal_mom"], "magnitude", "lt"),
])
def test_peer_order_keeps_only_the_supported_claim_and_its_pair(claim, refs, measure, relation):
    source, _ = peer_changes()
    note = "建议核查客群结构。"
    proof = observation(claim + note, *refs, measure=measure, relation=relation)
    text, result = checked(source, peer_tables(), insights=[proof])
    assert text.split("\n\n")[0] == claim + note
    assert len(result["report"]["body_evidence"]) == 3
    assert result["report"]["body_evidence"][0]["evidence_refs"] == refs
    assert not result["partial_analysis"]


@pytest.mark.parametrize("bad", [
    observation("甲机构的个人存款余额高于乙机构。", "personal", "second_personal", relation="gt"),
    observation("乙机构的各项存款余额减少更多。", "total_mom", "second_total_mom",
                measure="magnitude", relation="lt"),
    observation("乙机构的个人存款余额增加更多。", "personal_mom", "second_personal_mom",
                measure="change", relation="lt"),
    rate_order("乙机构的各项存款余额降幅更大。"),
])
def test_failed_peer_order_does_not_trigger_another_comparison(bad):
    source, _ = peer_changes()
    good = "乙机构的个人存款余额高于甲机构。"
    note = "建议核查客户分层。"
    text, result = checked(source, peer_tables(), insights=[
        observation(good, "personal", "second_personal", relation="lt"),
        bad, observation(note, "personal"),
    ])
    assert text.split("\n\n")[:2] == [good, note] and bad["text"] not in text
    assert result["partial_analysis"] and result["invalid_interpretations"] == [2]
    assert result["report"]["body_evidence"][0]["evidence_refs"] == ["personal", "second_personal"]


def test_peer_order_does_not_bridge_different_comparison_dates():
    source, _ = peer_changes()
    next(a for a in source["evidence_items"] if a["ref"] == "second_personal_mom").update(
        base_date="2026-07-30"
    )
    claim = observation("乙机构的个人存款余额减少更多。", "personal_mom", "second_personal_mom",
                        measure="magnitude", relation="lt")
    text, result = checked(source, peer_tables(), insights=[claim])
    assert "减少更多" not in text and result["partial_analysis"]


@pytest.mark.parametrize("claim, refs, measure, relation, valid", [
    ("乙机构的个人存款余额高于甲机构", ("personal", "second_personal"), "value", "lt", True),
    ("甲机构的个人存款余额高于乙机构", ("personal", "second_personal"), "value", "gt", False),
    ("乙机构的个人存款余额减少更多",
     ("personal_mom", "second_personal_mom"), "magnitude", "lt", True),
    ("乙机构的个人存款余额增加了更多",
     ("personal_mom", "second_personal_mom"), "change", "lt", False),
    ("乙机构的个人存款余额减少更多", ("total_mom", "second_total_mom"), "magnitude", "lt", False),
    ("乙机构的个人存款余额降幅更大", ("personal_mom", "second_personal_mom"), "rate", "lt", False),
])
def test_cited_peer_claim_is_checked_against_the_exact_pair(claim, refs, measure, relation, valid):
    source, _ = peer_changes()
    note = "建议核对客户结构。"
    text, result = checked(source, peer_tables(), insights=[
        observation(claim + "。", *refs, measure=measure, relation=relation),
        observation(note, "personal"),
    ])
    assert (claim in text) is valid and note in text
    assert result["partial_analysis"] is not valid


def test_previous_measure_does_not_retarget_the_next_peer_comparison():
    source, draft = peer_changes()
    claim = "乙机构的个人存款余额高于甲机构。"
    draft += "甲机构余额{{total}}，乙机构{{second_total}}。" + claim
    text, _ = checked(source, draft)
    assert text.endswith(claim)


def test_verified_tables_do_not_exempt_surrounding_peer_claims_from_validation():
    source, _ = peer_changes()
    text, result = checked(source, peer_tables(), insights=[
        rate_order("乙机构降幅更大。"), both_changes("乙机构的两项减少额都更大。"),
        observation("建议核查报表明细。", "total"),
    ])
    assert "减少更多" not in text and "降幅更大" not in text and result["partial_analysis"]
    assert "两项减少额都更大" not in text and text.count("减少7万元") == 1
    assert text.count("建议核查报表明细") == 1 and len(result["report"]["body_evidence"]) == 3
    assert text.count("| 机构 |") == 2 and "| 指标 |" not in text
    assert result["report"]["body_evidence"][1]["evidence_refs"] == [
        "second_total", "second_total_mom", "total", "total_mom",
    ]


@pytest.mark.parametrize("label", ["降幅金额都更大", "减少额均更大", "变动额都更大"])
def test_aggregate_amount_order_requires_the_same_leader_across_measures(label):
    source, _ = peer_changes()
    conclusion = "两项指标都是乙机构的" + label + "。"
    text, result = checked(source, peer_tables(), insights=[both_changes(conclusion)])
    assert conclusion not in text and result["partial_analysis"]
    assert text == checked(source, peer_tables())[0]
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
    with pytest.raises(ApplicationError) as error:
        checked(source, draft)
    assert error.value.code == "ANALYSIS_REPORT_NUMBER"


@pytest.mark.parametrize("question", ["哪家降幅更大？", "建议核实是否乙机构降幅更大。"])
def test_questions_about_rate_comparison_are_not_conclusions(question):
    source, draft = peer_changes()
    text, _ = checked(source, draft + question)
    assert question in text


def test_equal_peers_cannot_imply_an_order():
    text, _ = checked(peers("1000000"), BALANCES, insights=[balance_order("甲低于乙。", "lt")])
    assert "低于" not in text and text.count("100万元") == 2


def test_verified_peer_text_and_independent_suggestion_survive():
    draft = "甲机构余额{{total}}，低于乙机构{{second_total}}。建议分别查阅两家明细。"
    text, result = checked(peers(), draft)
    assert text == "甲机构余额100万元，低于乙机构300万元。建议分别查阅两家明细。"
    assert not result["partial_analysis"]


@pytest.mark.parametrize("conclusion", ["两家方向相反。", "走势分化。", "两家的变动一降一升。"])
def test_direction_pair_keeps_the_model_wording_without_inventing_its_cause(conclusion):
    draft = "甲机构较上月{{total_mom|direction}}，乙机构较上月{{second_total_mom|direction}}。"
    note = observation(
        conclusion, "total_mom", "second_total_mom", measure="change", relation="opposite"
    )
    text, _ = checked(peers(), draft, insights=[note])
    assert "减少" in text and "增加" in text and text.count(conclusion) == 1
    assert "政策" not in text


def test_same_change_claim_is_not_accepted_for_opposite_signs():
    draft = "甲机构较上月减少{{total_mom}}，乙机构较上月增加{{second_total_mom}}。"
    note = observation(
        "两家均增长。", "total_mom", "second_total_mom", measure="change", relation="same"
    )
    text, result = checked(peers(), draft, insights=[note])
    assert "均增长" not in text and "方向相反" not in text
    assert result["invalid_interpretations"] == [1]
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


@pytest.mark.parametrize("claim", ["持续上升。", "持续增长。"])
def test_sequence_supports_a_turning_point_not_continuous_increase(claim):
    text, bad = checked(trend(), HISTORY, "trend", insights=[trend_note(claim, second="lt")])
    assert claim not in text and "先升后降" not in text and "120万元" in text
    assert bad["invalid_interpretations"] == [1]
    text, result = checked(trend(), HISTORY, "trend", insights=[trend_note("先升后降。")])
    assert "先升后降" in text and not result["partial_analysis"]


def test_correct_trend_stays_in_the_authors_own_words():
    source = trend()
    source["evidence_items"][2].update(value="1800000", display="1800000元")
    source["rows"][2]["metric_value"] = "1800000元"
    draft = "甲机构余额依次为{{jun}}、{{jul}}和{{aug}}。持续上升。"
    text, result = checked(source, draft, "trend")
    assert text.endswith("持续上升。")
    assert not result.get("invalid_comparison") and not result.get("narrative_repaired")


def test_each_trend_movement_uses_adjacent_observations():
    claim = "甲机构余额由{{jun}}跌至{{jul}}，之后回升至{{aug}}。"
    text, _ = checked(trend(), HISTORY, "trend", insights=[trend_note(claim, "gt", "lt")])
    assert "跌至" not in text and "回升" not in text
    assert "100万元" in text and "150万元" in text and "120万元" in text


@pytest.mark.parametrize("variation", [{"date": "2026-07-31"}, {"value_encoding": "unverified"}])
def test_different_date_or_encoding_cannot_support_a_direct_ordering(variation):
    source = peers()
    next(a for a in source["evidence_items"] if a["ref"] == "second_total").update(variation)
    text, result = checked(source, BALANCES, insights=[balance_order("甲机构低于乙机构。", "lt")])
    assert "高于" not in text and "低于" not in text
    assert "100万元" in text and "300万元" in text and result["partial_analysis"]


def test_trend_question_and_unrelated_comment_do_not_assert_a_path():
    draft = "甲机构余额依次为{{jun}}、{{jul}}和{{aug}}。"
    question = "是否持续上升？"
    text, _ = checked(trend(), draft + question, "trend")
    assert question in text
    note = observation("另看其他机构。", "jun")
    text, _ = checked(
        trend(), draft, "trend", insights=[note, trend_note("持续上升。", second="lt")]
    )
    assert "先升后降" not in text and "持续上升" not in text and note["text"] in text


def test_unverified_intermediate_does_not_keep_its_causal_inference():
    draft = "甲机构余额由{{jun}}升至{{jul}}，增加999万元，因此政策奏效，随后回落至{{aug}}。"
    text, result = checked(trend(), draft, "trend")
    assert "999" not in text and "政策" not in text and result["partial_analysis"]
    assert "升至150万元" in text and "回落至120万元" in text


def test_peer_repair_does_not_break_markdown_or_remove_an_anchored_suggestion():
    source, draft = peer_changes()
    draft = draft.replace("甲机构{{total_mom|change}}", "甲机构**降幅**为{{total_mom|change}}")
    with pytest.raises(ApplicationError) as error:
        checked(source, draft)
    assert error.value.code == "ANALYSIS_REPORT_NUMBER"
    draft = draft.replace("**降幅**为", "**变动额**为")
    text, _ = checked(
        source,
        draft + "\n\n建议核对个人存款余额{{personal}}，结合意外变动谨慎判断。",
        insights=[rate_order("乙机构降幅更大。")],
    )
    assert "结合意外变动谨慎判断" in text and "降幅更大" not in text


def test_peer_repair_preserves_an_independent_paragraph_without_an_advice_prefix():
    source, draft = peer_changes()
    note = "下一步可核对客户结构。"
    text, result = checked(source, draft + "\n\n" + note, insights=[rate_order("乙机构降幅更大。")])
    assert "乙机构降幅更大" not in text and text.count(note) == 1
    assert result["report"]["revision_notes"]


def test_requested_peer_must_really_be_present_in_the_answer():
    source = peers()
    source["plan"]["requirements"][0]["question"] = "请在正文分别给出甲机构和乙机构的存款余额。"
    required = [{"metric_code": "total", "org_codes": ["O1", "O2"]}]
    _, result = checked(source, "甲机构各项存款余额为{{total}}。", required=required)
    assert result["partial_analysis"]
    assert result["report"]["requirement_coverage"][0]["status"] != "covered"
    _, complete = checked(
        source, "甲机构各项存款余额为{{total}}，乙机构为{{second_total}}。", required=required
    )
    assert not complete["partial_analysis"]


def test_turning_point_correction_cannot_leave_a_conflicting_modifier():
    wrong = trend_note("甲机构余额由{{jun}}升至{{jul}}，随后继续升至{{aug}}。", second="lt")
    text, result = checked(
        trend(), HISTORY, "trend", insights=[wrong, trend_note("持续上升！", second="lt")]
    )
    assert "继续升至" not in text and "120万元" in text
    assert "持续上升" not in text and "先升后降" not in text
    assert result["invalid_interpretations"] == [1, 2]


@pytest.mark.parametrize("claim", [
    "甲机构余额{{total}}，显著高于乙机构{{second_total}}。",
    "甲机构余额{{total}}，乙机构{{second_total}}。前者高于后者。",
])
def test_order_of_bound_peers_is_independent_of_layout_and_modifiers(claim):
    text, result = checked(peers(), BALANCES, insights=[balance_order(claim, "gt")])
    assert "高于" not in text and "低于" not in text
    assert result["interpretation_issues"] == {"1": "comparison"}


def test_quantity_spelling_does_not_bypass_a_missing_ratio_receipt():
    text, result = checked(peers(), "甲机构余额{{total}}。已增长三倍。")
    assert "三倍" not in text and result["partial_analysis"]


def test_repeated_trend_claim_does_not_leave_an_unverified_second_half():
    note = trend_note("持续上升，连续增长。", second="lt")
    text, _ = checked(trend(), HISTORY, "trend", insights=[note])
    assert "连续增长" not in text and "持续上升" not in text
    assert "先升后降" not in text and text.endswith("120万元。")


def test_approximation_cannot_exchange_issuers():
    from ask_metric.core.errors import ApplicationError

    with pytest.raises(ApplicationError) as exc:
        checked(peers(), "乙机构余额约为{{total}}，甲机构余额约为{{second_total}}。")
    assert exc.value.code == "ANALYSIS_REPORT_REFERENCE"


def test_uncertain_peer_order_cannot_rewrite_valid_analysis_or_title():
    source, draft = peer_changes()
    note = "可先查客群结构，再对照当地市场变化。"
    conclusion = "两家存款规模存在差异。"
    body = "# 存款对照\n\n" + draft + conclusion + "仅凭这些金额不能认定乙机构降幅更大。\n\n" + note
    for preview in (False, True):
        result = report(body, source=source, explicit_comparison_values=True, preview=preview,
                        presentation={"profile": "brief", "document_kind": "report"})
        if not preview:
            text = result["report"]["summary"]
            assert text.startswith("# 存款对照") and note in text and conclusion in text
            assert "变动率" not in text and "| 指标 |" not in text
            assert text.endswith(note) and "减少更多" not in text
        else:
            assert text.startswith(result["preview_text"])


def test_body_missing_explicit_measure_is_partial_but_auxiliaries_are_optional():
    source = peers()
    source["plan"]["requirements"][0]["question"] = "甲机构的各项存款余额和个人存款余额分别是多少？"
    source["rows"] = [
        dict(metric_name=f["metric_name"], org_name=f["org_name"], stat_date=f["date"],
             metric_value=f["display"], value_role="分析时点")
        for f in source["evidence_items"] if f["org_name"] == "甲机构"
    ]
    source["row_count"] = len(source["rows"])
    source["tasks"] = [{"task_id": "t", "status": "succeeded"}]
    opening = "甲机构各项存款余额{{total}}。"
    required = [{"metric_code": code, "org_codes": ["O1"]} for code in ("total", "personal")]
    _, missing = checked(source, opening + "{{personal|cite}}", required=required)
    assert missing["partial_analysis"] and missing["result_completeness"] == "partial"
    assert any("个人存款余额" in gap for gap in missing["gaps"])
    _, delivered = checked(source, opening + "个人存款余额{{personal}}。", required=required)
    assert not delivered["partial_analysis"]


@pytest.mark.parametrize("separator", ["", "\n\n"])
def test_peer_subject_in_a_separate_analysis_is_not_rejected_with_an_order(separator):
    source, draft = peer_changes()
    note = "乙机构仍需核对客户结构。"
    text, _ = checked(source, draft + separator + note, insights=[rate_order("乙机构降幅更大。")])
    assert note in text and "降幅更大" not in text


def test_table_cites_do_not_erase_an_independent_explanation():
    source, draft = peer_changes()
    analysis = "可另查甲机构{{total}}对应的存款期限分布。"
    text, _ = checked(
        source, peer_tables() + "\n\n" + draft + analysis, insights=[rate_order("乙机构降幅更大。")]
    )
    assert "对应的存款期限分布" in text and text.count("| 机构 |") == 2


def test_negated_actual_move_cannot_be_mistaken_for_a_verified_movement():
    draft = "甲机构余额由{{jun}}并未升至{{jul}}，攀升至{{aug}}。"
    text, result = checked(trend(), HISTORY, "trend", insights=[trend_note(draft, "gt", "lt")])
    assert result["invalid_interpretations"] == [1]
    assert "并未" not in text and "攀降" not in text
    assert "100万元、150万元和120万元" in text


def test_formal_measure_still_has_to_match_when_amount_is_approximate():
    from ask_metric.core.errors import ApplicationError

    with pytest.raises(ApplicationError) as exc:
        checked(peers(), "甲机构个人存款余额约为{{total}}。")
    assert exc.value.code == "ANALYSIS_REPORT_REFERENCE"


@pytest.mark.parametrize("wording", ["先升后降", "没有出现回落"])
@pytest.mark.parametrize("relations", [("lt", "gt"), ("lt", "lt")])
def test_comparing_values_never_certifies_the_model_wording(wording, relations):
    text, result = checked(trend(), HISTORY, "trend", insights=[
        trend_note(wording + "。", *relations), observation("可先核查客户结构。", "jun"),
    ])
    assert "100万元、150万元和120万元。" in text and "可先核查客户结构" in text
    if relations == ("lt", "lt"):
        assert wording not in text and result["invalid_interpretations"] == [1]
        assert result["partial_analysis"] and result["report"]["revision_notes"]
    else:
        # 后端只核原值关系，不拿模型自报关系为文字背书。交付由 Agent 再核对文字。
        assert result["interpretation_verification"] == "pending"
        assert result["result_completeness"] != "complete"
        assert [int(p["value"]) for p in result["comparison_path"]] == [1000000, 1500000, 1200000]


@pytest.mark.parametrize("claim", ["甲机构余额更高", "乙机构的余额只有甲机构的一半"])
def test_peer_conclusion_is_verified_against_its_actual_operands(claim):
    text, result = checked(peers(), BALANCES, insights=[balance_order(claim + "。", "gt")])
    assert "低于" not in text and claim not in text and result["invalid_interpretations"] == [1]


@pytest.mark.parametrize("claim", ["两家都在增长", "两家同涨", "两家变动方向完全一致"])
@pytest.mark.parametrize(
    "refs", [("total_mom", "second_total_mom"), ("second_total_mom", "total_mom")]
)
def test_opposite_signs_cannot_certify_a_same_direction_conclusion(claim, refs):
    draft = "甲机构较上月减少{{total_mom}}，乙机构较上月增加{{second_total_mom}}。"
    wrong = observation(claim + "。", *refs, measure="change", relation="same")
    correct = observation("两家走势分化。", *refs, measure="change", relation="opposite")
    text, result = checked(peers(), draft, insights=[wrong, correct])
    assert correct["text"] in text and claim not in text
    assert result["invalid_interpretations"] == [1]


def test_signed_changes_support_amount_order_but_not_rate_order():
    source, draft = peer_changes()
    rate = rate_order("乙机构降幅更大。")
    amount = observation("乙机构的存款变动额高于甲机构。", "second_total_mom", "total_mom",
                         measure="change", relation="gt")
    text, result = checked(source, draft, insights=[rate, amount])
    assert result["interpretation_issues"] == {"1": "comparison"}
    assert amount["text"] in text and rate["text"] not in text and "变动率" not in text
    assert result["partial_analysis"] and "减少7万元" in text and "减少3万元" in text


@pytest.mark.parametrize("literal", ["九百万元", "一亿两千万元", "百分之三十", "五个百分点"])
def test_unbound_spelled_quantities_are_not_signed(literal):
    text, result = checked(peers(), "甲机构余额{{total}}。两者相差" + literal + "。")
    assert literal not in text and "100万元" in text and result["partial_analysis"]


def test_requested_organization_and_metric_are_checked_as_a_pair():
    source = peers()
    question = "请分别列出甲机构和乙机构的各项存款余额和个人存款余额。"
    source["plan"]["requirements"][0]["question"] = question
    part = "甲机构各项存款余额{{total}}，乙机构个人存款余额{{second_personal}}。"
    required = [{"metric_code": code, "org_codes": ["O1", "O2"]} for code in ("total", "personal")]
    _, short = checked(source, part, required=required)
    assert short["partial_analysis"]
    assert short["report"]["requirement_coverage"][0]["status"] == "facts_only"
    assert "甲机构" in str(short["gaps"]) and "乙机构" in str(short["gaps"])
    rest = "乙机构各项存款余额{{second_total}}，甲机构个人存款余额{{personal}}。"
    _, full = checked(source, part + rest, required=required)
    assert not full["partial_analysis"]


@pytest.mark.parametrize("answer", [
    "乙机构各项存款余额{{second_total}}。", "甲机构个人存款余额{{personal}}。",
])
def test_only_one_requested_cell_cannot_be_satisfied_by_another(answer):
    source = peers()
    source["plan"]["requirements"][0]["question"] = "甲机构各项存款余额是多少？"
    _, result = checked(source, answer, required=[{"metric_code": "total", "org_codes": ["O1"]}])
    assert result["partial_analysis"]


@pytest.mark.parametrize("boundary", ["，", "。", "。\n\n"])
@pytest.mark.parametrize("note", [
    "乙机构仍需核对客户结构。",
    "乙机构存款余额结构需要进一步核对。",
    "乙机构需要核查大客户分布。",
    "甲机构和乙机构应分别提供明细。",
    "前者仍需核对客户结构。",
])
def test_peer_name_or_measure_without_comparison_does_not_trigger_rewriting(boundary, note):
    raw = "甲机构余额{{total}}，乙机构余额{{second_total}}"
    text, _ = checked(peers(), raw + boundary + note)
    assert text.endswith(note) and "低于" not in text

    source, draft = peer_changes()
    text, _ = checked(source, draft.removesuffix("。") + boundary + note)
    assert text.endswith(note) and "变动率" not in text


def test_rejecting_a_peer_order_preserves_independent_clauses_with_the_same_issuer():
    source, draft = peer_changes()
    note = "乙机构存款余额结构需要进一步核对。"
    text, result = checked(
        source, draft, insights=[rate_order("乙机构降幅更大。"), observation(note, "second_total")]
    )
    assert note in text and "降幅更大" not in text and "变动率" not in text
    assert result["partial_analysis"] and "减少4万元" in text


@pytest.mark.parametrize("boundary", ["，", "。", "。\n\n"])
@pytest.mark.parametrize("note", [
    "建议对照客户行业、期限分布等。",
    "可进一步核实贷款客户集中度有无提高。",
    "建议核查哪类客户的日均余额下降。",
    "下一步可按网点核对本期新增。",
    "成本也在上升吗？",
])
def test_unrelated_text_after_observations_is_not_a_trend_predicate(note, boundary):
    draft = "甲机构余额依次为{{jun}}、{{jul}}和{{aug}}" + boundary + note
    text, result = checked(trend(), draft, "trend")
    assert note in text and "先升后降" not in text and not result.get("narrative_repaired")


def test_scope_of_a_corrected_trend_stops_before_an_independent_clause():
    note = "建议结合贷款明细核对成本变动等。"
    text, result = checked(trend(), HISTORY, "trend", insights=[
        trend_note("持续上升。", second="lt"), observation(note, "aug"),
    ])
    assert text.startswith(note) and "持续上升" not in text and "先升后降" not in text
    assert result["report"]["body_evidence"][0]["evidence_refs"] == ["aug"]


@pytest.mark.parametrize("july,august", [
    ("至7月底", "至8月27日"), ("至2026年7月31日", "至2026年8月27日"),
    ("截至2026-07-31", "截至2026-08-27"),
])
@pytest.mark.parametrize("change,relation", [("高于", "lt"), ("低于", "gt"), ("持平于", "eq")])
def test_direction_repair_keeps_the_actual_dates_on_both_sides(july, august, change, relation):
    draft = "甲机构余额{{jun}}，" + july + "为{{jul}}，" + august + "为{{aug}}。"
    claim = "中间一期" + change + "前期水平。"
    text, result = checked(trend(), draft, "trend", insights=[trend_note(claim, first=relation)])
    assert text.endswith("甲机构余额100万元，" + july + "为150万元，" + august + "为120万元。")
    assert (claim in text) == (relation == "lt")
    assert result.get("invalid_interpretations", []) == ([] if relation == "lt" else [1])


def test_bound_turning_point_keeps_correct_model_wording():
    draft = "甲机构余额由{{jun}}，7月31日回升至{{jul}}，8月27日回落至{{aug}}。先涨后跌。"
    text, result = checked(trend(), draft, "trend")
    assert text == "甲机构余额由100万元，7月31日回升至150万元，8月27日回落至120万元。先涨后跌。"
    assert not result.get("narrative_repaired")
