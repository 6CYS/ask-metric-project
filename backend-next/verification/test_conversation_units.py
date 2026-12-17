"""同一问数目标在预览、正式交付、补充说明和局部修正中的可见结果。"""

import pytest
from test_analysis_report_claims import observation, report
from test_inquiry_report_claims import add_change_rate, period_source
from test_required_relations import deliver, peers


def comparison_answer(*, monthly_amount="20000", monthly_rate="0.02", **options):
    source, _ = period_source({
        "较同期": {"total": "-40000", "业务甲": "-30000"},
        "较上月": {"total": monthly_amount, "业务甲": "30000"},
    })
    for basis, rate in (("较同期", "-0.04"), ("较上月", monthly_rate)):
        add_change_rate(source, "total" + basis, rate)
    for item in source["metric_descriptors"]:
        if item.get("value_basis") and item["code"] != "total":
            item["base_metric_code"] = item["source_metric_code"]
    goal = {"metric_code": "total", "org_codes": ["O1"], "comparisons": ["mom", "yoy"]}
    return {
        "source": source, "explicit_comparison_values": True,
        "required_observations": [dict(goal, comparison_role=role) for role in ("difference", "rate")],
        **options,
    }


def selection(basis):
    return "{{total" + basis + "|change}} {{total" + basis + "增幅}}"


@pytest.mark.parametrize("first,second", [("较上月", "较同期"), ("较同期", "较上月")])
def test_visible_evidence_units_stay_in_author_order_and_own_only_their_values(first, second):
    block = selection(first)
    options = comparison_answer()
    preview = report(block, preview=True, **options)
    whole = report(block + "\n\n" + selection(second), **options)
    assert not preview.get("requires_full_summary")
    assert whole["report"]["summary"].split("\n\n")[0] == preview["preview_text"]
    assert preview["body_evidence"] == whole["report"]["body_evidence"][:1]
    assert len(whole["report"]["body_evidence"]) == 2
    assert not whole["partial_analysis"]
    for index, period in enumerate([first, second]):
        text = whole["report"]["summary"].split("\n\n")[index]
        assert text.count("各项存款余额") == 1
        assert ("减少4万元" in text and "4%" in text) if period == "较同期" else (
            "增加2万元" in text and "2%" in text
        )
        assert set(whole["report"]["body_evidence"][index]["evidence_refs"]) == {
            "total" + period, "total" + period + "增幅",
        }


@pytest.mark.parametrize("role", ["difference", "rate"])
def test_one_formal_role_cannot_cover_a_missing_coordinate(role):
    other = "增幅" if role == "difference" else ""
    current = selection("较上月") + "\n\n{{total较同期" + other + "}}"
    result = report(current, **comparison_answer())
    assert result["partial_analysis"]
    assert "2万元" in result["public_answer"] and "2%" in result["public_answer"]
    assert ("4万元" in result["public_answer"]) == (role == "rate")
    assert ("4%" in result["public_answer"]) == (role == "difference")


@pytest.mark.parametrize("preview", [False, True])
@pytest.mark.parametrize("invalid", ["{{total较上月增幅}}个百分点", "{{total较上月|change}}亿元"])
def test_conflicting_unit_in_scoped_fact_keeps_separate_evidence(preview, invalid):
    draft = selection("较同期") + "\n\n变化为" + invalid + "。"
    answer = report(draft, **comparison_answer(preview=preview))
    body = answer["preview_text"] if preview else answer["public_answer"]
    assert "4万元" in body and "4%" in body
    assert "个百分点" not in body and "亿元" not in body
    assert ("2%" if "增幅" in invalid else "2万元") in body
    if not preview:
        assert answer["partial_analysis"]
        assert answer["report"]["revision_notes"]
        assert "业务甲" not in body


@pytest.mark.parametrize("preview", [False, True])
@pytest.mark.parametrize("reverse", [False, True])
def test_units_cannot_be_signed_by_another_bad_unit(preview, reverse):
    from ask_metric.core.errors import ApplicationError

    blocks = ["变化为{{total较上月增幅}}个百分点。", "变化为{{total较同期|change}}亿元。"]
    if reverse:
        blocks.reverse()
    with pytest.raises(ApplicationError) as error:
        report("\n\n".join(blocks), **comparison_answer(preview=preview))
    assert error.value.code == "ANALYSIS_REPORT_FORMAT"


def test_invalid_rate_caption_preserves_selected_verified_amounts_without_claim_or_extra_source():
    options = comparison_answer(fallback=True, preserve_valid_conclusions=True)
    draft = (
        "各项存款余额较上月增加{{total较上月|change}}，较上月增幅{{total较上月增幅}}，"
        "较同期减少{{total较同期|change}}，较同期增幅{{total较同期增幅}}。"
    )
    answer = report(draft, **options)
    text = answer["public_answer"]
    assert "增加2万元" in text and "减少4万元" in text
    assert "4%" in text and "2%" in text and "增幅4%" not in text
    assert answer["report"]["revision_notes"]
    assert "业务甲" not in text
    first, last = draft.split("，较同期减少")
    reversed_text = report("较同期减少" + last + first + "。", **options)["public_answer"]
    assert "增加2万元" in reversed_text and "减少4万元" in reversed_text
    both_negative = (
        "各项存款余额较上月减少{{total较上月|change}}，较上月减少{{total较上月增幅}}；"
        "较同期减少{{total较同期|change}}，较同期减少{{total较同期增幅}}。"
    )
    recovered = report(both_negative, **comparison_answer(
        monthly_amount="-20000", monthly_rate="-0.02",
        fallback=True, preserve_valid_conclusions=True,
    ))
    negative_text = recovered["public_answer"]
    assert "减少2万元" in negative_text and "减少4万元" in negative_text
    assert "2%" in negative_text and "4%" in negative_text and not recovered["partial_analysis"]
    for wrong in ("{{unknown}}", "{{total较同期增幅|cite}}", "{{业务甲较同期}}"):
        rejected = report(draft.replace("{{total较同期增幅}}", wrong), **options)
        assert "4%" not in rejected["public_answer"] and rejected["partial_analysis"]
    # 同段里一处坐标错、另一处幅度标签错，数量恢复不能给前一句重新授信。
    for bad_scope in (
        "乙机构的" + draft, "截至2026-08-26，甲机构的" + draft,
        draft.replace("各项存款余额", "业务甲"),
    ):
        misbound = bad_scope.replace("，较同期减少", "。较同期减少")
        rejected = report(misbound, **options)
        assert rejected["partial_analysis"] and "增加2万元" not in rejected["public_answer"]
    for mismatch in (
        {"org_codes": ["O2"]}, {"dates": ["2026-08-26"]},
        {"comparison_basis": "period_values"}, {"comparison_role": "difference"},
    ):
        goals = [dict(goal, **mismatch) for goal in options["required_observations"]]
        rejected = report(draft, **dict(options, required_observations=goals))
        assert "4%" not in rejected["public_answer"] and rejected["partial_analysis"]


def test_structured_delivery_cannot_publish_reversed_text_or_a_context_free_peer_comparison():
    wrong = observation("甲机构高于乙机构。", "total", "second_total", relation="lt")
    answer = deliver(peers(), "{{total}} {{second_total}}", [wrong])
    assert "甲机构高于" not in answer["public_answer"] and "低于" in answer["public_answer"]
    assert deliver(peers(), "{{total}}", preview=True).get("requires_full_summary")
    assert deliver(peers(), "{{total}} {{second_total}}")["partial_analysis"]
    listed = deliver(peers(), "{{second_total}} {{total}}", order=False)
    assert "高于" not in listed["public_answer"]


@pytest.mark.parametrize(
    "period,relation,label", [("较上月", "lt", "增加额"), ("较同期", "gt", "减少额")]
)
def test_same_basis_amounts_retain_direction_without_inventing_a_rate(period, relation, label):
    refs = ["total" + period, "业务甲" + period]
    note = observation("", *refs, measure="magnitude", relation=relation)
    note.pop("text")
    body = "{{" + refs[0] + "|change}} {{" + refs[1] + "|change}}"
    result = report(body, **comparison_answer(interpretations=[note]))
    sentence = result["report"]["summary"]
    assert label in sentence and ("低于" if relation == "lt" else "高于") in sentence
    assert "增幅" not in sentence and "降幅" not in sentence


def test_a_separate_rejected_claim_leaves_the_confirmed_changes_and_investigation_intact():
    refs = ["total较上月", "total较同期"]
    issue = observation("错误的方向", *refs, measure="magnitude", relation="gt")
    question = "到期续作时点是否影响了两次观察？"
    plan = {
        "purpose": "hypothesis", "evidence_refs": refs[:1],
        "investigation": {"question": question, "approach": "按到期日期分组核对续作记录。"},
    }
    options = comparison_answer(interpretations=[issue, plan])
    answer = report(selection("较上月") + "\n\n" + selection("较同期"), **options)
    assert "错误的方向" not in answer["public_answer"]
    assert answer["invalid_interpretations"] == [1]
    assert answer["report"]["investigations"][0]["question"] == question
    assert not answer["partial_analysis"]
    assert "2万元" in answer["public_answer"] and "4万元" in answer["public_answer"]

@pytest.mark.parametrize("reverse", [True, False])
def test_author_selected_paragraphs_survive_optional_comparison_and_incremental_preview(reverse):
    refs = ["total", "second_total"]
    if reverse:
        refs.reverse()
    blocks = ["{{" + ref + "}}" for ref in refs]
    text = "\n\n".join(blocks)
    early = [deliver(peers(), block, preview=True, order=False) for block in blocks]
    whole = deliver(peers(), text, preview=True, order=False)
    check = observation("", *refs, relation="gt" if reverse else "lt")
    check.pop("text")
    answer = deliver(peers(), text, [check], order=False)["report"]
    assert not any(p.get("requires_full_summary") for p in [whole, *early])
    assert whole["preview_text"] == "\n\n".join(p["preview_text"] for p in early)
    assert answer["summary"].startswith(whole["preview_text"] + "\n\n")
    assert answer["body_evidence"][:2] == whole["body_evidence"]
    assert len(answer["body_evidence"]) == 3


def test_unavailable_operand_does_not_remove_an_independent_verified_comparison():
    note = dict(evidence_refs=["total","second_total","unknown"], comparisons=[
        dict(input_refs=["total","second_total"],measure="value",relation="lt"),
        dict(input_refs=["total","unknown"],measure="value",relation="gt"),
    ])
    result = deliver(peers(), "{{total}} {{second_total}}", [note])
    assert "低于" in result["public_answer"] and "unknown" not in result["public_answer"]
    assert not result.get("missing_comparison_count")
    assert result["comparison_feedback"]["1"] == {"2": []}


def test_conditional_advice_is_separate_from_verified_claims_and_requires_a_visible_anchor():
    advice = "建议先看资金能否留存。仅看期末余额，分不清到期日错位和客户转出。"
    plan = dict(
        question="到期的资金去了哪里？", approach="按到期日核对续作记录。",
        condition="资金只是跨月续作。", rationale=advice,
    )

    def publish(anchor, proposal):
        note = dict(purpose="follow_up", evidence_refs=[anchor], investigation=proposal)
        return report(selection("较上月") + "\n\n" + selection("较同期"),
                      **comparison_answer(interpretations=[note]))
    answer = publish("total较上月", plan)
    assert not answer["partial_analysis"] and advice not in answer["public_answer"]
    assert answer["report"]["investigations"][0]["rationale"] == advice
    assert answer["report"]["investigations"][0]["condition"] == plan["condition"]
    assert plan["condition"] not in answer["public_answer"]
    for field in ("condition", "rationale"):
        for invalid in (None, "流失了五百万元。"):
            incomplete = publish("total较上月", dict(plan, **{field: invalid}))
            kept = incomplete["report"]["investigations"][0]
            assert kept["question"] == plan["question"] and kept["approach"] == plan["approach"]
            assert not ({"condition", "rationale"} & kept.keys())
    assert answer["report"]["investigations"][0]["status"] == "unverified"
    assert not publish("业务甲较上月", plan)["report"].get("investigations")
    qualitative = dict(
        question="为什么需要统一成本分摊口径？",
        approach="先统一成本分摊口径。",
        condition="有一部分是分摊口径变化。",
        rationale="目前不能判断是单一成因还是多项因素共同作用。",
    )
    decision = publish("total较上月", qualitative)["report"]["investigations"][0]
    assert all(decision[key] == text for key, text in qualitative.items())
    for extra in (
        "客户流失了两百万元。", "{{total较上月}}", "增长23%",
        "流失了两 百 万 元", "｛｛unknown｝｝", "增长三成", "同比减少一成半。", "减少三成五。",
    ):
        rejected = publish("total较上月", dict(plan, rationale=extra))
        assert rejected["interpretation_issues"]["1"] == "investigation.rationale"
        kept = rejected["report"]["investigations"][0]
        assert "rationale" not in kept and kept["approach"] == plan["approach"]
        assert "2万元" in rejected["public_answer"]


def test_adding_an_investigation_cannot_move_change_marks():
    text = selection("较上月") + "\n\n" + selection("较同期")
    note = dict(purpose="hypothesis", evidence_refs=["total较上月"],
                investigation=dict(question="月末集中到期了吗？", approach="按到期日比较续作与净流出。"))
    base = report(text, **comparison_answer())["report"]
    extra = report(text, **comparison_answer(interpretations=[note]))["report"]
    assert base["presentation"]["changes"]
    assert extra["presentation"]["changes"] == base["presentation"]["changes"]
    assert base["body_evidence"] == extra["body_evidence"]
    assert extra["investigations"][0]["approach"] == note["investigation"]["approach"]


def diagnosed(
    kind="composition", relation=None, *, reverse=False, invalid_basis=False, text="", amounts=None,
):
    from test_model_explanations import deliver as publish
    from test_report_lineage import report_source

    source, service, request = report_source(kind)
    request.attribution_refs = [request.lineage_ref]
    request.lineage_ref = None
    request.attribution_goal = "cause"
    request.explicit_comparison_values = True
    changes = [item["ref"] for item in source["evidence_items"]
               if item["metric_code"].endswith("-mom")]
    if amounts:
        for item, amount in zip(source["evidence_items"], amounts, strict=True):
            item["value"] = str(amount)
    if invalid_basis:
        source["evidence_items"][0]["value"] = "1199"
    request.summary = "\n\n".join("{{" + ref + "|change}}" for ref in changes)
    note = dict(purpose="follow_up", evidence_refs=[changes[1]], investigation={
        "question": "到期后资金去哪了？", "approach": "区分原账户续作、行内转存与转出行外。",
    })
    refs = changes[1:][::-1] if reverse else changes[1:]
    checks = [observation(text, *refs, relation=relation, measure="change")] if relation else []
    if checks and not text:
        checks[0].pop("text")
    return publish(request, service, [*checks, note])


def test_directional_contrast_and_offset_are_distinct_choices_of_analysis():
    facts = diagnosed()["report"]
    contrast = diagnosed(relation="opposite")["report"]
    offset = diagnosed(relation="offset")
    for item in (facts, contrast, offset["report"]):
        assert "|---" not in item["summary"]
        assert item["investigations"][0]["question"] == "到期后资金去哪了？"
        assert [row["evidence_refs"] for row in item["body_evidence"][:3]] == [
            [code + "-mom:2026-08-31"] for code in ("total", "retail", "company")
        ]
    assert offset["partial_analysis"]
    assert not offset.get("invalid_interpretations")
    assert "抵消" not in facts["summary"] + contrast["summary"]
    observation = contrast["summary"].split("\n\n")[3]
    assert "个人存款" in observation and "增加" in observation
    assert "对公存款" in observation and "减少" in observation
    sentence = offset["report"]["summary"].split("\n\n")[3]
    assert "个人存款" in sentence and "对公存款" in sentence and "抵消" in sentence


@pytest.mark.parametrize("left,right", [(106, 107), (1, 2)])
def test_tiny_offset_preserves_absolute_order_and_direction(left, right):
    amounts = [1000, 999, -1, 300, 300 + left, left, 700, 700 - right, -right]
    for relation in ("offset", "opposite"):
        answer = diagnosed(relation=relation, amounts=amounts)
        sentence = answer["report"]["summary"].split("\n\n")[3]
        assert "减少负值" not in sentence
        if relation == "offset":
            assert f"增加{left}元" in sentence and f"减少{right}元" in sentence


@pytest.mark.parametrize("options", [{"kind": "classification"}, {"reverse": True}, {"invalid_basis": True}])
def test_direction_is_insufficient_proof_for_an_offset(options):
    answer = diagnosed(**options, relation="offset")
    assert answer["interpretation_issues"]["1"] == "comparison"
    assert "抵消" not in answer["public_answer"]
    assert answer["report"]["investigations"][0]["question"] == "到期后资金去哪了？"


@pytest.mark.parametrize("bad", ["个人存款减少，对公存款增加。", "已确定是客户流失所致。"])
def test_correct_comparison_never_confirms_the_unbound_conclusion(bad):
    answer = diagnosed(relation="opposite", text=bad)
    assert bad not in answer["public_answer"]
    assert answer["interpretation_issues"]["1"] == "expression"
    assert answer["report"]["investigations"][0]["approach"] == "区分原账户续作、行内转存与转出行外。"


@pytest.mark.parametrize("first,second", [("total", "业务甲"), ("业务甲", "total")])
@pytest.mark.parametrize("basis", ["较同期", "较上月"])
def test_chosen_comparison_without_asserted_order_uses_raw_amount_once(first, second, basis):
    refs = [first + basis, second + basis]
    note = dict(evidence_refs=refs, comparisons=[dict(input_refs=refs, measure="magnitude")])
    body = " ".join("{{" + r + "}}" for r in refs)
    args = comparison_answer(interpretations=[note], presentation={"profile": "diagnostic"})
    answer = report(body, **args)
    text = answer["report"]["summary"]
    assert "增加额" in text if basis == "较上月" else "减少额" in text
    assert ("高于" if (basis == "较同期") == (first == "total") else "低于") in text
    assert "主因" not in text and "百分" not in text
    assert text.count("3万元") == 1
    cited = [row for row in answer["report"]["body_evidence"]
             if row.get("displayed_refs", row["evidence_refs"])]
    assert text.count("3万元") == text.count("万元") - 1
    assert len(cited) == 1 and set(cited[0]["evidence_refs"]) == set(refs)
    # 结构关系正确也不能证明写反的原文，更不代表直接因果。
    wrong = dict(note, text="已证实是业务甲流失造成的。")
    invalid = report(body, **dict(args, interpretations=[wrong]))
    assert "已证实" not in invalid["public_answer"]
    assert invalid["invalid_interpretations"] == [1]


@pytest.mark.parametrize("measure", ["value", "change"])
@pytest.mark.parametrize("basis", ["较同期", "较上月"])
@pytest.mark.parametrize("reverse", [False, True])
def test_signed_difference_preserves_direction_and_abs_order_for_both_input_orders(
    measure, basis, reverse,
):
    refs = ["total" + basis, "业务甲" + basis][::-1 if reverse else 1]
    note = dict(evidence_refs=refs, comparisons=[dict(input_refs=refs, measure=measure)])
    checked = report(" ".join("{{" + r + "}}" for r in refs), **comparison_answer(
        interpretations=[note], presentation={"profile": "diagnostic"},
    ))
    line = checked["report"]["summary"].split("\n\n")[0]
    assert ("减少额" if basis == "较同期" else "增加额") in line
    greater = (basis == "较同期") != reverse
    assert ("高于" if greater else "低于") in line
    assert "-3万元" not in line and "3万元" in line
    visible = [row for row in checked["report"]["body_evidence"]
               if row.get("displayed_refs", row["evidence_refs"])]
    assert [row["evidence_refs"] for row in visible] == [refs]
    assert checked["report"]["summary"].count("万元") == 2
    assert "原因" not in line and "抵消" not in line


def test_unstated_order_does_not_turn_a_failed_or_incompatible_comparison_into_success():
    left, right = "total较同期", "业务甲较同期"
    crossed = "业务甲较上月"
    refs = [left, right, crossed]
    note = dict(evidence_refs=refs, comparisons=[
        dict(input_refs=[left, right], measure="magnitude", relation="lt"),
        dict(input_refs=[left, crossed], measure="magnitude"),
        dict(input_refs=[right, left], measure="magnitude"),
    ])
    text = " ".join("{{" + r + "}}" for r in refs)
    answer = report(text, **comparison_answer(interpretations=[note]))
    assert answer["comparison_feedback"]["1"] == {"1": ["gt"], "2": []}
    assert "低于" in answer["report"]["summary"]
    assert "3万元" in answer["report"]["summary"] and "4万元" in answer["report"]["summary"]
    assert "抵消" not in answer["public_answer"]


def test_author_asks_for_the_order_and_omits_a_separate_precomputed_answer():
    check = {"input_refs": ["second_total", "total"], "measure": "value"}
    notes = [dict(evidence_refs=check["input_refs"], comparisons=[check])]
    answer = deliver(peers(), "{{second_total}} {{total}}", notes)
    assert not answer["partial_analysis"] and "高于" in answer["public_answer"]
    assert "低于" not in answer["public_answer"]
    assert len(answer["report"]["body_evidence"]) == 1
    # 改成方向或同号，不满足原本的孰高要求。
    wrong = dict(notes[0], comparisons=[dict(check, relation="same")])
    assert deliver(peers(), "{{second_total}} {{total}}", [wrong])["partial_analysis"]


@pytest.mark.parametrize("reverse", [False, True])
@pytest.mark.parametrize("copies", [1, 2])
def test_recovered_value_paragraphs_do_not_repeat_a_verified_order(reverse, copies):
    source = peers()
    metric = next(m for m in source["metric_descriptors"] if m["code"] == "total")
    metric.update(semantic_status="catalog_only", value_basis="当日数",
                  frequency=None, quantity_kind=None)
    refs = ["second_total", "total"] if reverse else ["total", "second_total"]
    note = {"evidence_refs": refs, "comparisons": [{"input_refs": refs, "measure": "value"}]}
    statement = "甲机构各项存款余额为{{total}}，乙机构为{{second_total}}，前者更高。"
    body = "\n\n".join([statement] * copies)
    preview = deliver(source, body, [note], preview=True)
    assert preview["requires_full_summary"]
    result = deliver(source, body, [note])
    assert not result["partial_analysis"]
    text = result["report"]["summary"]
    assert ("高于" if reverse else "低于") in text and "前者" not in text
    assert "未确认" in text
    rows = [r for r in result["report"]["body_evidence"] if r.get("evidence_refs")]
    assert len(rows) == 1 and set(rows[0]["evidence_refs"]) == set(refs)
    unresolved = deliver(source, body)
    assert unresolved["partial_analysis"] and unresolved["missing_comparison_count"] == 1
    assert set(unresolved["report"]["body_evidence"][0]["evidence_refs"]) == set(refs)


@pytest.mark.parametrize("reverse", [False, True])
@pytest.mark.parametrize("split", [False, True])
def test_unpublished_group_of_selected_facts_is_not_repeated_after_all_comparisons(reverse, split):
    groups = [["total" + base, "业务甲" + base] for base in ("较同期", "较上月")]
    if reverse:
        groups = [pair[::-1] for pair in reversed(groups)]
    refs = [ref for pair in groups for ref in pair]
    body = " ".join("{{" + ref + "|change}}" for ref in refs)
    checks = [dict(input_refs=pair, measure="value") for pair in groups]
    notes = ([dict(evidence_refs=pair, comparisons=[check])
              for pair, check in zip(groups, checks, strict=True)] if split
             else [dict(evidence_refs=refs, comparisons=checks)])
    args = comparison_answer(interpretations=notes, presentation={"profile": "diagnostic"})
    assert report(body, **dict(args, preview=True))["requires_full_summary"]
    answer = report(body, **args)["report"]
    shown = [
row for row in answer["body_evidence"] if row.get("displayed_refs", row["evidence_refs"])
    ]
    assert [row["evidence_refs"] for row in shown] == (groups if split else [refs])
    assert answer["summary"].count("万元") == 4
    assert "增加额" in answer["summary"] and "减少额" in answer["summary"]
    # 第二对不成立时，挑出的另一组值仍须可见。不能只按引用集合去重。
    bad = dict(input_refs=[groups[1][0], groups[0][1]], measure="value")
    mixed = report(
body, **dict(args, interpretations=[dict(evidence_refs=refs, comparisons=[checks[0], bad])])
    )
    assert mixed["comparison_feedback"]["1"]["2"] == []
    retained = mixed["report"]["body_evidence"]
    assert any(set(row["evidence_refs"]) >= set(groups[1]) for row in retained)
    assert all(display in mixed["public_answer"] for display in ["4万元", "3万元", "2万元"])


@pytest.mark.parametrize("reverse", [False, True])
@pytest.mark.parametrize("mode", ["", "|change"])
def test_requested_board_shows_the_signed_position_of_each_selected_value(mode, reverse):
    from test_analysis_report_tables import ranking_source

    source = ranking_source()
    source["execution_mode"] = "inquiry"
    goal = {"metric_code": "total_mom", "org_codes": source["org_codes"], "ranking": True}
    rows = ["{{" + ref + mode + "}}" for ref in ("total_mom", "other_mom")]
    if reverse:
        rows.reverse()
    result = report(
        "\n\n".join(rows), source=source, explicit_comparison_values=True,
        required_observations=[goal],
    )
    summary = result["report"]["summary"]
    assert "第1名" in summary and "第2名" in summary
    assert (summary.index("第1名") > summary.index("第2名")) == reverse
    displayed = [
        set(item.get("displayed_refs", item["evidence_refs"]))
        for item in result["report"]["body_evidence"]
    ]
    assert any({"rank-1", "total_mom"} <= refs and "rank-2" not in refs for refs in displayed)
    assert any({"rank-2", "other_mom"} <= refs and "rank-1" not in refs for refs in displayed)
    assert not any("名次" in item for item in result["report"].get("unanswered_objects", []))


@pytest.mark.parametrize("variant", [
"auxiliary", "different_scope", "unverified", "different_day", "one"
])
def test_rank_projections_never_add_another_org_or_fabricate_a_position(variant):
    from test_analysis_report_tables import ranking_source

    source = ranking_source()
    source["execution_mode"] = "inquiry"
    goal = {"metric_code": "total_mom", "org_codes": source["org_codes"], "ranking": True}
    if variant == "unverified":
        source["observations"] = [o for o in source["observations"] if o.get("ref") != "rank-1"]
    elif variant == "different_scope":
        goal["org_codes"] = ["O2"]
    elif variant == "different_day":
        goal["dates"] = ["2025-01-01"]
    elif variant == "auxiliary":
        goal.pop("ranking")
    result = report(
        "{{total_mom|change}}", source=source, explicit_comparison_values=True,
        required_observations=[goal],
    )
    text = result["report"]["summary"]
    assert ("第1名" in text) == (variant == "one")
    assert "第2名" not in text and "rank-2" not in str(result["report"]["body_evidence"])
    if variant == "one":
        assert result["partial_analysis"]


@pytest.mark.parametrize("additional", ["|higher_count", "|mean", "|cite"])
def test_rank_distribution_or_citation_alone_cannot_replace_an_explicit_position(additional):
    from test_analysis_report_tables import amount_ranking

    from ask_metric.application.analysis_execution import _with_ranking_counts

    source = _with_ranking_counts(amount_ranking())
    source["execution_mode"] = "inquiry"
    goal = {"metric_code": "total_mom", "org_codes": source["org_codes"], "ranking": True}
    result = report(
        "{{total_mom}}\n\n{{rank-1" + additional + "}}", source=source,
        explicit_comparison_values=True, required_observations=[goal],
    )
    assert result["report"]["summary"].count("第1名") == 1
    assert "尚未覆盖" not in result["public_answer"]


@pytest.mark.parametrize("variant", ["forward", "reverse", "opposite",
                                  "wrong", "text", "other_turn",
                                     "no_anchor", "different_scope", "incomplete", "supplement"])
def test_only_independent_verified_cause_contrasts_can_stream_before_investigation(variant):
    from test_model_explanations import deliver as publish
    from test_report_lineage import report_source

    source, service, req = report_source()
    original = service.semantics(object())
    service.semantics = lambda actor, **kwargs: original
    source.update(scope_id="s", execution_turn_id="op", actual_dates=["2026-08-31"])
    source["evidence_items"] = [
a for a in source["evidence_items"] if a["metric_code"].endswith("-mom")
    ]
    refs = [a["ref"] for a in source["evidence_items"]]
    req.attribution_refs = refs[:1] if variant != "no_anchor" else []
    req.lineage_ref = None
    req.attribution_goal = "cause"
    req.explicit_comparison_values = True
    req.requested_org_codes = source["org_codes"]
    req.summary = "\n\n".join("{{" + ref + "}}" for ref in refs)
    if variant == "other_turn":
        req.context_run_refs = req.run_refs.copy()
        req.focus_refs = refs
    if variant == "different_scope":
        source["inquiry_scope_role"] = "reference"
    if variant == "incomplete":
        source["complete"] = False
    if variant == "supplement":
        req.summary += "\n\n未经核实的补充结论。"
    pair = refs[1:][::-1] if variant == "reverse" else refs[1:]
    check = {"measure": "change", "input_refs": pair}
    if variant in {"opposite", "wrong"}:
        check["relation"] = "opposite" if variant == "opposite" else "same"
    note = dict(evidence_refs=pair, comparisons=[check])
    if variant == "text":
        note["text"] = "两项同步下降。"
    from ask_metric.core.errors import ApplicationError
    try:
        preview = publish(req.model_copy(update={"preview": True}), service, [note])
    except ApplicationError as error:
        assert (variant in {"other_turn", "different_scope", "no_anchor", "supplement"}
                and error.status_code == 422)
        return
    if variant not in {"forward", "reverse", "opposite"}:
        assert preview.get("requires_full_summary")
        return
    assert not preview.get("requires_full_summary")
    assert preview["body_evidence"][0]["paragraph"] == 1
    assert set(preview["body_evidence"][0]["evidence_refs"]) == set(pair)
    assert "个人存款" in preview["preview_text"] and "对公存款" in preview["preview_text"]
    plan = dict(purpose="follow_up", evidence_refs=pair[:1],
                investigation=dict(question="到期后是否续作？", approach="按期限区分到期和续作。"))
    final = publish(req, service, [note, plan])
    assert preview["preview_text"] in final["report"]["summary"]
    assert "续作" not in preview["preview_text"]


@pytest.mark.parametrize("reverse", [False, True])
def test_related_comparisons_state_shared_coordinates_once_but_keep_each_basis(reverse):
    groups = [["total" + base, "业务甲" + base] for base in ("较同期", "较上月")]
    if reverse:
        groups.reverse()
    refs = [ref for pair in groups for ref in pair]
    note = dict(
evidence_refs=refs, comparisons=[dict(input_refs=pair, measure="magnitude") for pair in groups]
    )
    args = comparison_answer(interpretations=[note], presentation={"profile": "diagnostic"})
    answer = report(" ".join("{{" + ref + "}}" for ref in refs), **args)["report"]
    paragraph = answer["summary"].split("\n\n")[0]
    day = args["source"]["evidence_items"][0]["date"]
    assert paragraph.count(day) == 1
    assert paragraph.count("较上月") == paragraph.count("较同期") == 1
    assert (paragraph.index("较上月") < paragraph.index("较同期")) is reverse
    assert paragraph.count("万元") == 4 and "减少额" in paragraph and "增加额" in paragraph
    assert "高于" in paragraph and "低于" in paragraph


@pytest.mark.parametrize("reverse", [True, False])
@pytest.mark.parametrize("measure", ["magnitude", "change"])
def test_mixed_directions_do_not_hide_the_other_comparison_or_double_its_amounts(reverse, measure):
    first = ["total较同期", "业务甲较同期"]
    opposed = ["total较上月", "业务甲较上月"]
    if reverse:
        opposed.reverse()
    refs = first + opposed
    checks = [dict(input_refs=first, measure="magnitude"),
              dict(input_refs=opposed, measure=measure)]
    if measure == "change":
        checks[1]["relation"] = "opposite"
    args = comparison_answer(
        monthly_amount="-20000", presentation={"profile": "diagnostic"},
        interpretations=[dict(evidence_refs=refs, comparisons=checks)],
    )
    body = " ".join("{{" + ref + "|change}}" for ref in refs)
    result = report(body, **args)
    text = result["report"]["summary"]
    assert text.count("万元") == 4
    assert "减少" in text and "增加" in text
    if measure == "magnitude":
        clause = text.split("较上月", 1)[1].split("。", 1)[0]
        assert "增加额" in clause and "减少额" in clause
        assert ("高于" if reverse else "低于") in clause
        assert ("低于" if reverse else "高于") not in clause
        assert (clause.index("增加额") < clause.index("减少额")) == reverse
    assert not result.get("comparison_feedback")


@pytest.mark.parametrize("reverse", [True, False])
@pytest.mark.parametrize("positive", [True, False])
def test_direction_is_computed_only_from_verified_changes_not_an_offset(reverse, positive):
    amounts = [1000, 1400, 400, 300, 400, 100, 700, 1000, 300] if positive else None
    result = diagnosed(relation="direction", reverse=reverse, amounts=amounts)
    assert not result.get("invalid_interpretations")
    paragraph = result["report"]["summary"].split("\n\n")[3]
    assert "个人存款" in paragraph and "对公存款" in paragraph
    assert "增加" in paragraph and (("减少" in paragraph) != positive)
    assert "抵消" not in paragraph and "同号" not in paragraph
    false = diagnosed(relation="opposite" if positive else "same", reverse=reverse, amounts=amounts)
    assert false["interpretation_issues"]["1"] == "comparison"


def test_automatic_direction_does_not_certify_unbound_text():
    bad = "个人存款减少，对公存款增加，所以确定是对公客户流失。"
    result = diagnosed(relation="direction", text=bad)
    assert bad not in result["public_answer"] and result.get("invalid_interpretations")
    assert result["report"]["investigations"]


@pytest.mark.parametrize("amount", ["-30000", "30000"])
def test_equal_magnitudes_do_not_invent_strict_order_or_lose_the_sign(amount):
    refs = ["total较上月", "业务甲较上月"]
    args = comparison_answer(
        monthly_amount=amount, presentation={"profile": "diagnostic"},
        interpretations=[dict(
            evidence_refs=refs, comparisons=[dict(input_refs=refs, measure="magnitude")],
        )],
    )
    body = " ".join("{{" + ref + "|change}}" for ref in refs)
    result = report(body, **args)
    text = result["report"]["summary"]
    assert text.count("3万元") == 2
    assert "等于" in text and "高于" not in text and "低于" not in text
    assert ("减少额" in text) == amount.startswith("-")


@pytest.mark.parametrize("recovery,history", [(False, False), (True, False), (False, True)])
def test_report_date_limitation_is_not_a_missing_point(recovery, history):
    from test_required_relations import point_with_notes, single_value_case

    options, name, value = single_value_case(True, extra=None)
    options["source"]["metric_descriptors"][0].update(
        semantic_status="catalog_only", value_basis="当日数", frequency=None, quantity_kind=None,
    )
    reply = point_with_notes(options, name + value + "。", [], recovery=recovery, history=history)
    assert not reply["partial_analysis"] and not reply["gaps"]
    assert reply["public_answer"].count("未确认累计起点") == 1
    assert reply["report"]["presentation"]["labels"]["gaps"] not in reply["public_answer"]


@pytest.mark.parametrize("text", [
    "先看期限错配还是客户留存，决定优先跟进哪类到期账户？",
    "是否先追查流失的五百万元？", "是否核查{{total较上月}}？", "增长３％是否可信？",
])
def test_investigation_decision_is_not_a_fact_or_a_replacement_for_an_unanswered_goal(text):
    plan = dict(question="到期款能否对应续作？", approach="按客户和到期日核对续作。", decision=text)
    item = dict(purpose="follow_up", evidence_refs=["total较上月"], investigation=plan)
    result = report(selection("较上月"), **comparison_answer(interpretations=[item]))
    visible = result["report"]["investigations"][0]
    assert visible["status"] == "unverified"
    assert text not in result["public_answer"]
    assert visible["question"] == plan["question"] and visible["approach"] == plan["approach"]
    assert result["partial_analysis"]
    if text.startswith("先看"):
        assert visible["decision"] == text
    else:
        assert "decision" not in visible
        assert result["interpretation_issues"]["1"] == "investigation.decision"
    missing = dict(item, evidence_refs=["业务甲较上月"])
    result = report(selection("较上月"), **comparison_answer(interpretations=[missing]))
    assert not result["report"].get("investigations")


@pytest.mark.parametrize("broken", ["decision", "condition", "rationale", "question", "approach"])
def test_independent_investigation_fields_do_not_mask_each_other(broken):
    plan = {
        "question": "到期款能否对应续作？", "approach": "按客户和到期日核对续作。",
        "condition": "续作办理时间有偏移", "rationale": "优先核对办理时点。",
        "decision": "先看办理时点，还是查客户留存？",
    }
    plan[broken] = "未经核实的３％"
    item = dict(purpose="follow_up", evidence_refs=["total较上月"], investigation=plan)
    answer = report(selection("较上月"), **comparison_answer(interpretations=[item]))
    reasons = answer["interpretation_issues"]["1"].removeprefix("investigation.").split("+")
    assert broken in reasons
    assert plan[broken] not in str(answer["report"].get("investigations"))
    if broken in ("question", "approach"):
        assert not answer["report"].get("investigations")
        return
    visible, = answer["report"]["investigations"]
    assert visible["status"] == "unverified"
    assert all(visible[key] == plan[key] for key in ("question", "approach"))
    if broken == "decision":
        assert "decision" not in visible
        assert all(visible[key] == plan[key] for key in ("condition", "rationale"))
    else:
        assert visible["decision"] == plan["decision"]
        assert not {"condition", "rationale"} & visible.keys()
    assert all(text not in answer["public_answer"] for text in plan.values())


def cross_period_changes(*, ratio=False, reverse=False, month="-20000", relation="direction"):
    values = {
        "较同期": {"total": "-0.013" if ratio else "-40000"},
        "较上月": {"total": month},
    }
    source, _ = period_source(values, units={"total": "%"} if ratio else None)
    for item in source["metric_descriptors"]:
        if item["code"] != "total":
            item["base_metric_code"] = item["source_metric_code"]
            if ratio:
                item.update(value_encoding="ratio",
                            analysis_hint={"comparison_role": "difference"})
    refs = ["total较同期", "total较上月"]
    if reverse:
        refs.reverse()
    check = dict(input_refs=refs, measure="change", relation=relation)
    note = dict(evidence_refs=refs, comparisons=[check])
    return dict(source=source, explicit_comparison_values=True, interpretations=[note])


@pytest.mark.parametrize("ratio", [False, True])
@pytest.mark.parametrize("reverse", [False, True])
@pytest.mark.parametrize("increase", [False, True])
def test_visible_changes_keep_both_bases_and_express_their_directions_once(ratio, reverse, increase):
    amount = "0.007" if ratio else "20000"
    args = cross_period_changes(
        ratio=ratio, reverse=reverse, month=amount if increase else "-" + amount,
    )
    answer = report("{{total较上月|change}} {{total较同期|change}}", **args)
    assert not answer.get("invalid_interpretations")
    summary = answer["report"]["summary"]
    rows = answer["report"]["body_evidence"]
    finding, = [row for row in rows if row.get("interpretation_index")]
    assert set(finding["evidence_refs"]) == {"total较同期", "total较上月"}
    paragraph = summary.split("\n\n")[finding["paragraph"] - 1]
    assert ("较同期" in paragraph and "较上月" in paragraph
            and "减少" in paragraph and ("增加" in paragraph) == increase)
    assert (paragraph.index("较上月") < paragraph.index("较同期")) == reverse
    assert summary.count("个百分点" if ratio else "万元") == 2
    assert "抵消" not in summary and "贡献" not in summary


@pytest.mark.parametrize("problem", ["different", "encoded", "role", "basis", "unsupported",
                                    "opposite", "order", "offset", "magnitude", "bad_unit"])
def test_period_direction_does_not_prove_another_relation_or_another_ratio(problem):
    from ask_metric.application.report_claims import NumericComparison

    args = cross_period_changes(ratio=True, month="-0.007")
    check = args["interpretations"][0]["comparisons"][0]
    facts = {f["ref"]: f for f in args["source"]["evidence_items"]}
    metrics = {m["code"]: m for m in args["source"]["metric_descriptors"]}
    second = metrics["total较上月"]
    presentations = {r: dict(kind="ratio", unit="个百分点") for r in check["input_refs"]}
    if problem == "different":
        second["base_metric_code"] = "other"
    elif problem == "encoded":
        del second["value_encoding"]
    elif problem == "role":
        second["analysis_hint"]["comparison_role"] = "rate"
    elif problem == "basis":
        facts["total较上月"]["base_date"] = "2000-01-31"
    elif problem == "unsupported":
        presentations["total较上月"]["unit"] = "%"
    elif problem == "bad_unit":
        facts["total较上月"]["unit"] = "元"
    elif problem == "magnitude":
        check.update(measure="magnitude", relation="order")
    else:
        check["relation"] = problem
    candidate = NumericComparison.model_validate(check)
    allowed = candidate.relations(facts, metrics, presentations, set())
    assert not allowed if problem != "opposite" else allowed == ["same"]
