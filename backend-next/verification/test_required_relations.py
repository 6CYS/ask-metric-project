"""相同事实、不同交付要求，以及错误文字与真实关系的正反对照。"""

import pytest
from test_analysis_report_claims import observation, report
from test_report_comparison_delivery import BALANCES, peers

from ask_metric.application.analysis_report_coverage import _measure_keys

TARGET = {"metric_code": "total", "org_codes": ["O1", "O2"], "dates": ["2026-08-27"]}


def deliver(source, body=BALANCES, notes=None, *, order=True, preview=False):
    return report(
        body,
        source=source,
        interpretations=notes,
        explicit_comparison_values=True,
        required_observations=[dict(TARGET, relation="order") if order else TARGET],
        preview=preview,
    )


def test_listing_and_order_have_distinct_delivery_requirements():
    listed = deliver(peers(), order=False)
    assert not listed["partial_analysis"]
    missing = deliver(peers())
    assert missing["partial_analysis"] and missing["missing_comparison_count"] == 1
    assert missing["report"]["requirement_coverage"][0]["status"] != "covered"
    assert "孰高" in missing["public_answer"]


@pytest.mark.parametrize(
    ("other", "direction", "expected"),
    [
        ("3000000", "lt", "低于"),
        ("1000000", "eq", "相等"),
        ("999999.99", "gt", "高于"),
    ],
)
def test_order_uses_original_value_not_draft_or_display(other, direction, expected):
    false_text = "乙方一定落后于前者。"
    wrong = observation(false_text, "total", "second_total", relation=direction)
    source = peers(other)
    result = deliver(source, BALANCES + false_text, [wrong])
    assert false_text not in result["public_answer"]
    assert expected in result["public_answer"]
    assert result["unbound_paragraphs"] == [1] and result["partial_analysis"]
    corrected = deliver(source, BALANCES, [wrong])
    assert not corrected["partial_analysis"] and expected in corrected["public_answer"]
    assert false_text not in corrected["public_answer"]
    if other == "999999.99":
        assert "999999.99" in result["public_answer"].replace(",", "")
    assert false_text not in deliver(source, BALANCES + false_text, preview=True)["preview_text"]


def test_independent_note_survives_bad_order_and_bad_number():
    wrong = observation("甲更高。", "total", "second_total", relation="gt")
    advice = dict(
        observation("可按存期继续核对。", "personal"),
        purpose="follow_up",
        review={"dimension": "存期", "subject": "存款结构"},
    )
    result = deliver(peers(), BALANCES + "个人存款{{personal}}。", [wrong, advice])
    assert result["partial_analysis"] and "甲更高" not in result["public_answer"]
    assert advice["text"] in result["public_answer"]


@pytest.mark.parametrize("variant", ["verified", "missing", "opposite", "unlinked", "advice"])
def test_relation_can_be_submitted_without_a_second_free_text_claim(variant):
    note = observation("对照", "total", "second_total", relation="lt")
    del note["text"]
    if variant == "missing":
        note.pop("comparisons")
    elif variant == "opposite":
        note["comparisons"][0]["relation"] = "gt"
    elif variant == "unlinked":
        note["evidence_refs"] = ["total"]
    elif variant == "advice":
        note["purpose"] = "follow_up"
    result = deliver(peers(), notes=[note])
    assert result["partial_analysis"] == (variant != "verified")
    assert ("低于" in result["public_answer"]) == (variant == "verified")
    assert "高于" not in result["public_answer"]
    if variant != "verified":
        assert result["invalid_interpretations"] == [1]


def single_goal_receipt(extra):
    from test_analysis_report_claims import deposit_change_source

    source = deposit_change_source("30000", personal_day="2026-08-27")
    source["actual_dates"] = TARGET["dates"].copy()
    for key, code in [("evidence_items", "ref"), ("metric_descriptors", "code")]:
        source[key] = [item for item in source[key] if item[code] in {"total", extra}]
    source["plan"]["steps"][0]["metric_refs"] = [
        item["binding_ref"] for item in source["metric_descriptors"]
    ]
    return source


@pytest.mark.parametrize("extra", [None, "personal", "total_mom"])
@pytest.mark.parametrize("text,valid", [
    ("可对照续存到账日与节假日安排，核实是否存在错期。", True),
    ("请按资金来源分组，核实新增客户是否集中在代发渠道。", True),
    ("建议核实本期在全省排名第一的原因。", False),
    ("核对取得第十二名的依据。", False),
    ("建议复核全行第２位的原因。", False),
    ("核实本期大幅减少的原因。", False),
])
def test_unused_auxiliary_data_cannot_change_the_grounds_for_a_note(extra, text, valid):
    result = report(
        "{{total}}。", source=single_goal_receipt(extra), explicit_comparison_values=True,
        required_observations=[dict(TARGET, org_codes=["O1"])],
        interpretations=[dict(observation(text, "total"), purpose="follow_up")],
    )
    assert (text in result["public_answer"]) == valid
    assert result["partial_analysis"] != valid
    assert bool(result.get("invalid_interpretations")) != valid


@pytest.mark.parametrize("ordinal", ["第一", "第十二位", "第 **贰** 名", "第１名"])
@pytest.mark.parametrize("inline", [False, True])
def test_unbound_ordinal_cannot_be_delivered_with_a_balance(ordinal, inline):
    unsupported = "列全行" + ordinal
    body = "{{total}}" + ("，" if inline else "。") + unsupported + "。"
    options = dict(
        source=single_goal_receipt(None), explicit_comparison_values=True,
        required_observations=[dict(TARGET, org_codes=["O1"])],
    )
    result = report(body, **options)
    assert unsupported not in result["public_answer"] and result["partial_analysis"]
    assert unsupported not in report(body, preview=True, **options)["preview_text"]
    assert "100万元" in result["public_answer"]


@pytest.mark.parametrize("variant", ["formal", "org", "normal", "period", "extra", "prose"])
def test_verified_labels_and_identifiers_do_not_supply_another_ordinal(variant):
    source = single_goal_receipt(None)
    name = "第三方渠道收入" if variant == "formal" else "线上渠道收入"
    source["metric_descriptors"][0].update(name=name, base_name=name)
    source["evidence_items"][0].update(metric_name=name, ref="取值第一项")
    body = name + "{{取值第一项}}。"
    if variant == "org":
        source["org_names"] = ["第一支行"]
        source["evidence_items"][0]["org_name"] = "第一支行"
        body = "第一支行" + body
    if variant == "extra":
        body += "本期为全省第一。"
    note = {"period": "建议与第三季度对照。", "prose": "可核实第三方渠道归集范围。"}.get(variant)
    result = report(
        body, source=source, explicit_comparison_values=True,
        interpretations=[
            dict(observation(note, "取值第一项"), purpose="follow_up")
        ] if note else [],
        required_observations=[dict(TARGET, org_codes=["O1"])],
    )
    assert result["partial_analysis"] == (variant == "extra")
    assert "全省第一" not in result["public_answer"]
    assert name in result["public_answer"] and "100万元" in result["public_answer"]
    if note:
        assert note in result["public_answer"]


@pytest.mark.parametrize("text", [
    "第1位（{{rank-1}}）", "**第1名**（{{rank-1}}）", "第1名(**{{rank-1}}**)",
    "第1位{{rank-1}}",
])
@pytest.mark.parametrize("preview", [False, True])
def test_ordinal_attached_to_an_issued_rank_still_checks_the_exact_value(text, preview):
    from test_analysis_report_tables import _with_ranking_counts, amount_ranking

    from ask_metric.core.errors import ApplicationError

    source = _with_ranking_counts(amount_ranking())
    source["execution_mode"] = "inquiry"
    options = dict(
        source=source, explicit_comparison_values=True, preview=preview,
        required_observations=[{"metric_code": "total_mom", "org_codes": ["O1"], "ranking": True}],
    )
    result = report(text, **options)
    assert not result.get("partial_analysis")
    with pytest.raises(ApplicationError) as error:
        report(text.replace("第1", "第2"), **options)
    assert error.value.code == "ANALYSIS_REPORT_NUMBER"


def test_comparing_a_change_is_not_a_change_of_its_parent():
    metric = {"base_metric_code": "M", "value_basis": "较同期", "comparison_period": "yoy"}
    calculated = {
        "type": "calculation",
        "name": "difference",
        "comparison": "mom",
        "comparison_role": "difference",
    }
    assert list(_measure_keys("D", metric, calculated)) == [("D", "mom")]
    assert list(_measure_keys("D", metric, {"type": "fact"})) == [("D", None), ("M", "yoy")]
    metric["source_amount_base_code"] = "other"
    assert list(_measure_keys("D", metric, {"type": "fact"})) == [("D", None)]


@pytest.mark.parametrize("order", [True, False])
def test_cross_paragraph_direction_is_bound_and_independent_follow_up_survives(order):
    claim = observation("草稿", "total", "second_total", relation="lt")
    conflict = observation("前者一定高于后者。", "personal")
    advice = dict(
        observation("核对客户分层、存期，以及产品构成。", "total"),
        purpose="follow_up",
        review={"dimension": "客户分层、存期", "subject": "产品构成"},
    )
    body = BALANCES + conflict["text"] + "个人{{personal}}。"
    result = deliver(peers(), body, [claim, conflict, advice], order=order)
    assert result["invalid_interpretations"] == [2]
    assert conflict["text"] not in result["public_answer"]
    assert all(word in result["public_answer"] for word in ["客户分层", "存期", "产品构成"])
    prefix = deliver(peers(), body, order=order, preview=True)
    assert prefix.get("requires_full_summary") or conflict["text"] not in prefix["preview_text"]


def test_order_distinguishes_same_named_organizations():
    source = peers()
    source["org_names"] = ["同名", "同名"]
    for row in source["evidence_items"]:
        row["org_name"] = "同名"
    result = deliver(
        source, BALANCES, [observation("比较", "total", "second_total", relation="lt")]
    )
    assert all(code in result["report"]["summary"] for code in TARGET["org_codes"])


@pytest.mark.parametrize("purpose", ["follow_up", "hypothesis"])
def test_review_cannot_assert_the_reverse_of_the_bound_comparison(purpose):
    claim = observation("比较", "total", "second_total", relation="lt")
    note = dict(observation("前者一定高于后者。", "total"), purpose=purpose)
    rejected = deliver(peers(), notes=[claim, note])
    assert rejected["invalid_interpretations"] == [2]
    result = deliver(
        peers(), notes=[claim, dict(note, review={"dimension": "账期", "subject": "结转明细"})]
    )
    assert note["text"] not in result["public_answer"]
    assert result["invalid_interpretations"] == [2]
    assert "低于" in result["public_answer"]


def test_single_signed_change_and_incomplete_preview_cannot_publish_a_second_direction():
    text = "实则大幅增加。"
    for mode in ["change", "signed"]:
        body = "{{total_mom|" + mode + "}}。" + text
        result = report(body, source=peers(), explicit_comparison_values=True)
        assert text not in result["public_answer"]
    assert deliver(peers(), "甲行{{total}}。" + text, order=False, preview=True)[
        "requires_full_summary"
    ]


@pytest.mark.parametrize("separator", ["", "\n\n", "\n"])
@pytest.mark.parametrize(
    "advice", ["建议按存期进一步核对结构。", "下一步可按客户分层，核实渠道构成。"]
)
def test_pure_listing_keeps_independent_guidance(separator, advice):
    result = deliver(peers(), BALANCES + separator + advice, order=False)
    assert advice in result["public_answer"]
    assert not result["partial_analysis"]


@pytest.mark.parametrize("relation", ["lt", "gt"])
def test_two_different_review_dimensions_survive_the_same_comparison(relation):
    claim = observation("前者更高。", "total", "second_total", relation=relation)
    notes = [
        dict(
            observation(f"按{dimension}看结构", "total"),
            purpose="follow_up",
            review={"dimension": dimension, "subject": "存款结构"},
        )
        for dimension in ["存期", "客户分群"]
    ]
    result = deliver(peers(), notes=[claim, *notes])
    assert result["partial_analysis"] == (relation == "gt")
    assert claim["text"] not in result["public_answer"]
    assert all(note["text"] in result["public_answer"] for note in notes)


@pytest.mark.parametrize("heading,remark", [("说明", "甲机构高于乙机构"), ("甲机构高于乙机构", "")])
def test_comparison_cannot_be_inverted_in_a_table_annotation(heading, remark):
    table = (
        f"|甲机构|乙机构|{heading}|\n|---|---|---|\n|{{{{total}}}}|{{{{second_total}}}}|{remark}|"
    )
    result = deliver(peers(), table, [observation("比较", "total", "second_total", relation="lt")])
    assert "甲机构高于乙机构" not in result["public_answer"]
    assert "低于" in result["public_answer"] and "|---|" in result["public_answer"]
    assert "甲机构高于乙机构" not in deliver(peers(), table, preview=True)["preview_text"]


def test_rounded_ratio_keeps_authorized_percentage_precision():
    source = peers()
    metric = next(m for m in source["metric_descriptors"] if m["code"] == "total")
    metric.update(unit="%", value_encoding="ratio", quantity_kind="ratio")
    for item in source["evidence_items"]:
        if item.get("metric_code") == "total":
            item.update(
                unit="%",
                value_encoding="ratio",
                display="5.34%",
                value="0.0534000001" if item["ref"] == "total" else "0.0534000000",
            )
    result = deliver(source, notes=[observation("比较", "total", "second_total", relation="gt")])
    assert (
        "5.34000001%" in result["public_answer"] and "0.0534000001%" not in result["public_answer"]
    )


@pytest.mark.parametrize(
    "attachment",
    [
        "个人存款{{personal}}，所以前者明显更高。",
        "前者明显更高。{{personal|cite}}",
        "前者明显更高{{personal|cite}}。",
    ],
)
def test_an_unrelated_value_does_not_sign_an_additional_comparison(attachment):
    claim = observation("比较", "total", "second_total", relation="lt")
    notes = [
        claim,
        dict(
            observation("建议核对客户分群与存期。", "total"),
            purpose="follow_up",
            review={"dimension": "客户分群", "subject": "存期"},
        ),
    ]
    result = deliver(peers(), BALANCES + attachment, notes)
    assert "前者明显更高" not in result["public_answer"]
    assert all(term in result["public_answer"] for term in ("低于", "客户分群", "存期"))


def test_trend_without_signed_edges_does_not_release_the_draft_conclusion():
    from test_report_comparison_delivery import HISTORY, trend

    result = report(HISTORY + "持续上升。", source=trend(), explicit_comparison_values=True)
    assert result["partial_analysis"] and result["missing_comparison_count"] == 2
    assert "持续上升" not in result["public_answer"]


def test_empty_ranking_cannot_display_an_unproven_reason_or_reverse_the_target():
    from test_analysis_report_empty import empty_ranking

    source = empty_ranking()
    source["execution_mode"] = "inquiry"
    result = report("上报失败，无法查看后3名。", source=source, explicit_comparison_values=True)
    assert "前3名" in result["public_answer"]
    assert "上报失败" not in result["public_answer"] and "后3名" not in result["public_answer"]
    assert result["partial_analysis"]


def test_rounded_negative_magnitudes_are_shown_as_absolute_values():
    from test_report_comparison_delivery import peer_changes

    source, body = peer_changes()
    values = {"total_mom": "-70000.12", "second_total_mom": "-70000.01"}
    for fact in source["evidence_items"]:
        if fact["ref"] in values:
            fact.update(value=values[fact["ref"]], display=values[fact["ref"]] + "元")
    note = observation("比较", *values, measure="magnitude", relation="gt")
    result = report(body, source=source, explicit_comparison_values=True, interpretations=[note])
    summary = result["report"]["summary"]
    assert "原值70000.12元" in summary and "原值70000.01元" in summary
    assert "绝对值（原值-" not in summary


@pytest.mark.parametrize("intro", ["", "本次后序{{rank-1}}。"])
def test_the_same_ranking_can_deliver_position_mean_and_signed_distance(intro):
    from test_analysis_report_tables import _with_ranking_counts, amount_ranking

    source = _with_ranking_counts(amount_ranking())
    source["execution_mode"] = "inquiry"
    goal = {"metric_code": "total_mom", "org_codes": ["O1"], "ranking": True}
    options = dict(
        source=source,
        explicit_comparison_values=True,
        value_formats=[{"ref": "rank-1", "kind": "ranking"}],
    )
    body = (
        intro + "前序{{rank-1}}，均值{{rank-1|mean}}，本行高于均值{{rank-1|difference_from_mean}}。"
    )
    result = report(body, required_observations=[goal], **options)
    text = result["public_answer"]
    assert "前序" not in text and "本行高于" not in text
    assert "后序第1名" in text and "1.01万元" in text and "负值" in text
    assert not result["partial_analysis"]
    assert report(body, required_observations=[dict(goal, ranking=False)], **options)[
        "partial_analysis"
    ]


def test_order_of_published_changes_uses_both_observation_dates_and_own_bases():
    from test_report_comparison_delivery import trend

    source = trend()
    metric = peers()["metric_descriptors"][1]
    source["metric_descriptors"] = [metric]
    source["plan"]["steps"][0].update(method="observe", metric_refs=[metric["binding_ref"]])
    source["evidence_items"] = source["evidence_items"][:2]
    source["rows"] = []
    source["actual_dates"] = source["actual_dates"][:2]
    for fact, prior in zip(source["evidence_items"], ["2026-05-31", "2026-06-30"], strict=True):
        fact.update(metric_code=metric["code"], metric_name=metric["name"], base_date=prior)
    goal = {
        "metric_code": metric["code"],
        "dates": source["actual_dates"],
        "org_codes": ["O1"],
        "relation": "order",
    }
    body = "{{jun}}、{{jul}}。"
    options = dict(
        source=source,
        explicit_comparison_values=True,
        required_observations=[goal],
        interpretations=[observation("对照", "jun", "jul", relation="lt")],
    )
    result = report(body, **options)
    assert not result["partial_analysis"]
    assert all(
        term in result["public_answer"]
        for term in ("低于", "2026-05-31", "2026-06-30", "2026-07-31")
    )
    source["evidence_items"][1]["base_date"] = "2026-04-30"
    assert report(body, **options)["partial_analysis"]


def test_order_in_a_document_keeps_an_authorized_title_without_a_second_claim():
    result = report(
        "# 甲机构高于乙机构\n\n" + BALANCES,
        source=peers(),
        explicit_comparison_values=True,
        required_observations=[dict(TARGET, relation="order")],
        interpretations=[observation("对照", "total", "second_total", relation="lt")],
        presentation={"document_kind": "report"},
    )
    assert result["report"]["presentation"]["document_title"]
    assert "甲机构高于乙机构" not in result["public_answer"]
    assert not result["partial_analysis"]


@pytest.mark.parametrize(
    "tail", ["，建议按存期核对结构。", "，差距五百万元，建议再查客户分层。", "。相差500万元。"]
)
def test_unbound_tail_returns_its_own_paragraph_for_local_correction(tail):
    claim = observation("比较", "total", "second_total", relation="lt")
    result = deliver(peers(), BALANCES.rstrip("。") + tail, [claim])
    assert result["unbound_paragraphs"] == [1]
    assert result["partial_analysis"] and "低于" in result["public_answer"]


def test_rebuilt_ranking_table_cannot_lose_visible_positions():
    from test_analysis_report_tables import ranking_source, table

    source = ranking_source()
    source["execution_mode"] = "inquiry"
    goal = {"metric_code": "total_mom", "org_codes": source["org_codes"], "ranking": True}
    body = table().replace(" | 机构 |", " | 银行 |").replace("}}", "|signed}}")
    result = report(
        body, source=source, explicit_comparison_values=True, required_observations=[goal]
    )
    text = result["report"]["summary"]
    assert "后序" in text and all(str(i) in text for i in (1, 2))
    assert not result["partial_analysis"]


def test_two_metrics_at_one_date_do_not_leak_a_future_comparison_in_preview():
    source = peers()
    source["org_codes"], source["org_names"] = ["O1"], ["甲机构"]
    source["evidence_items"] = [
        f for f in source["evidence_items"] if f["ref"] in {"total", "personal"}
    ]
    source["actual_dates"] = ["2026-08-27"]
    preview = report(
        "总量{{total}}，个人{{personal}}，前者低于后者。",
        source=source,
        explicit_comparison_values=True,
        preview=True,
    )
    assert preview.get("requires_full_summary") or "低于" not in preview["preview_text"]


def test_rank_position_must_match_table_label_even_for_a_direct_token():
    from test_analysis_report_tables import _with_ranking_counts, amount_ranking

    from ask_metric.core.errors import ApplicationError

    source = _with_ranking_counts(amount_ranking())
    source["execution_mode"] = "inquiry"
    body = "|机构|排名（前序）|\n|---|---|\n|测试甲农村商业银行|{{rank-1}}|"
    options = dict(
        source=source,
        explicit_comparison_values=True,
        value_formats=[{"ref": "rank-1", "kind": "ranking"}],
    )
    with pytest.raises(ApplicationError):
        report(body, **options)
    assert "第1名" in report(body.replace("前序", "后序"), **options)["report"]["summary"]


@pytest.mark.parametrize("mode", ["direction", "cite"])
def test_direction_alone_does_not_discharge_an_amount(mode):
    goal = {"org_codes": ["O1"], "metric_code": "total_mom"}
    body = "{{total_mom|" + mode + "}}。"
    options = dict(source=peers(), explicit_comparison_values=True)
    partial = report(body, required_observations=[goal], **options)
    assert partial["partial_analysis"]
    assert not report(body, required_observations=[dict(goal, relation="direction")], **options)[
        "partial_analysis"
    ]
    assert not report("{{total_mom|signed}}。", required_observations=[goal], **options)[
        "partial_analysis"
    ]


def test_explicit_endpoint_order_is_not_a_continuous_trend():
    from test_report_comparison_delivery import trend

    source = trend()
    source["plan"]["steps"][0]["method"] = "observe"
    goal = dict(TARGET, org_codes=["O1"], dates=["2026-06-30", "2026-08-27"], relation="order")
    result = report(
        "{{jun}}、{{aug}}。",
        source=source,
        explicit_comparison_values=True,
        required_observations=[goal],
        interpretations=[observation("对照", "jun", "aug", relation="lt")],
    )
    assert not result["partial_analysis"] and "低于" in result["public_answer"]


@pytest.mark.parametrize("measure,relation", [("change", "same"), ("magnitude", "lt")])
def test_sign_or_magnitude_alone_cannot_discharge_trend(measure, relation):
    from test_report_comparison_delivery import trend

    source = trend()
    metric = peers()["metric_descriptors"][1]
    source["metric_descriptors"] = [metric]
    source["plan"]["steps"][0]["metric_refs"] = [metric["binding_ref"]]
    source["evidence_items"] = source["evidence_items"][:2]
    source["rows"] = []
    source["actual_dates"] = source["actual_dates"][:2]
    for fact, prior in zip(source["evidence_items"], ["2026-05-31", "2026-06-30"], strict=True):
        fact.update(
            metric_code=metric["code"],
            metric_name=metric["name"],
            base_date=prior,
            value="-" + fact["value"],
            display="-" + fact["display"],
        )
    body = "{{jun|signed}}、{{jul|signed}}。"
    options = dict(source=source, explicit_comparison_values=True)
    note = observation("对照", "jun", "jul", relation=relation, measure=measure)
    result = report(body, **options, interpretations=[note])
    assert result["partial_analysis"] and result["missing_comparison_count"] == 1
    signed = observation("原值", "jun", "jul", relation="gt", measure="change")
    assert not report(body, **options, interpretations=[note, signed])["partial_analysis"]


def test_issued_direction_finding_can_only_satisfy_a_direction_goal():
    from test_analysis_report_claims import evidence

    source = evidence()
    source["execution_mode"] = "inquiry"
    finding = next(
        atom
        for atom in source["evidence_items"]
        if atom.get("judgment_kind") == "comparison_direction"
    )
    body = "{{" + finding["ref"] + "}}。"
    goal = {"metric_code": "total_mom", "org_codes": ["O1"], "dates": ["2026-08-27"]}
    options = dict(source=source, explicit_comparison_values=True)
    assert not report(body, required_observations=[dict(goal, relation="direction")], **options)[
        "partial_analysis"
    ]
    assert report(body, required_observations=[goal], **options)["partial_analysis"]
    for goals in ([], [dict(goal, relation="direction")]):
        wrong = "实际大幅减少。"
        checked = report(body + wrong, required_observations=goals, **options)
        assert wrong not in checked["public_answer"]


@pytest.mark.parametrize("suffix", ["甲机构高于乙机构。", "乙机构的余额不及甲机构。"])
def test_listing_does_not_permit_a_second_unsupported_order(suffix):
    result = deliver(peers(), BALANCES + suffix, order=False)
    assert result["partial_analysis"] and suffix not in result["public_answer"]
    assert "100万元" in result["public_answer"] and "300万元" in result["public_answer"]
    assert not result.get("missing_comparison_count")
    assert (
        suffix not in deliver(peers(), BALANCES + suffix, order=False, preview=True)["preview_text"]
    )


@pytest.mark.parametrize("purpose", ["hypothesis", "follow_up"])
def test_misleading_review_metadata_is_never_interpolated(purpose):
    note = dict(
        observation("按存期核对结构。", "total"),
        purpose=purpose,
        review={"dimension": "存期", "subject": "甲机构高于乙机构的原因"},
    )
    claim = observation("对照", "total", "second_total", relation="lt")
    result = deliver(peers(), notes=[claim, note])
    assert result["invalid_interpretations"] == [2]
    assert "高于" not in result["public_answer"] and "低于" in result["public_answer"]


@pytest.mark.parametrize("relation", ["lt", "gt"])
@pytest.mark.parametrize("action", ["核实短期产品集中情况", "核实长期产品到期安排"])
@pytest.mark.parametrize("annotated", [False, True])
def test_different_actions_on_the_same_dimension_remain_distinct(action, relation, annotated):
    claim = observation("比较", "total", "second_total", relation=relation)
    note = dict(
        observation(f"建议按存期{action}。", "total"),
        purpose="follow_up",
        review={"dimension": "存期", "subject": "存款结构"},
    )
    if not annotated:
        note.pop("review")
    result = deliver(peers(), notes=[claim, note])
    assert note["text"] in result["public_answer"]
    assert result["partial_analysis"] == (relation == "gt")
    assert "高于" not in result["public_answer"]


@pytest.mark.parametrize(
    "tail", ["，乙机构不及甲机构。", "。前者比后者高。", "，甲机构排在乙机构之上。"]
)
def test_inline_and_positional_operands_need_binding_even_in_listing(tail):
    result = deliver(peers(), BALANCES.rstrip("。") + tail, order=False)
    assert result["partial_analysis"] and tail[1:] not in result["public_answer"]
    assert not result.get("missing_comparison_count")


@pytest.mark.parametrize("purpose", ["follow_up", "hypothesis"])
@pytest.mark.parametrize(
    "body",
    [
        "建议按存期核实前者高于后者的原因。",
        "前者明显更高。建议按存期复核。",
        "建议按存期核查{{total}}高于{{second_total}}的原因。",
        "按存期核查甲机构为何超过乙机构。",
    ],
)
def test_advice_cannot_reuse_the_operands_to_assert_another_relation(purpose, body):
    advice = dict(
        observation(body, "total", "second_total"),
        purpose=purpose,
        review={"dimension": "存期", "subject": "存款结构"},
    )
    other = dict(advice, text="建议甲机构、乙机构分别按存期复核。")
    claim = observation("判断", "total", "second_total", relation="lt")
    result = deliver(peers(), notes=[claim, advice, other])
    assert result.get("invalid_interpretations") == [2]
    assert other["text"] in result["public_answer"] and "低于" in result["public_answer"]


@pytest.mark.parametrize(
    "goal",
    [
        dict(TARGET, comparisons=["mom"], comparison_role="difference"),
        dict(TARGET, metric_code="total_mom", relation="order"),
    ],
)
def test_visible_published_operands_in_the_comparison_are_not_missing(goal):
    note = observation("对照", "total_mom", "second_total_mom", measure="change", relation="lt")
    result = report(
        BALANCES,
        source=peers(),
        interpretations=[note],
        explicit_comparison_values=True,
        required_observations=[goal],
    )
    assert not result["partial_analysis"] and "低于" in result["public_answer"]


@pytest.mark.parametrize("value, valid", [("3000000", True), ("400000", False)])
def test_same_inline_expression_must_match_the_actual_operands(value, valid):
    body = "甲机构余额{{total}}，低于乙机构{{second_total}}。"
    result = deliver(peers(value), body, order=False)
    assert ("低于" in result["public_answer"]) == valid
    assert result["partial_analysis"] != valid


@pytest.mark.parametrize("mode", ["follow_up", "hypothesis"])
def test_mixed_claim_and_review_is_returned_for_splitting(mode):
    note = dict(
        observation("按存期检查结构", "total", "second_total", relation="lt"),
        review={"dimension": "存期", "subject": "结构"},
        purpose=mode,
    )
    result = deliver(peers(), notes=[note])
    assert result["partial_analysis"] and result["invalid_interpretations"] == [1]


@pytest.mark.parametrize(
    "body",
    [
        "甲机构余额{{total}}。甲机构高于乙机构。",
        "甲机构{{total}}高于乙机构{{second_total}}，个人余额{{personal}}。",
    ],
)
def test_a_missing_or_extra_observation_cannot_change_the_sign(body):
    result = deliver(peers(), body, order=False)
    assert "高于" not in result["public_answer"] and result["partial_analysis"]


def test_reversed_premise_cannot_hide_in_a_note_or_a_single_metric():
    bad = "按存期复核本月大幅增加的原因。"
    note = dict(
        observation(bad, "total_mom"),
        purpose="hypothesis",
        review={"dimension": "存期", "subject": "到期"},
    )
    result = report(
        "{{total_mom|change}}。",
        source=peers(),
        interpretations=[note],
        explicit_comparison_values=True,
    )
    assert bad not in result["public_answer"] and result["invalid_interpretations"] == [1]


def test_issued_limitation_is_bound_to_its_own_metric_only():
    source = peers()
    limitation = "本项尚未覆盖跨区域客户。"
    source["limitations"] = [limitation]
    source["metric_descriptors"][0]["limitations"] = [limitation]
    claim = observation("比较", "total", "second_total", relation="lt")
    good = observation(limitation, "total")
    bad = observation(limitation, "personal")
    result = deliver(source, BALANCES + "个人存款余额{{personal}}。", [claim, good, bad])
    assert result["invalid_interpretations"] == [3]
    assert result["report"]["summary"].count(limitation) == 1


@pytest.mark.parametrize("separator", ["", "\n", "\n\n"])
def test_signed_limitations_use_the_same_evidence_across_paragraphs(separator):
    source = peers()
    note = "统计频率尚未核实。"
    source["limitations"] = [note]
    source["metric_descriptors"][0]["limitations"] = [note]
    result = deliver(source, BALANCES + separator + note, order=False)
    assert note in result["report"]["summary"] and not result["partial_analysis"]


@pytest.mark.parametrize("suffix", ["甲机构余额高于乙机构。", "本月大幅增加。"])
def test_hiding_a_comparable_peer_does_not_authorize_an_unbound_claim(suffix):
    result = report(
        "甲机构余额{{total}}。" + suffix, source=peers(), explicit_comparison_values=True
    )
    assert result["partial_analysis"] and suffix not in result["public_answer"]


@pytest.mark.parametrize("preview", [False, True])
@pytest.mark.parametrize("indent", ["", "    "])
@pytest.mark.parametrize(
    "row", ["|{{total}}|{{second_total}}|甲机构高于乙机构|", "|甲机构|{{total}}|{{second_total}}|"]
)
def test_extra_cells_cannot_hide_evidence_or_assertions(row, indent, preview):
    from ask_metric.core.errors import ApplicationError

    body = "\n".join(indent + line for line in ["|甲机构|乙机构|", "|---|---|", row])
    with pytest.raises(ApplicationError) as issue:
        deliver(peers(), body, order=False, preview=preview)
    assert issue.value.code == "ANALYSIS_REPORT_FORMAT"


@pytest.mark.parametrize("separator", ["\n", "\n\n"])
def test_signed_note_after_table_uses_only_its_visible_values(separator):
    source = peers()
    note = "统计频率尚未核实。"
    source["limitations"] = [note]
    source["metric_descriptors"][0]["limitations"] = [note]
    table = "|甲机构|乙机构|\n|---|---|\n|{{total}}|{{second_total}}|"
    result = deliver(source, table + separator + note, order=False)
    assert note in result["report"]["summary"] and not result["partial_analysis"]


@pytest.mark.parametrize("separator", ["\n", "\n\n"])
@pytest.mark.parametrize(
    "options", [{}, {"preview": True}, {"fallback": True, "preserve_valid_conclusions": True}]
)
@pytest.mark.parametrize("prefix", ["100万元", "余额为100万元", "注：100万元", ""])
def test_table_citation_requires_an_actual_visible_value(separator, options, prefix):
    source = peers()
    note = "统计频率尚未核实。"
    source["limitations"] = [note]
    source["metric_descriptors"][0]["limitations"] = [note]
    table = "|各项存款余额|个人存款余额|\n|---|---|\n|" + prefix + "{{total|cite}}|{{personal}}|"
    from test_analysis_report_sources import setup_report_sources

    from ask_metric.application.analysis_report import (
        AnalysisReportRequest,
        compose_analysis_report,
    )

    sources, service, _ = setup_report_sources(1, "final")
    sources["run-1"] = source
    request = AnalysisReportRequest(
        run_refs=["run-1"],
        summary=table + separator + note,
        explicit_comparison_values=True,
        **options,
    )
    reply = compose_analysis_report(service, object(), request)
    text = reply["preview_text"] if options.get("preview") else reply["report"]["summary"]
    assert (note in text) == bool(prefix)
    if prefix:
        assert text.endswith("\n\n" + note)


@pytest.mark.parametrize("newline", ["\r", "\r\n", "\u2028", "\u2029"])
def test_markdown_line_endings_cannot_extend_table_past_last_cell(newline):
    claim = observation("对照", "total", "second_total", relation="lt")
    table = "|甲机构|乙机构|\n|---|---|\n|{{total}}|{{second_total}}|"
    opposed = "甲机构高于乙机构。"
    result = deliver(peers(), table + newline + opposed, [claim])
    assert result["partial_analysis"] and opposed not in result["public_answer"]
    assert "低于" in result["public_answer"]


@pytest.mark.parametrize("reverse", [True, False])
@pytest.mark.parametrize("separator", ["\n", "\n\n"])
def test_recovery_of_invalid_table_keeps_the_adjacent_independent_values(reverse, separator):
    from test_analysis_report_sources import setup_report_sources

    from ask_metric.application.analysis_report import (
        AnalysisReportRequest,
        compose_analysis_report,
    )

    sources, service, _ = setup_report_sources(1, "final")
    sources["run-1"] = peers()
    table = "|甲机构|乙机构|\n|---|---|\n|{{total}}|{{second_total}}|甲机构高于乙机构|"
    request = AnalysisReportRequest(
        run_refs=["run-1"],
        summary=separator.join([table, BALANCES] if reverse else [BALANCES, table]),
        explicit_comparison_values=True,
        fallback=True,
        preserve_valid_conclusions=True,
    )
    result = compose_analysis_report(service, object(), request)
    assert result["partial_analysis"] and "高于" not in result["public_answer"]
    assert "100万元" in result["public_answer"] and "300万元" in result["public_answer"]


@pytest.mark.parametrize(
    "body",
    [
        "甲机构余额{{total}}，低于乙机构{{second_total}}。",
        "乙机构余额{{second_total}}，高于甲机构{{total}}。",
    ],
)
def test_inline_signed_order_can_answer_the_order_goal(body):
    result = deliver(peers(), body)
    assert not result.get("missing_comparison_count") and not result["partial_analysis"]
    changed = deliver(peers("900000"), body)
    assert changed["partial_analysis"] and changed["missing_comparison_count"] == 1
    assert "低于" not in changed["report"]["summary"] and "高于" not in changed["report"]["summary"]


@pytest.mark.parametrize(
    "body,missing",
    [
        ("2026-06-30{{jun}}，低于2026-07-31{{jul}}，高于2026-08-27{{aug}}。", 0),
        ("2026-08-27{{aug}}，低于2026-07-31{{jul}}，高于2026-06-30{{jun}}。", 0),
        ("2026-06-30{{jun}}，低于2026-07-31{{jul}}。2026-08-27{{aug}}。", 1),
        ("2026-06-30{{jun}}，低于2026-08-27{{aug}}。2026-07-31{{jul}}。", 2),
        ("2026-06-30{{jun}}，高于2026-07-31{{jul}}。2026-08-27{{aug}}。", 2),
        ("{{jun}}，低于2026-07-31{{jul}}，高于{{aug}}。", 2),
    ],
)
def test_inline_dates_discharge_only_the_visible_adjacent_trend(body, missing):
    from test_report_comparison_delivery import trend

    source = trend()
    result = report(
        body, source=source, explicit_comparison_values=True,
        required_observations=[dict(
            TARGET, org_codes=["O1"], dates=source["actual_dates"], relation="trend"
        )],
    )
    assert result.get("missing_comparison_count", 0) == missing
    assert result["partial_analysis"] == bool(missing)
    if missing == 2:
        assert "高于" not in result["report"]["summary"]
    if not missing:
        assert all(day in result["report"]["summary"] for day in source["actual_dates"])


@pytest.mark.parametrize("wrong_index", [0, 1])
@pytest.mark.parametrize("reverse", [False, True])
def test_only_invalid_comparison_in_the_same_interpretation_is_withdrawn(wrong_index, reverse):
    from test_report_comparison_delivery import trend, trend_note

    source = trend()
    note = trend_note("各期均向同一方向变化。")
    wrong = note["comparisons"][wrong_index]
    correct = note["comparisons"][1 - wrong_index]
    actual = wrong["relation"]
    wrong["relation"] = correct["relation"]
    if reverse:
        note["comparisons"].reverse()
    result = report(
        "{{jun}}、{{jul}}、{{aug}}。", source=source,
        explicit_comparison_values=True, interpretations=[note],
        required_observations=[dict(
            TARGET, org_codes=["O1"], dates=source["actual_dates"], relation="trend"
        )],
    )
    assert result["partial_analysis"] and result["missing_comparison_count"] == 1
    assert result["comparison_repairs"] == [{"input_refs": wrong["input_refs"], "relation": actual}]
    position = note["comparisons"].index(wrong) + 1
    assert result["comparison_feedback"] == {"1": {str(position): [actual]}}
    assert note["text"] not in result["public_answer"]
    assert ("低于" if correct["relation"] == "lt" else "高于") in result["public_answer"]
    assert result["report"]["body_evidence"][0]["evidence_refs"] == correct["input_refs"]


@pytest.mark.parametrize("partial_first", [False, True])
@pytest.mark.parametrize("reversed_pair", [False, True])
@pytest.mark.parametrize("with_text", [False, True])
def test_an_independent_claim_supersedes_the_same_recovered_relation(
    partial_first, reversed_pair, with_text,
):
    from test_report_comparison_delivery import both_changes, peer_changes

    source, body = peer_changes()
    inputs = ["personal_mom", "second_personal_mom"]
    if reversed_pair:
        inputs.reverse()
    partial = both_changes("一项成立，另一项不成立。")
    separate = observation(
        "单独对照", *inputs, relation="gt" if reversed_pair else "lt", measure="magnitude"
    )
    if not with_text:
        del separate["text"]
    result = report(
        body, source=source, explicit_comparison_values=True,
        interpretations=[partial, separate] if partial_first else [separate, partial],
    )
    assert result["invalid_interpretations"] == [1 if partial_first else 2]
    entries = result["report"]["body_evidence"]
    visible = [entry for entry in entries if "interpretation_index" in entry]
    assert len(visible) == 1
    assert visible[0]["interpretation_index"] == (2 if partial_first else 1)
    assert visible[0]["evidence_refs"] == inputs


@pytest.mark.parametrize("explicit", [True, False])
@pytest.mark.parametrize("role", ["base", "legacy", "current"])
def test_comparison_base_is_not_a_trend_repair(role, explicit):
    from test_report_comparison_delivery import trend

    source = trend()
    middle = source["evidence_items"][1]
    source["rows"][1].update(org_code="O1", metric_code="total", value_role="比较基期")
    if role == "legacy":
        middle.pop("role", None)
    else:
        middle["role"] = role
    result = report(
        "2026-06-30{{jun}}，低于2026-07-31{{jul}}，高于2026-08-27{{aug}}。",
        source=source, explicit_comparison_values=True,
        required_observations=[dict(
            TARGET, org_codes=["O1"], dates=source["actual_dates"], relation="trend"
        )] if explicit else [],
    )
    assert not result.get("comparison_repairs")
    assert result["partial_analysis"] == (role != "current")
    assert ("低于" in result["report"]["summary"]) == (role == "current")


@pytest.mark.parametrize("body", [
    "甲机构余额依次为{{jun}}、{{jul}}和{{aug}}。",
    "2026-06-30，甲机构{{jun}}、2026-07-31，甲机构{{jul}}、2026-08-27，甲机构{{aug}}。",
    "2026-06-30甲机构{{jun}}、2026-07-31甲机构{{jul}}、2026-08-27甲机构{{aug}}。",
])
def test_listing_a_series_cannot_invalidate_independently_bound_trend(body):
    from test_report_comparison_delivery import trend, trend_note

    source = trend()
    result = report(
        body, source=source, explicit_comparison_values=True, interpretations=[trend_note("趋势")],
        required_observations=[dict(
            TARGET, org_codes=["O1"], dates=source["actual_dates"], relation="trend"
        )],
    )
    assert not result.get("unbound_paragraphs") and not result["partial_analysis"]
    assert "高于" in result["public_answer"] and "低于" in result["public_answer"]


def test_discarded_inline_order_does_not_discharge_the_goal():
    body = "甲机构余额{{total}}，低于乙机构{{second_total}}，甲机构仍占优。"
    result = deliver(peers(), body)
    assert "占优" not in result["public_answer"]
    assert result["partial_analysis"] and result["missing_comparison_count"] == 1


@pytest.mark.parametrize("left", [True, False])
def test_ranked_metric_name_cannot_be_inferred_from_the_previous_amount(left):
    source = peers()
    metric = {
        "code": "rank",
        "binding_ref": "ordinal",
        "name": "个人存款余额排名",
        "value_basis": "排名",
        "unit": "名",
    }
    source["metric_descriptors"].append(metric)
    source["plan"]["steps"][0]["metric_refs"].append(metric["binding_ref"])
    source["evidence_items"].append(
        dict(
            source["evidence_items"][0],
            ref="ordinal",
            metric_code="rank",
            metric_name=metric["name"],
            value="3",
            unit="名",
            display="第3名",
        )
    )
    a = "甲机构余额{{total}}（{{ordinal}}）"
    b = "乙机构余额{{second_total}}"
    result = report(
        (a + "，低于" + b if left else b + "，高于" + a) + "。",
        source=source,
        explicit_comparison_values=True,
        value_formats=[{"ref": "ordinal", "kind": "ranking"}],
        required_observations=[dict(TARGET, relation="order")],
    )
    assert "个人存款余额排名" in result["public_answer"] and "第3名" in result["public_answer"]
    assert not result.get("missing_comparison_count") and not result["partial_analysis"]


def test_order_in_visible_report_section_counts_toward_coverage():
    section = {
        "title": "对比",
        "text": "甲机构余额{{total}}，低于乙机构余额{{second_total}}。",
        "evidence_refs": ["total", "second_total"],
    }
    result = report(
        BALANCES,
        source=peers(),
        sections=[section],
        explicit_comparison_values=True,
        required_observations=[dict(TARGET, relation="order")],
    )
    assert "低于" in result["public_answer"] and not result.get("missing_comparison_count")


@pytest.mark.parametrize(
    "first,other,unit,relation",
    [("1000000.09", "1000000.10", "元", "lt"), ("1000000", "999999.99", "万元", "gt")],
)
def test_order_does_not_publish_rounded_ties_or_inversions(first, other, unit, relation):
    source = peers(other)
    source["evidence_items"][0].update(value=first, display=first + "元")
    options = dict(
        source=source,
        explicit_comparison_values=True,
        required_observations=[dict(TARGET, relation="order")],
        value_formats=[{"ref": "total", "kind": "money", "unit": unit}],
    )
    word = "低于" if relation == "lt" else "高于"
    inline = report("甲机构余额{{total}}，" + word + "乙机构余额{{second_total}}。", **options)
    assert inline["partial_analysis"] and word not in inline["report"]["summary"]
    note = observation("比较", "total", "second_total", relation=relation)
    structured = report(BALANCES, interpretations=[note], **options)
    assert not structured["partial_analysis"]
    text = structured["report"]["summary"]
    assert word in text and first + "元" in text and other + "元" in text


@pytest.mark.parametrize(
    "body",
    [
        BALANCES,
        "|甲机构|个人存款余额|乙机构|\n|---|---|---|\n|{{total}}|{{personal}}|{{second_total}}|",
        "|甲机构|乙机构|\n|---|---|\n|{{total|cite}}|{{second_total|cite}}|",
    ],
)
def test_signed_order_from_an_independently_rendered_note_is_visible(body):
    note = observation(
        "甲机构余额{{total}}，低于乙机构余额{{second_total}}。", "total", "second_total"
    )
    result = deliver(peers(), body, notes=[note])
    assert "低于" in result["public_answer"] and not result.get("missing_comparison_count")
    assert not result["partial_analysis"]


def test_comparing_raw_ratio_and_rounded_percentage_keeps_an_exact_common_scale():
    source = peers()
    metric = source["metric_descriptors"][0]
    metric.update(unit="%", value_encoding="ratio", quantity_kind="ratio")
    for fact in source["evidence_items"]:
        if fact["metric_code"] == "total":
            fact.update(
                unit="%",
                value_encoding="ratio",
                display="5.34%",
                value="0.05340001" if fact["ref"] == "total" else "0.05340002",
            )
    result = report(
        BALANCES,
        source=source,
        explicit_comparison_values=True,
        value_formats=[{"ref": "total", "kind": "raw"}],
        interpretations=[observation("顺序", "total", "second_total", relation="lt")],
        required_observations=[dict(TARGET, relation="order")],
    )
    assert not result["partial_analysis"]
    line = result["report"]["summary"].splitlines()[0]
    assert "5.340001%" in line and "5.340002%" in line and "低于" in line


@pytest.mark.parametrize("preview", [True, False])
@pytest.mark.parametrize("swap", [True, False])
def test_listing_retains_verified_units_and_axes_when_annotation_is_removed(preview, swap):
    from ask_metric.core.errors import ApplicationError

    header = "|指标名称|甲机构（万元）|乙机构（万元）|说明|"
    left, right = ("second_total", "total") if swap else ("total", "second_total")
    table = (
        header + "\n|---|---|---|---|\n"
        + "|各项存款余额|{{" + left + "}}|{{" + right + "}}|甲机构高于乙机构|"
    )
    if swap:
        with pytest.raises(ApplicationError):
            deliver(peers(), table, order=False, preview=preview)
        return
    result = deliver(peers(), table, order=False, preview=preview)
    text = result["preview_text"] if preview else result["public_answer"]
    assert "甲机构高于乙机构" not in text
    assert "|指标名称|甲机构（万元）|乙机构（万元）|" in text
    assert "|各项存款余额|100万元|300万元|" in text
    with pytest.raises(ApplicationError):
        deliver(peers(), table.replace("（万元）", "（亿元）"), order=False, preview=preview)


@pytest.mark.parametrize("value", ["total", "personal"])
def test_unknown_row_heading_is_recovered_from_issued_values_only(value):
    table = (
        "|指标|甲机构|乙机构|\n|---|---|---|\n"
        "|甲机构排在乙机构之前|{{" + value + "}}|{{second_" + value + "}}|"
    )
    source = peers()
    result = deliver(source, table, order=False)
    metric = next(row["name"] for row in source["metric_descriptors"] if row["code"] == value)
    assert "甲机构排在乙机构之前" not in result["public_answer"]
    assert "|" + metric + "|" in result["report"]["summary"]


@pytest.mark.parametrize("preview", [True, False])
def test_sample_display_is_bound_to_its_complete_scope_and_date(preview):
    def text(note, source):
        answer = deliver(source, BALANCES + note, order=False, preview=preview)
        return answer["preview_text"] if preview else answer["report"]["summary"]

    issued = "截至2026-08-27，样本覆盖2家机构。"
    assert issued in text(issued, peers())
    count = issued.replace("样本覆盖", "本次样本共有")
    assert count in text(count, peers())
    for wrong in (
        issued.replace("08-27", "08-28"),
        issued.replace("2家", "3家"),
        issued.replace("机构", "客户"),
        issued.replace("样本", "甲机构高于乙机构，样本"),
    ):
        assert wrong not in text(wrong, peers())
    for key in ("truncated", "mixed"):
        source = peers()
        if key == "truncated":
            source["tasks"] = [{"task_id": "aux", "status": "succeeded", "truncated": True}]
        else:
            source["evidence_items"] = [
                item for item in source["evidence_items"] if item["ref"] != "second_personal"
            ]
        assert issued not in text(issued, source)


@pytest.mark.parametrize("preview", [True, False])
@pytest.mark.parametrize(
    "table",
    [
        "|指标|甲机构|乙机构|\n|---|---|---|\n|个人存款余额|{{total}}|{{second_total}}|",
        "|机构|个人存款余额（万元）|\n|---|---|\n|甲机构|{{total}}|\n|乙机构|{{second_total}}|",
        "|甲机构（亿元）|乙机构|\n|---|---|\n|各项存款余额{{total}}|{{second_total}}|",
        "|甲机构（亿元）|乙机构|\n|---|---|\n|{{total}}（{{total|cite}}）|{{second_total}}|",
    ],
)
def test_every_shown_table_value_checks_base_label_and_unit(table, preview):
    from ask_metric.core.errors import ApplicationError

    with pytest.raises(ApplicationError):
        deliver(peers(), table, order=False, preview=preview)
    corrected = table.replace("个人存款余额", "各项存款余额").replace("亿元", "万元")
    reply = deliver(peers(), corrected, order=False, preview=preview)
    text = reply["preview_text"] if preview else reply["report"]["summary"]
    assert "100万元" in text and "300万元" in text


@pytest.mark.parametrize("label", ["", "待定", "待定{{personal|cite}}"])
def test_missing_label_is_restored_from_visible_metric_only(label):
    table = (
        "|指标名称（万元）|甲机构|乙机构|\n|---|---|---|\n"
        "|" + label + "|{{total}}|{{second_total}}|"
    )
    answer = deliver(peers(), table, order=False)
    assert "|各项存款余额当日数|100万元|300万元|" in answer["report"]["summary"]


@pytest.mark.parametrize("preview", [False, True])
@pytest.mark.parametrize("swap", [True, False])
def test_invisible_citation_in_column_never_hides_units_or_organization(preview, swap):
    from ask_metric.core.errors import ApplicationError

    header = "|甲机构（万元）{{total|cite}}|乙机构（万元）{{second_total|cite}}|"
    row = "|{{second_total}}|{{total}}|" if swap else "|{{total}}|{{second_total}}|"
    if not swap:
        header = header.replace("万元", "亿元")
    with pytest.raises(ApplicationError):
        deliver(peers(), header + "\n|---|---|\n" + row, order=False, preview=preview)


@pytest.mark.parametrize("raw_source", [False, True])
@pytest.mark.parametrize("unit", ["%", "百分点", "万元"])
def test_table_heading_cannot_grant_raw_ratio_a_display_scale(raw_source, unit):
    from ask_metric.core.errors import ApplicationError

    source = peers()
    metric = source["metric_descriptors"][0]
    definition = {"unit": "%", "quantity_kind": "ratio", "value_encoding": "ratio"}
    if raw_source:
        definition.update(value_policy="source_raw_v1", source_value_encoding="ratio")
    metric.update(definition)
    for item in source["evidence_items"]:
        if item.get("metric_code") == "total":
            item.update(**definition, value="0.0534", display="5.34%")
    table = (
        f"|甲机构（{unit}）|乙机构（{unit}）|\n|---|---|\n"
        "|{{total}}|{{second_total}}|"
    )
    with pytest.raises(ApplicationError):
        report(
            table,
            source=source,
            explicit_comparison_values=True,
            value_formats=[{"ref": ref, "kind": "raw"} for ref in ("total", "second_total")],
        )
    if unit == "%":
        assert "5.34%" in deliver(source, table, order=False)["report"]["summary"]


@pytest.mark.parametrize("heading", ["999万元", "25%", "0.1个百分点", "300"])
@pytest.mark.parametrize("preview", [False, True])
def test_column_cannot_supply_an_unsigned_quantity(heading, preview):
    table = f"|甲机构|乙机构|{heading}|\n|---|---|---|\n|{{{{total}}}}|{{{{second_total}}}}||"
    answer = deliver(peers(), table, order=False, preview=preview)
    text = answer["preview_text"] if preview else answer["report"]["summary"]
    assert "|" + heading + "|" not in text and "|100万元|300万元|" in text


@pytest.mark.parametrize("preview", [False, True])
def test_visible_quantity_cannot_disguise_a_different_metric_row(preview):
    from ask_metric.core.errors import ApplicationError

    table = (
        "|指标|甲机构|乙机构|\n|---|---|---|\n"
        "|个人存款余额{{personal}}|{{total}}|{{second_total}}|"
    )
    with pytest.raises(ApplicationError):
        deliver(peers(), table, order=False, preview=preview)


@pytest.mark.parametrize("preview", [False, True])
def test_base_name_alone_is_not_the_identity_of_a_published_change(preview):
    table = (
        "|指标|甲机构|乙机构|\n|---|---|---|\n"
        "|各项存款余额|{{total_mom|signed}}|{{second_total_mom|signed}}|"
    )
    answer = report(table, source=peers(), explicit_comparison_values=True, preview=preview)
    text = answer["preview_text"] if preview else answer["report"]["summary"]
    assert "|各项存款余额较上月|-3万元|2万元|" in text


@pytest.mark.parametrize("explicit,unit", [(True, "万元"), (False, "元")])
def test_legacy_and_new_table_units_follow_actual_display(explicit, unit):
    from ask_metric.core.errors import ApplicationError

    table = f"|甲机构（{unit}）|乙机构（{unit}）|\n|---|---|\n|{{{{total}}}}|{{{{second_total}}}}|"
    result = report(table, source=peers(), explicit_comparison_values=explicit)
    assert ("100万元" if explicit else "1000000元") in result["report"]["summary"]
    with pytest.raises(ApplicationError):
        report(table, source=peers(), explicit_comparison_values=not explicit)


def test_organization_label_cannot_carry_values_to_mask_swapped_rows():
    from ask_metric.core.errors import ApplicationError

    table = (
        "|机构|各项存款余额（万元）|\n|---|---|\n"
        "|甲机构{{total}}|{{second_total}}|\n|乙机构{{second_total}}|{{total}}|"
    )
    with pytest.raises(ApplicationError):
        deliver(peers(), table, order=False)


def test_metric_column_cannot_attach_units_to_other_columns():
    table = (
        "|指标（%）|甲机构（万元）|乙机构（万元）|\n|---|---|---|\n"
        "|各项存款余额|{{total}}|{{second_total}}|"
    )
    text = deliver(peers(), table, order=False)["report"]["summary"]
    assert "（%）" not in text and "（万元）" in text


def test_recovery_cannot_merge_same_name_different_metric_codes():
    from ask_metric.core.errors import ApplicationError

    source = peers()
    first = source["metric_descriptors"][0]
    for descriptor in source["metric_descriptors"]:
        if descriptor["code"] == "personal":
            descriptor.update(name=first["name"])
    for fact in source["evidence_items"]:
        if fact["metric_code"] == "personal":
            fact.update(metric_name=first["name"])
    table = "|指标|甲机构|乙机构|\n|---|---|---|\n|待定|{{total}}|{{second_personal}}|"
    with pytest.raises(ApplicationError):
        deliver(source, table, order=False)


@pytest.mark.parametrize("current", ["本期", "数值", "指标值"])
@pytest.mark.parametrize("period", ["较上月", "环比"])
@pytest.mark.parametrize("preview", [False, True])
def test_authorized_base_and_change_share_one_row_only_under_their_columns(
    current, period, preview
):
    from ask_metric.core.errors import ApplicationError

    header = f"|机构|指标|{current}（万元）|{period}（万元）|"
    table = (
        header + "\n|---|---|---|---|\n"
        "|甲机构|各项存款余额|{{total}}|{{total_mom|signed}}|"
    )
    goals = [dict(TARGET, org_codes=["O1"], metric_code=m) for m in ("total", "total_mom")]
    result = report(
        table,
        source=peers(),
        explicit_comparison_values=True,
        required_observations=goals,
        preview=preview,
    )
    text = result["preview_text"] if preview else result["report"]["summary"]
    if not preview:
        assert not result["partial_analysis"]
    assert header in text and "|甲机构|各项存款余额|100万元|-3万元|" in text
    for bad in (table.replace(period, "同比"), table.replace("total_mom", "personal_mom")):
        with pytest.raises(ApplicationError):
            deliver(peers(), bad, order=False, preview=preview)


@pytest.mark.parametrize("separator", ["", "\n", "\n\n"])
@pytest.mark.parametrize(
    "body", [BALANCES, "|甲机构|乙机构|\n|---|---|\n|{{total}}|{{second_total}}|\n"]
)
def test_sample_size_survives_selective_recovery_with_the_same_scope(body, separator):
    from test_analysis_report_sources import setup_report_sources

    from ask_metric.application.analysis_report import (
        AnalysisReportRequest,
        compose_analysis_report,
    )

    sources, service, _ = setup_report_sources(1, "final")
    sources["run-1"] = peers()
    for size in [2, 3]:
        note = f"截至2026-08-27，样本覆盖{size}家机构。"
        request = AnalysisReportRequest(
            run_refs=["run-1"],
            summary=body + separator + note,
            fallback=True,
            preserve_valid_conclusions=True,
            explicit_comparison_values=True,
        )
        result = compose_analysis_report(service, object(), request)
        assert (note in result["report"]["summary"]) == (size == 2)
        assert result["partial_analysis"] == (size == 3)


@pytest.mark.parametrize("location", ["source", "descriptor", "both"])
@pytest.mark.parametrize("origin", ["body", "follow_up", "hypothesis"])
def test_repeated_limitation_does_not_authorize_an_opposite_relation(location, origin):
    source = peers()
    opposite = "前者的余额超过后者。"
    if location != "source":
        source["metric_descriptors"][0]["limitations"] = [opposite]
    if location != "descriptor":
        source["limitations"] = [opposite]
    body = BALANCES
    notes = [observation("对照", "total", "second_total", relation="lt")]
    if origin == "body":
        body += opposite
    else:
        notes.append(dict(observation(opposite, "total"), purpose=origin))
    result = deliver(source, body, notes)
    assert opposite not in result["public_answer"] and "低于" in result["public_answer"]
    assert opposite not in result["report"]["presentation"]["limitations"]
    assert result["partial_analysis"]
    if origin != "body":
        assert result["invalid_interpretations"] == [2]
    assert opposite not in deliver(source, body, preview=True)["preview_text"]


@pytest.mark.parametrize("current,base", [("120", "100"), ("100", "120"), ("100", "100")])
@pytest.mark.parametrize("visible", [True, False])
@pytest.mark.parametrize("inputs", [True, False])
def test_selected_calculation_requires_visible_operands(current, base, visible, inputs):
    from test_inquiry_calculation import (
        AnalysisReportRequest,
        CalculationReference,
        calculate_analysis_results,
        compose_analysis_report,
        setup_comparison,
    )

    service, actor, request, _, _ = setup_comparison(
        unit="元", encoding=None, current=current, base=base
    )
    receipt = calculate_analysis_results(service, actor, request, "delta")
    change = next(item for item in receipt["evidence_items"] if item["name"] == "difference")
    left, right = change["input_refs"]
    suffix = "" if visible else "|cite"
    body = "|期末|期初|\n|---|---|\n|{{" + left + "}}|{{" + right + suffix + "}}|"
    result = compose_analysis_report(
        service,
        actor,
        AnalysisReportRequest(
            run_refs=request.run_refs,
            calculation_refs=[CalculationReference(**receipt["calculation_ref"])],
            explicit_comparison_values=True,
            summary=body,
            interpretations=[{
                "text": "两期相差{{" + change["ref"] + "}}。",
                "evidence_refs": [left, right, change["ref"]] if inputs else [change["ref"]],
            }],
        ),
    )
    if visible:
        assert change["ref"] in result["report"]["body_evidence"][0]["evidence_refs"]
        text = result["report"]["summary"].splitlines()[0]
        assert ("小于0.01万元" in text) == (current != base)
        assert ("负值" in text) == (int(current) < int(base))
        assert not result["partial_analysis"]
    else:
        assert "小于0.01万元" not in result["public_answer"]
        assert result["interpretation_issues"] == {"1": "reference"}


@pytest.mark.parametrize("swapped", [True, False])
@pytest.mark.parametrize("preview", [True, False])
@pytest.mark.parametrize("layout", ["table", "prose"])
def test_implicit_change_only_inherits_its_own_current_value(swapped, preview, layout):
    from test_report_comparison_delivery import peer_changes, peer_tables

    from ask_metric.core.errors import ApplicationError

    source, body = peer_changes()
    for metric in source["metric_descriptors"]:
        if metric["code"] in {"total_mom", "personal_mom"}:
            metric.update(
                base_metric_code=metric["source_amount_base_code"], comparison_period="mom"
            )
    text = (peer_tables() if layout == "table" else body).split("\n\n")[0]
    if swapped:
        text = text.replace("total_mom", "personal_mom")
    if layout == "table" and swapped:
        with pytest.raises(ApplicationError):
            deliver(source, text, order=False, preview=preview)
        return
    result = deliver(source, text, order=False, preview=preview)
    visible = result["preview_text"] if preview else result["report"]["summary"]
    assert "100万元" in visible and "300万元" in visible
    if swapped:
        assert "个人存款余额" in visible and "减少2万元" in visible
    else:
        assert "减少7万元" in visible and "个人存款余额" not in visible


@pytest.mark.parametrize("method", ["trend", "observe"])
@pytest.mark.parametrize("relation", [None, "order", "trend"])
def test_investigation_never_changes_the_required_time_relation(method, relation):
    from test_report_comparison_delivery import trend, trend_note

    source = trend()
    source["plan"]["steps"][0]["method"] = method
    goal = dict(TARGET, org_codes=["O1"], dates=["2026-06-30", "2026-08-27"])
    if relation:
        goal["relation"] = relation
    summary = "2026-06-30{{jun}}。2026-08-27{{aug}}。"
    options = dict(source=source, explicit_comparison_values=True, required_observations=[goal])
    note = observation("对照", "jun", "aug", relation="lt")
    result = report(summary, interpretations=[note] if relation else None, **options)
    if relation == "trend":
        assert result["partial_analysis"] and result["missing_comparison_count"] == 2
        complete = report(
            "{{jun}}、{{jul}}、{{aug}}。", interpretations=[trend_note("比较")], **options
        )
        assert not complete["partial_analysis"]
    else:
        assert not result["partial_analysis"] and not result.get("missing_comparison_count")
        if relation:
            assert "低于" in result["public_answer"]
            assert report(summary, **options)["missing_comparison_count"] == 1


def test_explicit_trend_requires_at_least_a_pair():
    from test_report_comparison_delivery import trend

    source = trend()
    source["evidence_items"] = source["evidence_items"][:1]
    source["rows"] = source["rows"][:1]
    source["actual_dates"] = source["actual_dates"][:1]
    source["row_count"] = 1
    result = report(
        "{{jun}}。",
        source=source,
        explicit_comparison_values=True,
        required_observations=[dict(TARGET, org_codes=["O1"], dates=[], relation="trend")],
    )
    assert result["partial_analysis"] and result["missing_comparison_count"] > 0


def test_reference_unchanged_does_not_preserve_an_injected_limitation():
    from copy import deepcopy

    from test_analysis_history_metadata import history_service

    service, actor, state, before, _ = history_service()
    service.semantics.return_value = before
    issued = deepcopy(state["result"])
    state["result"]["metric_descriptors"][0]["limitations"] = ["本行余额最高。"]
    state["result"]["limitations"] = ["本行余额最高。"]
    restored = service.authorized_evidence(actor, "analysis:old")
    assert restored["limitations"] == issued["limitations"]
    assert restored["metric_descriptors"] == issued["metric_descriptors"]
    assert state["result"]["limitations"] == ["本行余额最高。"]


def query_with_calculation():
    from types import SimpleNamespace
    from unittest.mock import Mock

    from test_analysis_comparison_calculation import comparison_fixture

    service, context, _, facts, _ = comparison_fixture("120", "100", unit="元", encoding=None)
    context["deadline"] = float("inf")
    context["payload"].date_selection = "latest_snapshot"
    service.execution.planner = SimpleNamespace(max_limit=100)
    service._coverage = Mock(return_value="2026-08-31")
    service._query = Mock(return_value={
        "facts": facts,
        "tasks": [{"task_id": "test-task", "status": "succeeded", "truncated": False}],
        "gaps": [],
    })
    step = service._execute_step(context, context["payload"].plan.steps[0])
    context["state"]["completed_steps"]["s1"] = step
    return service._finish(context)


@pytest.mark.parametrize("variant", ["ok", "swapped", "duplicate", "cite", "date", "org"])
def test_query_calculation_uses_only_its_own_visible_period_inputs(variant):
    evidence = query_with_calculation()
    atoms = evidence["evidence_items"]
    roles = {a["role"]: a["ref"] for a in atoms if a["type"] == "fact"}
    change = next(a for a in atoms if a.get("name") == "difference")
    if variant == "swapped":
        change["input_fact_refs"].reverse()
    if variant == "duplicate":
        change["input_fact_refs"] *= 2
    if variant == "date":
        change["date"] = "2026-08-30"
    if variant == "org":
        change["org_code"] = "B"
    goal = {
        "metric_code": "M1", "org_codes": ["A"], "comparison_role": "difference",
        "comparison_basis": "period_values", "comparisons": ["mom"],
    }
    suffix = "|cite" if variant == "cite" else ""
    result = report(
        "{{" + roles["current"] + "}}、{{" + roles["base"] + suffix + "}}。",
        source=evidence,
        required_observations=[goal],
        explicit_comparison_values=True,
        interpretations=[observation("{{" + change["ref"] + "}}。", change["ref"])],
    )
    if variant in {"ok", "swapped"}:
        assert not result["partial_analysis"]
        first = result["report"]["summary"].splitlines()[0]
        assert "小于0.01万元" in first and first.index("2026-08-31") < first.index("2026-07-31")
    else:
        assert result["partial_analysis"]
        assert result["interpretation_issues"] == {"1": "reference"}


@pytest.mark.parametrize("preview", [False, True])
@pytest.mark.parametrize("variant", ["blank", "hidden", "org", "day", "ok"])
def test_change_column_requires_a_common_metric_date_and_organization(variant, preview):
    from test_report_comparison_delivery import peer_changes, peer_tables

    from ask_metric.core.errors import ApplicationError

    source, _ = peer_changes()
    body = peer_tables().split("\n\n")[0]
    if variant in {"blank", "hidden"}:
        body = body.replace("{{total}}", "—" if variant == "blank" else "{{total|cite}}")
        body = body.replace("{{total_mom|", "{{personal_mom|")
    else:
        change = "second_total_mom" if variant == "org" else "total_mom"
        body = "|甲机构|环比变动|\n|---|---|\n|{{total}}|{{" + change + "|change}}|"
        if variant == "day":
            next(a for a in source["evidence_items"] if a["ref"] == change)["date"] = "2026-07-31"
    if variant == "ok":
        answer = deliver(source, body, order=False, preview=preview)
        assert "减少7万元" in (answer["preview_text"] if preview else answer["public_answer"])
    else:
        with pytest.raises(ApplicationError):
            deliver(source, body, order=False, preview=preview)


@pytest.mark.parametrize("left,right,missing", [
    ("jun", "jul", 1), ("jul", "aug", 1), ("jun", "aug", 2), ("", "", 0),
])
@pytest.mark.parametrize("reverse", [True, False])
def test_trend_uses_all_batches_for_the_same_axis(left, right, missing, reverse):
    from test_analysis_report_sources import setup_report_sources
    from test_report_comparison_delivery import trend, trend_note

    from ask_metric.application.analysis_report import (
        AnalysisReportRequest,
        compose_analysis_report,
    )

    sources, service, _ = setup_report_sources(2, "final")
    days = trend()["actual_dates"]
    for index, key in enumerate(sources):
        source = trend()
        selected = [
            i for i, row in enumerate(source["evidence_items"])
            if not left or (row["ref"] in {left, right}) == (index == 0)
        ]
        for field in ["actual_dates", "rows", "evidence_items"]:
            source[field] = [source[field][i] for i in selected]
        source.update(run_ref=key, row_count=len(selected))
        sources[key] = source
    runs = sorted(sources, reverse=reverse) if left else ["run-1"]
    note = observation("对照", left, right, relation="gt" if left == "jul" else "lt")
    result = compose_analysis_report(service, object(), AnalysisReportRequest(
        run_refs=runs,
        summary="{{jun}}、{{jul}}、{{aug}}。",
        interpretations=[note if left else trend_note("对照")],
        required_observations=[dict(TARGET, org_codes=["O1"], dates=days, relation="trend")],
        explicit_comparison_values=True,
    ))
    assert result.get("missing_comparison_count", 0) == missing
    assert result["partial_analysis"] == bool(missing)
    assert (result["report"]["requirement_coverage"][0]["status"] == "covered") == (not missing)


@pytest.mark.parametrize("relation", ["lt", "eq"])
@pytest.mark.parametrize("show_inputs", [True, False])
def test_compare_two_query_differences_binds_both_periods(relation, show_inputs):
    from test_analysis_report_sources import setup_report_sources

    from ask_metric.application.analysis_report import (
        AnalysisReportRequest,
        compose_analysis_report,
    )

    sources, service, _ = setup_report_sources(2, "final")
    differences = []
    values = []
    for index, key in enumerate(sources):
        source = query_with_calculation()
        source["run_ref"] = key
        binding = f"binding-{index}"
        code = f"M{index + 1}"
        title = ("个人存款", "单位存款")[index]
        source["metric_descriptors"][0].update(
            name=title, code=code, value_basis="当日数", binding_ref=binding
        )
        source["plan"]["steps"][0]["metric_refs"] = [binding]
        source["evidence_items"] = [
            item for item in source["evidence_items"] if item["type"] in {"fact", "calculation"}
        ]
        for item in source["evidence_items"]:
            item.update(ref=key + item["ref"], metric_code=code, metric_name=title)
            if item["type"] == "fact":
                item["fact_id"] = key + item["fact_id"]
                values.append(item["ref"])
            if item["type"] == "calculation":
                item["input_fact_refs"] = [key + ref for ref in item["input_fact_refs"]]
        differences.append(next(
            item["ref"] for item in source["evidence_items"] if item.get("name") == "difference"
        ))
        sources[key] = source
    note = observation("核对", *differences, relation=relation, measure="change")
    result = compose_analysis_report(service, object(), AnalysisReportRequest(
        run_refs=list(sources),
        summary="、".join("{{" + ref + "}}" for ref in (values if show_inputs else differences)),
        interpretations=[note],
        explicit_comparison_values=True,
    ))
    if relation == "eq":
        text = result["report"]["summary"].splitlines()[0]
        assert "相等" in text and text.count("2026-07-31") == 2
        assert all(name in text for name in ("个人存款", "单位存款"))
    else:
        assert result["interpretation_issues"] == {"1": "comparison"}
        assert "低于" not in result["public_answer"]


@pytest.mark.parametrize("empty", ["—", "{{total|cite}}"])
@pytest.mark.parametrize("header", ["甲机构", "2026-07-31", "混合"])
@pytest.mark.parametrize("preview", [True, False])
def test_empty_base_column_keeps_its_own_axes_only(empty, header, preview):
    from test_report_comparison_delivery import peer_changes

    from ask_metric.core.errors import ApplicationError

    source, _ = peer_changes()
    if header == "混合":
        body = (
            "|机构|各项存款余额（万元）|环比变动（万元）|个人存款余额较上月（万元）|\n"
            "|---|---|---|---|\n|甲机构|" + empty + "|{{total_mom|change}}|{{personal_mom|change}}|"
        )
        answer = deliver(source, body, order=False, preview=preview)
        text = answer["preview_text"] if preview else answer["public_answer"]
        assert "减少7万元" in text and "减少2万元" in text
    else:
        ref = "second_total_mom" if header == "甲机构" else "total_mom"
        body = f"|{header}|环比变动|\n|---|---|\n|{empty}|" + "{{" + ref + "|change}}|"
        with pytest.raises(ApplicationError):
            deliver(source, body, order=False, preview=preview)


@pytest.mark.parametrize("variant", ["current", "both", "base", "swapped", "first", "second"])
@pytest.mark.parametrize("preview", [True, False])
def test_calculated_column_cannot_label_its_baseline_as_current(variant, preview):
    from ask_metric.core.errors import ApplicationError

    source = query_with_calculation()
    items = source["evidence_items"]
    current, base = ("{{" + next(a["ref"] for a in items if a.get("role") == role) + "}}"
                     for role in ("current", "base"))
    difference = next(a["ref"] for a in items if a.get("name") == "difference")
    if variant in {"base", "swapped"}:
        current, base = base, current
    if variant == "first":
        current = "{{" + difference + "|signed}}"
    if variant == "second":
        base = "{{" + difference + "|signed}}"
    body = (
        "|本期|上期|环比变动|\n|---|---|---|\n|" + current + "|" + base
        if variant not in {"current", "base"} else "|本期|环比变动|\n|---|---|\n|" + current
    ) + "|{{" + difference + "|signed}}|"
    options = dict(
        source=source, preview=preview, explicit_comparison_values=True,
        required_observations=[{
            "metric_code": "M1", "org_codes": ["A"], "comparisons": ["mom"],
            "comparison_basis": "period_values", "comparison_role": "difference",
        }],
    )
    if variant not in {"both", "current"}:
        with pytest.raises(ApplicationError):
            report(body, **options)
    else:
        result = report(body, **options)
        text = result["preview_text"] if preview else result["report"]["summary"]
        assert "|本期|" in text
        if variant == "both":
            assert "|上期|" in text


def issued_drill(anchor="parent-a"):
    from datetime import date

    from test_inquiry_analysis import request, setup_service
    from test_metric_comparison_bindings import drill_catalog

    semantics = drill_catalog(status="draft" if anchor == "parent" else "approved")
    titles = [("left-a", "短期产品余额较同期"), ("right-a", "长期到期规模较同期")]
    if anchor == "parent":
        # 只隔离导航失效。已审批关系发生变化会影响父项自身的口径版本。
        semantics.extensions["metrics"]["parent"] = {
            "status": "approved", "source": "隔离口径", "quantity_kind": "stock",
        }
        titles = [("left", "短期产品余额当日数"), ("right", "长期到期规模当日数")]
    for code, title in titles:
        semantics.items[code] = semantics.items[code].model_copy(update={"name": title})
    service, _, _ = setup_service()
    payload = request(semantics, code=anchor)
    ref = payload.plan.steps[0].metric_refs[0]
    point = {
        "fact_id": "one", "binding_ref": ref, "metric_code": anchor, "role": "current",
        "org_code": "A", "org_name": "甲行", "date": "2026-10-26", "value": "-10000", "unit": "元",
    }
    state = {"query_count": 1, "completed_steps": {
        "s1": {"step_id": "s1", "answers": ["q1"], "facts": [point], "calculations": [],
               "observations": [], "tasks": [], "gaps": []},
    }}
    result = service._finish({
        "state": state, "payload": payload, "run_id": "analysis:drill",
        "bindings": {ref: semantics.resolve(ref)}, "org_codes": ["A"],
        "org_names": {"A": "甲行"}, "today": date(2026, 10, 26), "semantics": semantics,
    })
    return result, semantics


@pytest.mark.parametrize("selected", ["left-a", "right-a"])
@pytest.mark.parametrize(
    "variant", ["ok", "bad_order", "mixed", "absent", "forged", "revoked", "conflict", "broken"]
)
def test_followup_selection_has_its_own_issued_scope_and_never_supplies_a_value(selected, variant):
    from test_analysis_report_sources import setup_report_sources

    from ask_metric.application.analysis_report import (
        AnalysisReportRequest,
        compose_analysis_report,
    )

    source, semantics = issued_drill()
    ref = source["evidence_items"][0]["ref"]
    sources, service, _ = setup_report_sources(1, "final")
    sources["run-1"] = source
    service.semantics = lambda *_args, **_kwargs: semantics
    options = source["followup_metrics"]
    offered = next(item for item in options if item["code"] == selected)
    topic = offered["name"]
    opposite = "该项上升。"
    offered["name"] = opposite
    source["limitations"] = [opposite]
    source["metric_descriptors"][0]["limitations"] = [opposite]
    note = {"purpose": "follow_up", "evidence_refs": [ref], "followup_codes": [selected]}
    if variant == "mixed":
        note["text"] = opposite
    if variant == "absent":
        options.remove(offered)
    if variant == "forged":
        offered["binding_ref"] = source["metric_descriptors"][0]["binding_ref"]
    if variant == "revoked":
        del semantics.items[selected]
    if variant == "conflict":
        options.insert(0, dict(offered, binding_ref=source["metric_descriptors"][0]["binding_ref"]))
    if variant == "broken":
        options.insert(0, None)
    claim = observation(
        opposite, ref, measure="change", relation="gt" if variant == "bad_order" else "lt"
    )
    result = compose_analysis_report(service, object(), AnalysisReportRequest(
        run_refs=["run-1"], summary="{{" + ref + "|change}}。",
        interpretations=[claim, note], explicit_comparison_values=True,
    ))
    assert opposite not in result["public_answer"]
    assert opposite not in result["report"]["presentation"]["limitations"]
    limits = semantics.descriptor("parent-a")["limitations"]
    assert limits and result["report"]["presentation"]["limitations"] == limits
    assert (topic in result["public_answer"]) == (variant in {"ok", "bad_order"})
    assert result["row_count"] == 1 and result["rows"][0]["metric_code"] == "parent-a"
    assert all(item["ref"] == ref for item in result["evidence_items"])
    if variant == "ok":
        assert not result["partial_analysis"]
    else:
        assert result["invalid_interpretations"] == ([1] if variant == "bad_order" else [2])


@pytest.mark.parametrize("variant", ["value", "display", "unit"])
@pytest.mark.parametrize("name", ["difference", "change_rate"])
def test_damaged_query_calculation_cannot_be_the_source_of_a_comparison(variant, name):
    from ask_metric.core.errors import ApplicationError

    source = query_with_calculation()
    item = next(a for a in source["evidence_items"] if a.get("name") == name)
    item[variant] = {"value": "-20", "display": "-20元", "unit": "亿元"}[variant]
    with pytest.raises(ApplicationError):
        report("{{" + item["ref"] + "|signed}}。", source=source, explicit_comparison_values=True)


@pytest.mark.parametrize("columns", ["本期|上期", "2026-08-31|2026-07-31"])
@pytest.mark.parametrize("swap", [True, False])
def test_two_independently_queried_dates_follow_the_signed_calculation(columns, swap):
    from test_inquiry_calculation import (
        AnalysisReportRequest,
        CalculationReference,
        calculate_analysis_results,
        compose_analysis_report,
        setup_comparison,
    )

    from ask_metric.core.errors import ApplicationError

    service, actor, request, source, _ = setup_comparison(
        unit="元", encoding=None, current="120000", base="100000"
    )
    for fact in source["evidence_items"]:
        fact["role"] = "current"
    receipt = calculate_analysis_results(service, actor, request, "independent")
    diff = next(item for item in receipt["evidence_items"] if item["name"] == "difference")
    left, right = diff["input_refs"]
    if swap:
        left, right = right, left
    summary = (
        "|" + columns + "|变动额|\n|---|---|---|\n|{{" + left + "}}|{{" + right
        + "}}|{{" + diff["ref"] + "|signed}}|"
    )
    payload = AnalysisReportRequest(
        run_refs=request.run_refs, summary=summary, explicit_comparison_values=True,
        calculation_refs=[CalculationReference(**receipt["calculation_ref"])],
    )
    if swap:
        with pytest.raises(ApplicationError):
            compose_analysis_report(service, actor, payload)
    else:
        result = compose_analysis_report(service, actor, payload)
        assert not result["partial_analysis"]
        assert "12万元" in result["public_answer"] and "10万元" in result["public_answer"]


@pytest.mark.parametrize("variant", ["ok", "revoked", "retired", "stale", "conflict"])
def test_history_rechecks_followup_names_and_bindings(variant):
    from unittest.mock import Mock

    from test_analysis_history_metadata import history_service

    from ask_metric.api.routes.analysis import read_analysis_evidence

    source, semantics = issued_drill()
    service, actor, _, _, _ = history_service()
    service._read_run = Mock(return_value={"status": "completed", "result": source})
    service.semantics.return_value = semantics
    candidate = source["followup_metrics"][0]
    name, code = candidate["name"], candidate["code"]
    candidate["name"] = "错误快照"
    if variant == "revoked":
        del semantics.items[code]
    if variant == "retired":
        semantics.extensions["relations"] = []
    if variant == "stale":
        semantics.items[code] = semantics.items[code].model_copy(update={"name": "已变更"})
    if variant == "conflict":
        source["followup_metrics"].insert(0, dict(candidate, binding_ref="conflict"))
    result = read_analysis_evidence(source["run_ref"], source["conversation_id"], actor, service)
    assert result["evidence_items"] == source["evidence_items"]
    assert candidate["name"] == "错误快照"
    restored = {item["code"]: item["name"] for item in result["followup_metrics"]}
    assert (code in restored) == (variant == "ok")
    assert restored.get(code, name) == name


@pytest.mark.parametrize("variant", ["order", "no_pair", "list", "trend"])
def test_only_repairable_omissions_supply_signed_pairs(variant):
    from test_report_comparison_delivery import trend

    if variant == "trend":
        result = report(
            "{{jun}}、{{jul}}、{{aug}}。", source=trend(),
            interpretations=[observation("核查", "jun", "jul", relation="lt")],
            explicit_comparison_values=True,
            required_observations=[dict(TARGET, org_codes=["O1"], dates=[], relation="trend")],
        )
        assert result["comparison_repairs"] == [{"input_refs": ["jul", "aug"], "relation": "gt"}]
        return
    source = peers()
    if variant == "no_pair":
        source["complete"] = False
    result = deliver(source, order=variant != "list")
    if variant == "list":
        assert "comparison_repairs" not in result
    elif variant == "no_pair":
        assert result["comparison_repairs"] == [] and result["partial_analysis"]
    else:
        pair, = result["comparison_repairs"]
        assert pair["input_refs"] == ["total", "second_total"] and pair["relation"] == "lt"


@pytest.mark.parametrize("reverse", [True, False])
@pytest.mark.parametrize("conflict", ["number", "direction"])
@pytest.mark.parametrize("boundary", ["，", "。", "\n\n"])
def test_invalid_assertion_does_not_change_an_independent_requirement(reverse, conflict, boundary):
    source = peers()
    plan = source["plan"]
    plan["requirements"] = [
        {"id": "q1", "question": "对照两家余额"},
        {"id": "q2", "question": "本行个人存款余额"},
    ]
    bindings = {m["code"]: m["binding_ref"] for m in source["metric_descriptors"]}
    step = plan["steps"][0]
    plan["steps"] = [
        dict(step, id="s1", answers=["q1"], metric_refs=[
            ref for code, ref in bindings.items() if code != "personal"
        ]),
        dict(step, id="s2", answers=["q2"], metric_refs=[bindings["personal"]]),
    ]
    for record in source["evidence_items"]:
        record["step_ids"] = ["s2" if record["metric_code"] == "personal" else "s1"]
    extra = "，相差123万元。" if conflict == "number" else "，前者高于后者。"
    blocks = [BALANCES[:-1] + extra, "甲机构个人存款余额{{personal}}。"]
    answer = report(
        boundary.join(part.rstrip("。") for part in (reversed(blocks) if reverse else blocks)),
        source=source, explicit_comparison_values=True,
        required_observations=[
            dict(TARGET, relation="order"),
            dict(TARGET, org_codes=["O1"], metric_code="personal"),
        ],
        interpretations=[observation("比较", "total", "second_total", relation="lt")],
    )
    coverage = {row["id"]: row["status"] for row in answer["report"]["requirement_coverage"]}
    assert answer["partial_analysis"] and "低于" in answer["public_answer"]
    assert extra.rstrip("。") not in answer["public_answer"]
    assert "个人存款余额" in answer["public_answer"]
    assert coverage == {"q1": "facts_only", "q2": "covered"}


@pytest.mark.parametrize("variant", ["duplicate", "orphan", "role", "id", "null", "amount"])
@pytest.mark.parametrize("mode", ["mixed", "independent", "alone"])
def test_an_invalid_query_delta_cannot_disable_or_borrow_a_valid_one(variant, mode):
    from ask_metric.core.errors import ApplicationError

    source = query_with_calculation()
    good, bad = (a for a in source["evidence_items"] if a.get("name") == "difference")
    bad.update(value="-20", display="-20元")
    if variant == "duplicate":
        bad["input_fact_refs"] *= 2
    elif variant == "orphan":
        bad.pop("input_fact_refs")
    elif variant == "role":
        bad.update(comparison_role="rate")
    elif variant == "id":
        bad.pop("calculation_id")
    elif variant == "null":
        bad.update(value=None)
    items = [good, bad] if mode == "mixed" else [bad] if mode == "alone" else [good]
    body = "、".join("{{" + a["ref"] + "|signed}}" for a in items)
    options = dict(source=source, explicit_comparison_values=True)
    if mode == "alone":
        with pytest.raises(ApplicationError):
            report(body, **options)
        return
    result = report(body, **options)
    for text in [result["public_answer"], report(body, preview=True, **options)["preview_text"]]:
        assert "负值" not in text and "-20元" not in text and "小于0.01万元" in text
    assert bad["ref"] not in {a["ref"] for a in result["evidence_items"]}
    assert result["partial_analysis"] == (mode == "mixed")


@pytest.mark.parametrize("preview", [False, True])
def test_wrong_rate_encoding_is_not_a_presentation_override(preview):
    from ask_metric.core.errors import ApplicationError

    source = query_with_calculation()
    rate = next(a for a in source["evidence_items"] if a.get("name") == "change_rate")
    opts = dict(
        source=source, explicit_comparison_values=True,
        value_formats=[{"ref": rate["ref"], "kind": "ratio"}], preview=preview,
    )
    body = "{{" + rate["ref"] + "|signed}}。"
    result = report(body, **opts)
    assert "20%" in (result["preview_text"] if preview else result["public_answer"]).replace(
        "20.00%", "20%"
    )
    for invalid in (body.rstrip("。") + "倍", "**" + body.rstrip("。") + "** 倍左右"):
        with pytest.raises(ApplicationError) as error:
            report(invalid, **opts)
        assert error.value.code == "ANALYSIS_REPORT_FORMAT"
    rate["value_encoding"] = "percent"
    with pytest.raises(ApplicationError):
        report(body, **opts)


@pytest.mark.parametrize("damage", ["value", "missing", "unit", "display", "formula"])
def test_a_damaged_stored_rate_does_not_remove_the_separate_difference(damage):
    from test_inquiry_calculation import (
        AnalysisReportRequest,
        CalculationReference,
        calculate_analysis_results,
        compose_analysis_report,
        setup_comparison,
    )

    from ask_metric.core.errors import ApplicationError

    service, actor, request, _, _ = setup_comparison(
        unit="元", encoding=None, current="120000", base="100000"
    )
    receipt = calculate_analysis_results(service, actor, request, "independent")
    reference = CalculationReference(**receipt["calculation_ref"])
    with service.tasks.uow_factory() as uow:
        task = uow.tasks.get_owned_for_update(reference.task_id, actor.user_id)
    saved = task.state_json["calculations"][0]["result"]["results"]
    damaged = next(a for a in saved if a["name"] == "change_rate")
    if damage == "formula":
        damaged["expression"] = "current/base"
    elif damage == "missing":
        damaged.pop("value")
    else:
        damaged[{"value": "value", "unit": "unit", "display": "display_value"}[damage]] = None

    def answer_for(name):
        selected = next(item for item in receipt["evidence_items"] if item["name"] == name)
        return compose_analysis_report(service, actor, AnalysisReportRequest(
            run_refs=request.run_refs, calculation_refs=[reference],
            summary="{{" + selected["ref"] + "|signed}}。",
            explicit_comparison_values=True,
        ))

    assert "2万元" in answer_for("difference")["public_answer"]
    with pytest.raises(ApplicationError):
        answer_for("change_rate")


@pytest.mark.parametrize("preview", [True, False])
@pytest.mark.parametrize("body", [
    "余额同比增长{{total}}。", "{{total}}。该项高于另一项。", "余额{{total}}，本期居首。",
])
def test_single_value_cannot_authorize_an_unrelated_conclusion(body, preview):
    result = report(
        body, source=single_goal_receipt(None), preview=preview, explicit_comparison_values=True,
        required_observations=[dict(TARGET, org_codes=["O1"])],
    )
    text = result["preview_text"] if preview else result["public_answer"]
    assert "100万元" in text
    assert not any(fragment in text for fragment in ["增长", "高于", "居首"])
    if preview:
        assert result["requires_full_summary"]
    else:
        assert result["partial_analysis"] and result["unbound_paragraphs"] == [1]


@pytest.mark.parametrize("preview", [True, False])
@pytest.mark.parametrize("reverse", [True, False])
def test_distinct_changes_display_their_own_metric(preview, reverse):
    from test_inquiry_report_claims import period_source

    source, _ = period_source({"较同期": {"total": "-40000", "乙项": "20000"}})
    codes = ["total较同期", "乙项较同期"]
    if reverse:
        codes.reverse()
    result = report(
        "".join("{{" + code + "|change}}" for code in codes) + "。",
        source=source, preview=preview, explicit_comparison_values=True,
        required_observations=[dict(TARGET, metric_code=c, org_codes=["O1"]) for c in codes],
    )
    text = result["preview_text"] if preview else result["report"]["summary"]
    assert text.index("存款余额") < text.index("减少4万元")
    assert text.index("乙项") < text.index("增加2万元")
    if not preview:
        assert not result["partial_analysis"]


@pytest.mark.parametrize("preview", [True, False])
def test_explicitly_requested_changes_survive_drill_focus(preview):
    from test_analysis_drill_narrative import monthly_note
    from test_inquiry_report_claims import nested_attribution
    from test_model_explanations import deliver as compose

    from ask_metric.application.analysis_report import RequiredObservation

    _, service, request = nested_attribution()
    request.summary = "。".join("{{" + ref + "|change}}" for ref in request.value_refs)
    request.preview = preview
    request.required_observations = [
        RequiredObservation(metric_code=code, org_codes=["O1"], dates=["2026-08-31"])
        for code in ["company-mom", "company-yoy"]
    ]
    result = compose(request, service, [] if preview else [monthly_note()])
    refs = {ref for item in (result if preview else result["report"])["body_evidence"]
            for ref in item["evidence_refs"]}
    assert {"company-mom:2026-08-31", "company-yoy:2026-08-31"} <= refs
    if not preview:
        # 辅助分项的判断不补足主问题的诊断，但已列两项不能被报告为缺数。
        assert "正文尚未覆盖" not in result["public_answer"]
        assert result["report"]["requirement_coverage"][0]["status"] == "facts_only"
        main = observation("总项变动。", "total-mom:2026-08-31", relation="lt", measure="change")
        corrected = compose(request, service, [monthly_note(), main])
        assert not corrected["partial_analysis"]
        assert corrected["report"]["requirement_coverage"][0]["status"] == "covered"


@pytest.mark.parametrize("preview", [True, False])
@pytest.mark.parametrize("header", ["期初|期末", "期末值|期初值"])
def test_calculated_period_columns_recover_their_verified_dates(header, preview):
    from test_inquiry_calculation import (
        AnalysisReportRequest,
        CalculationReference,
        calculate_analysis_results,
        compose_analysis_report,
        setup_comparison,
    )

    service, actor, request, _, _ = setup_comparison(
        unit="元", encoding=None, current="120", base="100",
    )
    receipt = calculate_analysis_results(service, actor, request, "table-difference")
    delta = next(item for item in receipt["evidence_items"] if item["name"] == "difference")
    current, base = delta["input_refs"]
    result = compose_analysis_report(service, actor, AnalysisReportRequest(
        run_refs=request.run_refs, preview=preview,
        calculation_refs=[CalculationReference(**receipt["calculation_ref"])],
        explicit_comparison_values=True,
        summary="|" + header + "|\n|---|---|\n|{{" + current + "}}|{{" + base + "}}|",
        interpretations=[] if preview else [observation(
            "两期相差{{" + delta["ref"] + "}}。", delta["ref"],
        )],
    ))
    text = result["preview_text"] if preview else result["report"]["summary"]
    header = next(line for line in text.splitlines() if line.startswith("|"))
    assert header.index("2026-08-31") < header.index("2026-07-31")


@pytest.mark.parametrize("advice", [
    "初步调查可分两步，第一步核对到期日。",
    "可核实客户在第二次续作时是否更换期限。",
    "可核实第三方渠道归集范围。",
])
def test_ordinal_in_a_proposed_step_is_not_an_issued_rank(advice):
    result = report(
        "{{total}}。", source=single_goal_receipt(None), explicit_comparison_values=True,
        required_observations=[dict(TARGET, org_codes=["O1"])],
        interpretations=[dict(observation(advice, "total"), purpose="follow_up")],
    )
    assert advice in result["public_answer"]
    assert not result["partial_analysis"]


@pytest.mark.parametrize("role", ["follow_up", "hypothesis"])
def test_unverified_leadership_in_the_premise_of_a_note(role):
    text = "建议核实全辖居首的原因。"
    result = report(
        "{{total}}。", source=single_goal_receipt(None), explicit_comparison_values=True,
        required_observations=[dict(TARGET, org_codes=["O1"])],
        interpretations=[dict(observation(text, "total"), purpose=role)],
    )
    assert text not in result["public_answer"]
    assert result["partial_analysis"]


def test_repair_identifies_the_faulty_quantity_without_discarding_verified_comparisons():
    result = deliver(peers(), BALANCES + "\n\n差额为400万元{{total|cite}}。", [
        observation("比较", "total", "second_total", relation="lt"),
    ])
    assert "低于" in result["public_answer"]
    assert result["unbound_paragraphs"] == [2]
    assert result["paragraph_feedback"] == {"2": [{"reason": "quantity", "input_refs": ["total"]}]}
    assert not result.get("missing_comparison_count")


@pytest.mark.parametrize("wrong", [None, 0, 1])
def test_trend_feedback_follows_the_time_axis_and_preserves_other_edges(wrong):
    from test_report_comparison_delivery import trend, trend_note

    source = trend()
    note = trend_note("逐段对照")
    expected = [
        {"input_refs": ["jun", "jul"], "relation": "lt"},
        {"input_refs": ["jul", "aug"], "relation": "gt"},
    ]
    if wrong is not None:
        note["comparisons"][wrong]["relation"] = expected[1 - wrong]["relation"]
    options = dict(
        source=source, explicit_comparison_values=True,
        required_observations=[dict(TARGET, org_codes=["O1"], dates=[], relation="trend")],
    )
    body = "{{jun}}、{{jul}}、{{aug}}。"
    result = report(body, interpretations=[] if wrong is None else [note], **options)
    assert result["comparison_repairs"] == (expected if wrong is None else [expected[wrong]])
    assert result["partial_analysis"]
    if wrong is not None:
        assert ("高于" if wrong == 0 else "低于") in result["public_answer"]
    corrected = report(body, interpretations=[{
        "evidence_refs": ["jun", "jul", "aug"], "comparisons": [
            dict(pair, measure="value") for pair in expected
        ],
    }], **options)
    assert not corrected["partial_analysis"]
    assert all(term in corrected["public_answer"] for term in ("低于", "高于"))


@pytest.mark.parametrize("preview", [True, False])
@pytest.mark.parametrize("column", ["说明", "机构", "指标"])
def test_a_single_value_table_only_binds_its_own_coordinates(preview, column):
    source = single_goal_receipt(None)
    label = {
        "说明": "本期居首", "机构": source["org_names"][0], "指标": "各项存款余额当日数",
    }[column]
    value = ("同比增长" if column == "机构" else "") + "{{total}}"
    body = f"|{column}|数值|\n|---|---|\n|{label}|{value}|"
    result = report(
        body, source=source, explicit_comparison_values=True, preview=preview,
        required_observations=[dict(TARGET, org_codes=["O1"])],
    )
    text = result["preview_text"] if preview else result["public_answer"]
    assert "本期居首" not in text and "同比增长" not in text
    assert "100万元" in text
    if column == "指标":
        assert "各项存款余额当日数" in text
        if not preview:
            assert not result["partial_analysis"]
    elif preview:
        assert result["requires_full_summary"]
    else:
        assert result["partial_analysis"]


@pytest.mark.parametrize("header", ["期末|期初", "2026-08-31|2026-07-31"])
@pytest.mark.parametrize("preview", [True, False])
def test_base_date_cannot_cover_a_current_calculation(header, preview):
    from ask_metric.core.errors import ApplicationError

    source = query_with_calculation()
    items = source["evidence_items"]
    current, base = ("{{" + next(a["ref"] for a in items if a.get("role") == role) + "}}"
                     for role in ("current", "base"))
    change = next(a["ref"] for a in items if a.get("name") == "difference")
    body = "|" + header + "|\n|---|---|\n|" + current + "|" + base + "|\n|"
    body += current + "|{{" + change + "|signed}}|"
    with pytest.raises(ApplicationError) as exc:
        report(body, source=source, preview=preview, explicit_comparison_values=True)
    assert exc.value.code == "ANALYSIS_REPORT_REFERENCE"


@pytest.mark.parametrize("preview", [True, False])
def test_same_day_columns_recover_organization_coordinates(preview):
    body = "|第一列|第二列|\n|---|---|\n|{{second_total}}|{{total}}|"
    result = deliver(peers(), body, order=False, preview=preview)
    text = result["preview_text"] if preview else result["report"]["summary"]
    header = next(line for line in text.splitlines() if line.startswith("|"))
    assert header.index("乙机构") < header.index("甲机构")


@pytest.mark.parametrize("day", ["2026-08-27", "2026年8月27日"])
@pytest.mark.parametrize("value", ["{{total}}", "100万元{{total|cite}}"])
def test_same_single_point_and_literal_retains_coverage(day, value):
    body = day + "各项存款余额当日数" + value + "。"
    result = report(
        body, source=single_goal_receipt(None), explicit_comparison_values=True,
        required_observations=[dict(TARGET, org_codes=["O1"])],
    )
    assert not result["partial_analysis"]
    assert "100万元" in result["public_answer"] and day in result["public_answer"]


@pytest.mark.parametrize("separator", ["。", "，同比", "\n\n"])
def test_separate_changes_keep_their_quantity_names(separator):
    from test_inquiry_report_claims import period_source

    source, _ = period_source({"较同期": {"total": "-40000", "乙项": "20000"}})
    body = "{{total较同期|change}}" + separator + "{{乙项较同期|change}}。"
    result = report(body, source=source, explicit_comparison_values=True)
    text = result["report"]["summary"]
    assert text.index("存款余额") < text.index("减少4万元")
    assert text.index("乙项") < text.index("增加2万元")


@pytest.mark.parametrize("preview", [True, False])
@pytest.mark.parametrize("known", ["first", "second"])
def test_partial_period_headers_use_all_verified_column_coordinates(preview, known):
    source = query_with_calculation()
    current, base = [
        next(a for a in source["evidence_items"] if a.get("role") == role)
        for role in ("current", "base")
    ]
    header = [current["date"], "期初"] if known == "first" else ["期末", base["date"]]
    body = "|" + "|".join(header) + "|\n|---|---|\n|"
    body += "{{" + current["ref"] + "}}|{{" + base["ref"] + "}}|"
    result = report(body, source=source, preview=preview, explicit_comparison_values=True)
    text = result["preview_text"] if preview else result["report"]["summary"]
    assert "|" + current["date"] + "|" + base["date"] + "|" in text


@pytest.mark.parametrize("preview", [True, False])
@pytest.mark.parametrize("known", ["first", "second", "neither"])
def test_verified_change_column_does_not_mask_distinct_period_headers(preview, known):
    source = query_with_calculation()
    items = source["evidence_items"]
    current, base = [
        next(a for a in items if a.get("role") == role) for role in ("current", "base")
    ]
    change = next(a["ref"] for a in items if a.get("name") == "difference")
    titles = [
        current["date"] if known == "first" else "期末",
        base["date"] if known == "second" else "期初",
    ]
    body = "|" + "|".join(titles) + "|变动额|\n|---|---|---|\n|"
    body += "{{" + current["ref"] + "}}|{{" + base["ref"] + "}}|{{" + change + "|signed}}|"
    result = report(body, source=source, preview=preview, explicit_comparison_values=True)
    text = result["preview_text"] if preview else result["report"]["summary"]
    assert "|" + current["date"] + "|" + base["date"] + "|变动额|" in text


@pytest.mark.parametrize("extra", [None, "personal", "total_mom"])
@pytest.mark.parametrize("separator", ["\n", "\n\n"])
@pytest.mark.parametrize("table", [False, True])
def test_single_point_report_title_is_not_an_unbound_paragraph(extra, separator, table):
    body = "|指标|数值|\n|---|---|\n|各项存款余额当日数|{{total}}|" if table else "{{total}}。"
    options = dict(
        source=single_goal_receipt(extra), explicit_comparison_values=True,
        required_observations=[dict(TARGET, org_codes=["O1"])],
        presentation={"document_kind": "report"},
    )
    draft = "# 存款分析报告" + separator + body
    result = report(draft, **options)
    assert not result["partial_analysis"] and not result.get("unbound_paragraphs")
    title = result["report"]["presentation"]["document_title"]
    assert "存款余额" in title
    assert report(draft, preview=True, **options)["preview_text"].startswith("# " + title)
    unsafe = "# 本期领先其他机构" + separator + body
    assert "领先" not in report(unsafe, **options)["public_answer"]
    corrected = report(draft + "\n\n不实差额80万元。", **options)
    assert corrected["unbound_paragraphs"] == [3 if separator == "\n\n" else 2]


@pytest.mark.parametrize("position", [0, 1, 2])
@pytest.mark.parametrize("report_mode", [False, True])
def test_invalid_calculation_does_not_renumber_unrelated_quantity(position, report_mode):
    source = query_with_calculation()
    good, bad = (a for a in source["evidence_items"] if a.get("name") == "difference")
    current = next(a["ref"] for a in source["evidence_items"] if a.get("role") == "current")
    bad.pop("calculation_id")
    parts = [
        "{{" + good["ref"] + "|signed}}。",
        "{{" + current + "}}，相差580万元。",
    ]
    number = int(report_mode) + 2 + int(position < 2)
    parts.insert(position, "{{" + bad["ref"] + "|signed}}。")
    if report_mode:
        parts.insert(0, "# 指标分析报告")
    result = report(
        "\n\n".join(parts), source=source, explicit_comparison_values=True,
        presentation={"document_kind": "report"} if report_mode else None,
    )
    rejected = position + 1 + int(report_mode)
    assert result["partial_analysis"]
    assert result["unbound_paragraphs"] == sorted([rejected, number])
    assert result["paragraph_feedback"][str(rejected)][0]["reason"] == "invalid_calculation"
    assert result["paragraph_feedback"][str(number)][0]["reason"] == "quantity"
    assert "580万元" not in result["public_answer"]
    assert bad["ref"] not in {a["ref"] for a in result["evidence_items"]}


def single_value_case(income=False, extra=None):
    source = single_goal_receipt(extra)
    name, code = ("线上服务收入", "income") if income else ("各项存款余额", "total")
    source["metric_descriptors"][0].update(
        code=code, binding_ref=code, source_metric_code=code, source_amount_base_code=code,
        name=name + "当日数", base_name=name,
    )
    source["evidence_items"][0].update(metric_code=code, metric_name=name + "当日数", ref=code)
    source["plan"]["steps"][0]["metric_refs"][0] = code
    options = dict(
        source=source, explicit_comparison_values=True,
        required_observations=[dict(TARGET, metric_code=code, org_codes=["O1"])],
    )
    return options, name, "{{" + code + "}}"


@pytest.mark.parametrize("income", [False, True])
@pytest.mark.parametrize("form", [
    "{name}为{value}。", "{name}是{value}。", "本行的{name}为{value}。",
    "您问的{short}是{value}。", "本次查到的{name}为{value}。",
    "本次查询的{name}：**{value}**。", "您指定的{name} = {value}。",
])
def test_single_value_wording_needs_no_correction(income, form):
    options, name, value = single_value_case(income)
    body = form.format(name=name, short=name[2:], value=value)
    preview = report(body, preview=True, **options)
    final = report(body, **options)
    assert not preview.get("requires_full_summary")
    assert not final.get("unbound_paragraphs") and not final["partial_analysis"]
    assert final["report"]["requirement_coverage"][0]["status"] == "covered"
    assert preview["preview_text"] == final["report"]["summary"]
    assert name in preview["preview_text"] and "100万元" in preview["preview_text"]
    if form.startswith("{name}"):
        assert preview["preview_text"] == body.replace(value, "100万元")
    for mark in ["是", "为", "**", "：", "="]:
        if mark in body:
            assert mark in preview["preview_text"]


@pytest.mark.parametrize("income", [True, False])
@pytest.mark.parametrize("form,bad", [
    ("{name}是{value}，全辖第一。", "全辖第一"),
    ("{name}为{value}。同业排名居首。", "居首"),
    ("被误指的乙机构的{name}是{value}。", "乙机构"),
    ("本期排名领先的{name}为{value}。", "排名领先"),
    ("列全省第十二名的{name}是{value}。", "第十二名"),
    ("{name}是{value}，归属于其他机构。", "其他机构"),
    ("低于前期的{name}是{value}。", "低于"),
])
def test_single_value_never_attests_extra_scope_or_order(income, form, bad):
    options, name, value = single_value_case(income)
    body = form.format(name=name, value=value)
    preview = report(body, preview=True, **options)
    final = report(body, **options)
    for text in [preview["preview_text"], final["public_answer"]]:
        assert bad not in text and "100万元" in text
    if body.index(bad) > body.index(value):
        assert final["partial_analysis"] and preview["requires_full_summary"]


@pytest.mark.parametrize("income", [True, False])
@pytest.mark.parametrize("variant", ["date", "org", "unit", "metric"])
@pytest.mark.parametrize("preview", [True, False])
def test_another_coordinate_cannot_use_an_ordinary_value(income, variant, preview):
    from ask_metric.core.errors import ApplicationError

    options, name, value = single_value_case(income, "personal")
    source = options["source"]
    source["org_codes"].append("O2")
    source["org_names"].append("第二机构")
    body = {
        "date": "2026年8月26日" + name + "是" + value,
        "org": "刚查到第二机构的" + name + "是" + value,
        "metric": "本次查到的个人存款余额为" + value,
        "unit": name + "是" + value + "亿元",
    }[variant] + "。"
    with pytest.raises(ApplicationError) as exc:
        report(body, preview=preview, **options)
    assert exc.value.code == (
        "ANALYSIS_REPORT_FORMAT" if variant == "unit" else "ANALYSIS_REPORT_REFERENCE"
    )


@pytest.mark.parametrize("income", [True, False])
@pytest.mark.parametrize("markup", ["**", "__"])
@pytest.mark.parametrize("unit", ["万元", ""])
def test_single_point_label_preserves_amount_markup(income, markup, unit):
    options, name, value = single_value_case(income)
    body = f"{name}是{markup}{value}{markup}{unit}。"
    control = report(body, **options)["report"]["summary"]
    assert control.count(markup) == 2 and control.count("万元") == 1
    body = "本次查到的" + body
    assert report(body, preview=True, **options)["preview_text"] == control
    assert report(body, **options)["report"]["summary"] == control


@pytest.mark.parametrize("prefix", [
    "您问的甲机构的", "刚查到的2026年8月27日甲机构的", "您问的2026-08-27",
])
@pytest.mark.parametrize("cite", [False, True])
def test_single_point_label_retains_authorized_scope_in_a_larger_receipt(prefix, cite):
    options = dict(
        source=peers(), explicit_comparison_values=True,
        required_observations=[dict(TARGET, org_codes=["O1"])],
    )
    value = "100万元{{total|cite}}" if cite else "**{{total}}**万元"
    body = prefix + "各项存款余额是" + value + "。"
    preview = report(body, preview=True, **options)
    final = report(body, **options)
    text = final["report"]["summary"]
    # 回执还含其他机构和日期，仍须等全文。等待不会让有效的正文变成部分交付。
    assert preview.get("requires_full_summary") and not final["partial_analysis"]
    assert preview["preview_text"] == text and "甲机构" in text and "乙机构" not in text
    assert "2026-08-27" in text or "2026年8月27日" in text
    assert text.count("100万元") == 1 and text.count("**") == (0 if cite else 2)


@pytest.mark.parametrize("income", [True, False])
@pytest.mark.parametrize("tail", ["。", "，全辖第一。"])
def test_focused_value_reuse_has_no_inherited_target_or_unchecked_claim(income, tail):
    from contextlib import nullcontext
    from copy import deepcopy
    from types import SimpleNamespace

    from ask_metric.application.analysis_report import (
        AnalysisReportRequest,
        compose_analysis_report,
    )
    from ask_metric.core.errors import ApplicationError

    options, name, value = single_value_case(income)
    source = options["source"]
    ref = source["evidence_items"][0]["ref"]
    runs = [source["run_ref"]]
    reads = []

    def read(actor, run):
        reads.append(run)
        if len(reads) > 2:
            raise ApplicationError("FORBIDDEN", "无权访问", status_code=403)
        return deepcopy(source)

    service = SimpleNamespace(
        authorized_evidence=read,
        semantics=lambda *_args, **_kw: SimpleNamespace(
            resolve=lambda _ref: None, source_bases={},
            items={ref: SimpleNamespace(name=source["metric_descriptors"][0]["name"])},
        ),
        tasks=SimpleNamespace(uow_factory=lambda: nullcontext(SimpleNamespace(
            organization_catalog=SimpleNamespace(list_enabled=lambda: []),
        ))),
    )
    request = AnalysisReportRequest(
        run_refs=runs, context_run_refs=runs, focus_refs=[ref],
        summary="您问的" + name[2:] + "是" + value + tail, explicit_comparison_values=True,
    )
    actor = object()
    preview = compose_analysis_report(service, actor, request.model_copy(update={"preview": True}))
    final = compose_analysis_report(service, actor, request)
    assert not request.required_observations
    assert "全辖第一" not in preview["preview_text"] + final["public_answer"]
    if tail == "。":
        assert final["report"]["requirement_coverage"][0]["status"] == "covered"
        assert not preview.get("requires_full_summary") and not final["partial_analysis"]
        assert preview["preview_text"] == final["report"]["summary"]
        assert name in preview["preview_text"] and "100万元" in preview["preview_text"]
    else:
        assert preview.get("requires_full_summary") and final["partial_analysis"]
    with pytest.raises(ApplicationError) as revoked:
        compose_analysis_report(service, actor, request)
    assert revoked.value.status_code == 403 and reads == runs * 3


@pytest.mark.parametrize("body", [
    "各项存款余额为{{total}}。", "各项存款余额是{{total}}。", "余额{{total}}。",
    "甲机构的各项存款余额是{{total}}。", "截至2026年8月27日，余额为{{total}}。",
    "各项存款余额是100万元{{total|cite}}。", "**{{total}}**万元。", "{{total}}。",
])
def test_single_point_label_direct_value_cannot_leave_scope_ambiguous(body):
    options = dict(
        source=peers(), explicit_comparison_values=True,
        required_observations=[dict(TARGET, org_codes=["O1"])],
    )
    preview = report(body, preview=True, **options)
    final = report(body, **options)
    text = final["report"]["summary"]
    assert preview.get("requires_full_summary") and not final["partial_analysis"]
    assert preview["preview_text"] == text and text.count("甲机构") == 1 and "乙机构" not in text
    assert text.count("2026-08-27") + text.count("2026年8月27日") == 1
    assert text.count("100万元") == 1 and text.count("**") == body.count("**")


@pytest.mark.parametrize("multiple", [False, True])
@pytest.mark.parametrize("markup", ["**", "__"])
@pytest.mark.parametrize("form", [
    "{m}您问的各项存款余额是{{{{total}}}}{m}。",
    "您问的{m}各项存款余额是{{{{total}}}}{m}。",
    "您问的{m}各项存款余额{m}是{{{{total}}}}。",
    "{m}{org}的各项存款余额是{{{{total}}}}{m}。",
])
def test_single_point_label_emphasis_does_not_hide_the_scope_or_break_the_value(
    multiple, markup, form,
):
    source = peers() if multiple else single_goal_receipt(None)
    org = source["org_names"][0]
    options = dict(
        source=source, explicit_comparison_values=True,
        required_observations=[dict(TARGET, org_codes=["O1"])],
    )
    body = form.format(m=markup, org=org)
    preview = report(body, preview=True, **options)
    final = report(body, **options)
    text = final["report"]["summary"]
    assert preview["preview_text"] == text and not final["partial_analysis"]
    assert text.count(markup) == 2 and text.count("100万元") == 1
    if multiple:
        assert text.count(org) == 1 and text.count("2026-08-27") == 1


@pytest.mark.parametrize("income", [False, True])
@pytest.mark.parametrize("suffix", ["", "当日数"])
@pytest.mark.parametrize("direction", [False, True])
def test_single_point_label_can_touch_the_reference_but_cannot_sign_a_direction(
    income, suffix, direction,
):
    options, name, value = single_value_case(income)
    prefix = "本次查到的" + name + suffix
    body = prefix + ("高于" if direction else "") + value + "。"
    preview = report(body, preview=True, **options)
    final = report(body, **options)
    assert bool(preview.get("requires_full_summary")) == direction
    assert final["partial_analysis"] == direction
    assert "高于" not in preview["preview_text"] + final["public_answer"]
    if not direction:
        assert name + suffix in preview["preview_text"]
        assert preview["preview_text"] == final["report"]["summary"]
    assert "100万元" in final["public_answer"]


@pytest.mark.parametrize("extra", [None, "personal", "total_mom", "peers"])
@pytest.mark.parametrize("body", [
    "各项存款余额高于{{total}}。", "本次查询的各项存款余额低于{{total}}。",
    "各项存款余额是{{total}}。全辖居首。",
])
def test_single_point_label_unbound_claim_keeps_its_status_when_other_facts_are_available(
    extra, body,
):
    options = dict(
        source=peers() if extra == "peers" else single_goal_receipt(extra),
        explicit_comparison_values=True,
        required_observations=[dict(TARGET, org_codes=["O1"])],
    )
    preview = report(body, preview=True, **options)
    final = report(body, **options)
    assert preview.get("requires_full_summary")
    for text in [preview["preview_text"], final["public_answer"]]:
        assert "100万元" in text and not any(word in text for word in ["高于", "低于", "居首"])
    assert final["partial_analysis"] and final["unbound_paragraphs"] == [1]
    assert final["report"]["requirement_coverage"][0]["status"] != "covered"


def point_with_notes(options, body, notes, *, recovery=False, preview=False, history=False):
    from contextlib import nullcontext
    from copy import deepcopy
    from types import SimpleNamespace

    from ask_metric.application.analysis_report import (
        AnalysisReportRequest,
        compose_analysis_report,
    )

    if not (recovery or history):
        return report(body, interpretations=notes, preview=preview, **options)
    source = options["source"]
    service = SimpleNamespace(
        authorized_evidence=lambda *_: deepcopy(source),
        semantics=lambda *_args, **_kw: SimpleNamespace(
            resolve=lambda _ref: None, source_bases={},
            items={
                m["code"]: SimpleNamespace(name=m["name"]) for m in source["metric_descriptors"]
            },
        ),
        tasks=SimpleNamespace(uow_factory=lambda: nullcontext(SimpleNamespace(
            organization_catalog=SimpleNamespace(list_enabled=lambda: []),
        ))),
    )
    request = AnalysisReportRequest(
        run_refs=[source["run_ref"]], summary=body, sections=[], interpretations=notes,
        focus_refs=[source["evidence_items"][0]["ref"]], fallback=recovery,
        context_run_refs=[source["run_ref"]] if history else [],
        preserve_valid_conclusions=recovery, explicit_comparison_values=True,
        required_observations=[] if history else options["required_observations"],
    )
    return compose_analysis_report(service, object(), request)


@pytest.mark.parametrize("income", [False, True])
@pytest.mark.parametrize("recovery", [False, True])
@pytest.mark.parametrize("form", [
    "本行的{name}为{value}。", "您问的{short}是{value}。", "本次查到的{name}为{value}。",
])
def test_single_value_advice_does_not_change_a_verified_value(income, recovery, form):
    options, name, value = single_value_case(income)
    body = form.format(name=name, short=name[2:], value=value)
    ref = value[2:-2]
    advice = dict(observation("可核对合同续期规则。", ref), purpose="follow_up")
    preview = report(body, preview=True, **options)
    with_note = point_with_notes(options, body, [advice], preview=True)
    assert not with_note.get("requires_full_summary")
    assert preview["preview_text"] == with_note["preview_text"]
    result = point_with_notes(options, body, [advice], recovery=recovery)
    assert not result.get("unbound_paragraphs")
    assert result["report"]["requirement_coverage"][0]["status"] == "covered"
    assert result["partial_analysis"] and advice["text"] not in result["public_answer"]
    assert result["interpretation_issues"] == {"1": "unverified"}
    assert any("解读" in gap and gap in result["public_answer"] for gap in result["gaps"])
    assert preview["preview_text"] in result["report"]["summary"].split("\n\n")


@pytest.mark.parametrize("recovery", [False, True])
@pytest.mark.parametrize("error", ["comparison", "reference", "number"])
@pytest.mark.parametrize("reverse", [False, True])
def test_invalid_note_only_affects_its_own_evidence(recovery, error, reverse):
    options, name, value = single_value_case(True)
    body = "本行的" + name + "为" + value + "。"
    advice = dict(observation("可对照服务清单核对收费范围。", "income"), purpose="follow_up")
    bad = {
        "number": dict(observation("另有二十笔，请核实。", "income"), purpose="follow_up"),
        "reference": dict(observation("请核对另一类收费。", "missing"), purpose="follow_up"),
        "comparison": observation("该项更低。", "income", relation="lt"),
    }[error]
    notes = [bad, advice] if reverse else [advice, bad]
    result = point_with_notes(options, body, notes, recovery=recovery)
    index = 1 if reverse else 2
    assert not result.get("unbound_paragraphs")
    assert result["interpretation_issues"] == {str(index): error, str(3 - index): "unverified"}
    assert result["partial_analysis"] and bad["text"] not in result["public_answer"]
    assert advice["text"] not in result["public_answer"]
    assert result["report"]["requirement_coverage"][0]["status"] == "covered"
    assert report(body, preview=True, **options)["preview_text"] in result["report"]["summary"]


@pytest.mark.parametrize("recovery", [False, True])
@pytest.mark.parametrize("text", [
    "核实排名居首的原因。", "请核对位居全省第一的原因。", "建议核实排名第十二位的原因。",
])
def test_point_note_premise_needs_its_own_evidence(recovery, text):
    options, name, value = single_value_case()
    body = "本行的" + name + "为" + value + "。"
    note = dict(observation(text, "total"), purpose="follow_up")
    result = point_with_notes(options, body, [note], recovery=recovery)
    assert not result.get("unbound_paragraphs")
    assert result["report"]["requirement_coverage"][0]["status"] == "covered"
    assert result["partial_analysis"] and text not in result["public_answer"]
    assert result["invalid_interpretations"] == [1]


@pytest.mark.parametrize("anchor", ["parent", "parent-a"])
@pytest.mark.parametrize("reverse", [False, True])
@pytest.mark.parametrize("variant", ["ok", "stale", "forged", "retired", "unrelated"])
def test_spare_followup_depends_on_current_direct_binding(anchor, reverse, variant):
    from test_analysis_report_sources import setup_report_sources

    from ask_metric.application.analysis_report import (
        AnalysisReportRequest,
        compose_analysis_report,
    )

    source, semantics = issued_drill(anchor)
    ref = source["evidence_items"][0]["ref"]
    sources, service, _ = setup_report_sources(1, "final")
    sources["run-1"] = source
    service.semantics = lambda *_args, **_kwargs: semantics
    left, right = ("left", "right") if anchor == "parent" else ("left-a", "right-a")
    original = {c: semantics.items[c].name for c in [left, right]}
    assert original[left] != original[right]
    offered = {item["code"]: item for item in source["followup_metrics"]}
    assert offered.keys() >= original.keys()
    assert {row["metric_code"] for row in source["rows"]} == {anchor}
    if anchor == "parent":
        assert offered[left]["navigation_parent_code"] == anchor
        assert offered[right]["navigation_parent_code"] == anchor
        assert not offered.keys() & {"left-a", "right-a", "extra"}
    if variant == "stale":
        semantics.items[left] = semantics.items[left].model_copy(update={"name": "已更新"})
    if variant == "forged":
        offered[left]["binding_ref"] = offered[right]["binding_ref"]
    if variant == "retired":
        semantics.extensions["relations"] = []
    if variant == "unrelated":
        left = "extra"
        foreign = semantics.descriptor(left)
        source["followup_metrics"].append({
            **foreign, "binding_ref": semantics.binding(foreign, left),
            "navigation_parent_code": anchor,
        })
    expected = list(original.values()) if variant == "ok" else (
        [] if variant == "retired" else [original[right]]
    )
    codes = [right, left] if reverse else [left, right]
    note = {"purpose": "follow_up", "evidence_refs": [ref], "followup_codes": codes}
    summary = "{{" + ref + ("|change" if anchor == "parent-a" else "") + "}}。"
    result = compose_analysis_report(service, object(), AnalysisReportRequest(
        run_refs=["run-1"], summary=summary, interpretations=[note],
        explicit_comparison_values=True,
    ))
    answer = result["public_answer"]
    assert [name for name in original.values() if name in answer] == expected
    if len(expected) == 2:
        assert answer.index(original[codes[0]]) < answer.index(original[codes[1]])
    assert result["partial_analysis"] == (variant != "ok")
    assert result.get("invalid_interpretations", []) == ([] if variant == "ok" else [1])
    positions = [pos for pos, code in enumerate(codes, 1) if code == left or variant == "retired"]
    assert result.get("followup_feedback") == (None if variant == "ok" else {"1": positions})
    assert result["row_count"] == 1 and result["rows"][0]["metric_code"] == anchor
    assert [fact["ref"] for fact in result["evidence_items"]] == [ref]
    assert "已更新" not in answer


def test_direct_followups_do_not_expand_beyond_the_anchor_or_replace_formal_comparisons():
    from test_metric_comparison_bindings import drill_catalog

    semantics = drill_catalog()
    anchor = semantics.descriptor("parent")
    child = semantics.descriptor("left")
    assert semantics.child_value_candidates([child], set(), 8) == []
    assert semantics.child_value_candidates([anchor], set(), 1) == []
    result = semantics.child_value_candidates([anchor], {"left"}, 1)
    assert [r["code"] for r in result] == ["right"]
    assert semantics.child_value_candidates([semantics.descriptor("parent-a")], set(), 8) == []
    assert drill_catalog(status="retired").child_value_candidates([anchor], set(), 8) == []
    assert drill_catalog(kind="ratio").child_value_candidates([anchor], set(), 8) == []
    source, _ = issued_drill("parent")
    assert {item["code"] for item in source["followup_metrics"]} == {
        "left", "right", "parent-a", "parent-b",
    }


@pytest.mark.parametrize("variant", ["changed", "conflict", "missing", "incompatible"])
def test_direct_followups_recheck_same_parent_and_keep_independent_items(variant):
    source, semantics = issued_drill("parent")
    offered = source["followup_metrics"]
    child = next(item for item in offered if item["code"] == "left")
    if variant == "conflict":
        offered.insert(0, dict(child, navigation_parent_code="extra"))
    elif variant == "changed":
        child["navigation_parent_code"] = "extra"
    elif variant == "incompatible":
        child["comparison_parent_code"] = "parent-a"
    else:
        del child["navigation_parent_code"]
    current = semantics.current_followups([semantics.descriptor("parent")], offered)
    assert {item["code"] for item in current} == {"parent-a", "parent-b", "right"}


def test_formal_dependency_change_requires_current_parent_binding():
    from test_metric_comparison_bindings import drill_catalog

    from ask_metric.core.errors import ApplicationError

    semantics = drill_catalog()
    parent = semantics.descriptor("parent")
    ref = semantics.binding(parent, "parent")
    semantics.extensions["relations"] = []
    with pytest.raises(ApplicationError) as exc:
        semantics.resolve(ref)
    assert exc.value.code == "ANALYSIS_METADATA_CHANGED" and exc.value.status_code == 409


@pytest.mark.parametrize("anchor", ["parent", "parent-a"])
@pytest.mark.parametrize("variant", ["removed", "other_parent", "basis"])
def test_recheck_does_not_reallocate_siblings_or_parent(anchor, variant):
    from test_metric_comparison_bindings import drill_catalog

    semantics = drill_catalog(status="draft")
    parent = semantics.descriptor(anchor)
    suffix = "-a" if anchor == "parent-a" else ""
    # 另一个父项没有有效值，因此签发时不能替代本次核查依据。
    other = semantics.descriptor("extra" + suffix)
    semantics.extensions["relations"].insert(0, {
        **semantics.extensions["relations"][0], "id": "extra", "parent": "extra",
    })
    issue = (semantics.child_value_candidates if not suffix
             else semantics.child_comparison_candidates)
    offered = issue([parent], set(), 8)
    assert {item["code"] for item in offered} == {"left" + suffix, "right" + suffix}
    anchors = [other, parent] if variant == "other_parent" else [parent]
    left = "left" + suffix
    if variant == "removed":
        del semantics.items[left]
    elif variant == "basis":
        semantics.items[left] = semantics.items[left].model_copy(update={"value_basis": "已变更"})
    expected = {left, "right" + suffix} if variant == "other_parent" else {"right" + suffix}
    for order in (anchors, anchors[::-1]):
        hints = semantics.current_followups(order, offered)
        assert {row["code"] for row in hints} == expected
        assert all(row.get("comparison_parent_code", row.get("navigation_parent_code")) == anchor
                   for row in hints)


@pytest.mark.parametrize("extra", [None, "personal", "total_mom"])
@pytest.mark.parametrize("purpose", ["hypothesis", "follow_up", "observation"])
@pytest.mark.parametrize("recovery", [False, True])
def test_unverified_interpretation_cannot_extend_a_single_value(extra, purpose, recovery):
    options, name, value = single_value_case(extra=extra)
    body = "本行的" + name + "为" + value + "。"
    preview = report(body, preview=True, **options)
    for text in ["可核对合同续期规则。", "可核对排名居首原因。", "乙行的余额更高。"]:
        note = dict(observation(text, "total"), purpose=purpose)
        result = point_with_notes(options, body, [note], recovery=recovery)
        assert not result.get("unbound_paragraphs")
        assert result["report"]["requirement_coverage"][0]["status"] == "covered"
        assert result["partial_analysis"] and text not in result["public_answer"]
        assert result["interpretation_issues"] == {"1": "unverified"}
        assert preview["preview_text"] in result["report"]["summary"]
        assert any("解读" in gap and gap in result["public_answer"] for gap in result["gaps"])


@pytest.mark.parametrize("recovery", [True, False])
@pytest.mark.parametrize("bad", ["reference", "comparison", "number", "unverified"])
def test_verified_action_unaffected_by_other_interpretations(recovery, bad):
    from test_analysis_report_sources import setup_report_sources

    from ask_metric.application.analysis_report import (
        AnalysisReportRequest,
        compose_analysis_report,
    )

    source, semantics = issued_drill("parent")
    ref = source["evidence_items"][0]["ref"]
    sources, service, _ = setup_report_sources(1, "final")
    sources["run-1"] = source
    service.semantics = lambda *_args, **_kwargs: semantics
    invalid = {
        "number": dict(observation("另有二十笔，请核实。", ref), purpose="follow_up"),
        "reference": dict(observation("核查依据。", "missing"), purpose="follow_up"),
        "comparison": observation("该项更低。", ref, relation="lt"),
        "unverified": dict(observation("核实全辖居首的原因。", ref), purpose="follow_up"),
    }[bad]
    advice = {"purpose": "follow_up", "evidence_refs": [ref], "followup_codes": ["left"]}
    payload = AnalysisReportRequest(
        run_refs=["run-1"], summary="本次查到的" + semantics.items["parent"].name
        + "为{{" + ref + "}}。", explicit_comparison_values=True,
        required_observations=[dict(metric_code="parent", org_codes=["A"], dates=["2026-10-26"])],
        focus_refs=[ref] if recovery else [], fallback=recovery,
        preserve_valid_conclusions=recovery,
    )
    control = compose_analysis_report(service, object(), payload)
    assert not control["partial_analysis"]
    result = compose_analysis_report(service, object(), AnalysisReportRequest.model_validate({
        **payload.model_dump(), "interpretations": [advice, invalid],
    }))
    assert result["partial_analysis"] and not result.get("unbound_paragraphs")
    assert result["interpretation_issues"] == {"2": bad}
    assert semantics.items["left"].name in result["public_answer"]
    assert invalid["text"] not in result["public_answer"]
    assert control["report"]["summary"] in result["report"]["summary"]


@pytest.mark.parametrize("recovery", [False, True])
@pytest.mark.parametrize("extra", [None, "total_mom"])
def test_unsupported_tail_cannot_borrow_a_value_or_rejected_comparison(recovery, extra):
    options, name, value = single_value_case(extra=extra)
    body = "您问的" + name + "是" + value + "。"
    invalid = observation("该项更低。", "total", relation="lt")
    for tail in ["高居全省首位", "低于乙行", "远超上年同期"]:
        note = observation(value + "，" + tail + "。", "total")
        result = point_with_notes(options, body, [note, invalid], recovery=recovery)
        assert not result.get("unbound_paragraphs")
        assert result["interpretation_issues"] == {"1": "unverified", "2": "comparison"}
        assert result["partial_analysis"] and tail not in result["public_answer"]
        assert result["report"]["requirement_coverage"][0]["status"] == "covered"


@pytest.mark.parametrize("variant", ["full", "subset", "changed", "unoffered"])
def test_navigation_on_history_refresh_keeps_only_initial_and_current_options(variant):
    from copy import deepcopy

    from test_analysis_history_metadata import history_service

    from ask_metric.api.routes.analysis import read_analysis_evidence

    service, actor, state, before, current = history_service()
    # 比例的来源编码须刷新，另一项原值的候选只能沿用原签发版本。
    for semantics in [before, current]:
        metric = semantics.items["balance"].model_copy(update={"value_basis": "当日数"})
        semantics.items["balance"] = metric
        semantics.items["child"] = metric.model_copy(update={"code": "child", "name": "分项"})
        semantics.extensions["relations"] = [{
            "parent": "balance", "children": ["child"], "status": "draft",
            "kind": "classification", "source": "经营指标业务下钻关系", "id": "link",
        }]
    source = state["result"]
    old = source["metric_descriptors"][0]["binding_ref"]
    parent = before.descriptor("balance")
    binding = before.binding(parent, "balance")
    source["metric_descriptors"][0] = before.resolve(binding)
    for step in state["request"]["plan"]["steps"]:
        step["metric_refs"] = [binding if r == old else r for r in step["metric_refs"]]
    state["completed_steps"]["s1"]["facts"][0]["binding_ref"] = binding
    source["followup_metrics"] = before.child_value_candidates([parent], set(), 8)
    if variant == "unoffered":
        source["followup_metrics"] = []
    if variant == "changed":
        current.items["child"] = current.items["child"].model_copy(update={"name": "新版本"})
    if variant == "subset":
        scoped = deepcopy(current)
        del scoped.items["child"]
        service.semantics.side_effect = lambda *_a, **k: scoped if "metric_codes" in k else current
    original = deepcopy(state)
    result = read_analysis_evidence(source["run_ref"], source["conversation_id"], actor, service)
    assert result["metric_descriptors"][1]["value_encoding"] == "ratio"
    expected = ["child"] if variant in {"full", "subset"} else []
    assert [item["code"] for item in result["followup_metrics"]] == expected
    assert state == original


@pytest.mark.parametrize("history", [True, False])
@pytest.mark.parametrize("recovery", [True, False])
@pytest.mark.parametrize("variant", [
    "sign", "value", "reverse", "wrong_parent", "conflict", "date", "unused", "unrelated",
])
def test_signed_change_note_has_the_same_parent_in_all_views(history, recovery, variant):
    extra = "personal" if variant == "unrelated" else "total_mom"
    options, name, value = single_value_case(extra=extra)
    source = options["source"]
    metric = source["metric_descriptors"][1]
    if variant == "wrong_parent":
        metric["source_amount_base_code"] = "unrelated"
    if variant == "conflict":
        metric["base_metric_code"] = "unrelated"
    if variant == "date":
        source["evidence_items"][1]["date"] = "2026-08-26"
        source["actual_dates"].append("2026-08-26")
    sign = observation("方向", extra, relation="lt" if variant == "reverse" else "gt",
                       measure="change")
    if variant in {"value", "unrelated"}:
        sign = observation("{{" + extra + "|signed}}。", extra)
    bad = dict(observation("核对居首的原因。", "total"), purpose="follow_up")
    notes = [sign, bad] if variant != "unused" else [bad]
    body = "您问的" + name + "是" + value + "。"
    result = point_with_notes(options, body, notes, recovery=recovery, history=history)
    assert not result.get("unbound_paragraphs") and result["partial_analysis"]
    assert bad["text"] not in result["public_answer"] and "100万元" in result["public_answer"]
    assert result["interpretation_issues"][str(len(notes))] == "unverified"
    delivered = [item for item in result["report"]["body_evidence"]
                 if item.get("interpretation_index") == 1]
    if variant in {"sign", "value"}:
        assert result["interpretation_issues"] == {"2": "unverified"}
        assert delivered and delivered[0]["evidence_refs"] == [extra]
        assert "3万元" in result["public_answer"]
        if variant == "sign":
            assert "为正" in result["public_answer"]
    else:
        assert not delivered
        if variant == "reverse":
            assert result["interpretation_issues"]["1"] == "comparison"
        if history or recovery:
            assert extra not in {atom["ref"] for atom in result["evidence_items"]}


@pytest.mark.parametrize("history", [True, False])
@pytest.mark.parametrize("recovery", [True, False])
@pytest.mark.parametrize("purpose", ["hypothesis", "observation", "follow_up"])
def test_unused_signed_change_is_neither_missing_nor_evidence_for_an_assumption(
    history, recovery, purpose,
):
    options, name, value = single_value_case(extra="total_mom")
    body = "本行的" + name + "为" + value + "。"
    note = dict(observation("核对全省领先的原因。", "total_mom"), purpose=purpose)
    result = point_with_notes(options, body, [note], recovery=recovery, history=history)
    assert result["interpretation_issues"] == {"1": "unverified"}
    assert not result.get("unbound_paragraphs") and result["partial_analysis"]
    assert note["text"] not in result["public_answer"]
    if history or recovery:
        assert [a["ref"] for a in result["evidence_items"]] == ["total"]


@pytest.mark.parametrize("recovery", [True, False])
@pytest.mark.parametrize("complete", [True, False])
def test_recover_only_verified_difference_with_visible_inputs(recovery, complete):
    from test_inquiry_calculation import (
        AnalysisReportRequest,
        CalculationReference,
        calculate_analysis_results,
        compose_analysis_report,
        setup_comparison,
    )

    service, actor, req, _, _ = setup_comparison(
        unit="元", encoding=None, current="120", base="100",
    )
    receipt = calculate_analysis_results(service, actor, req, "difference")
    delta = next(item for item in receipt["evidence_items"] if item["name"] == "difference")
    left, right = delta["input_refs"]
    body = "|期末|期初|\n|---|---|\n|{{" + left + "}}|{{" + right
    body += "}}|" if complete else "|cite}}|"
    result = compose_analysis_report(service, actor, AnalysisReportRequest(
        run_refs=req.run_refs, summary=body, explicit_comparison_values=True,
        calculation_refs=[CalculationReference(**receipt["calculation_ref"])],
        fallback=recovery, preserve_valid_conclusions=recovery,
        focus_refs=[delta["ref"]] if recovery else [],
        interpretations=[observation("两期相差{{" + delta["ref"] + "}}。", delta["ref"]),
                         observation("可核对本期领先的原因。", left)],
    ))
    assert result["partial_analysis"] and "领先" not in result["public_answer"]
    assert result["interpretation_issues"]["2"] == "unverified"
    assert ("小于0.01万元" in result["public_answer"]) == complete
    if complete:
        assert result["report"]["body_evidence"][0]["evidence_refs"] == [delta["ref"]]
    else:
        assert result["interpretation_issues"]["1"] == "reference"


@pytest.mark.parametrize("diagnostic", [True, False])
@pytest.mark.parametrize("extra", [None, "personal", "total_mom"])
def test_optional_suggestion_does_not_change_data_status_or_answer_an_explicit_why(
    diagnostic, extra,
):
    options, name, value = single_value_case(extra=extra)
    body = "本行的" + name + "为" + value + "。"
    note = dict(observation("建议按存期和客户类型进一步核实。", "total"), purpose="follow_up")
    params = dict(options, presentation={"profile": "diagnostic" if diagnostic else "brief"})
    control = report(body, interpretations=[], **params)
    result = report(body, interpretations=[note], **params)
    assert result["data_availability"] == control["data_availability"]
    assert result["query_execution"] == control["query_execution"]
    assert not result.get("unbound_paragraphs")
    assert result["partial_analysis"] and "100万元" in result["public_answer"]
    assert result["report"]["requirement_coverage"][0]["status"] == (
        "facts_only" if diagnostic else "covered"
    )
    assert ("原因" in result["public_answer"]) == diagnostic


@pytest.mark.parametrize("recovery", [False, True])
@pytest.mark.parametrize("history", [False, True])
@pytest.mark.parametrize("variant", ["direction", "amount", "extra", "base"])
def test_delivered_direction_has_a_source_but_no_amount(history, recovery, variant):
    options, name, value = single_value_case(extra="total_mom")
    goal = dict(options["required_observations"][0], comparisons=["mom"],
                comparison_role="difference", comparison_basis="published")
    if variant == "direction":
        goal["relation"] = "direction"
    options["required_observations"].append(goal)
    if variant == "base":
        options["source"]["evidence_items"][1]["role"] = "base"
    note = observation("{{total_mom|direction}}。", "total_mom")
    if variant == "extra":
        note = observation("{{total}}。", "total", "total_mom")
    result = point_with_notes(options, name + value + "。", [note],
                              history=history, recovery=recovery)
    linked = {r for b in result["report"]["body_evidence"] for r in b["evidence_refs"]}
    atoms = {a["ref"] for a in result["evidence_items"]}
    assert linked <= atoms
    if variant in {"direction", "amount"}:
        assert "total_mom" in linked and "增加" in result["public_answer"]
    else:
        assert "total_mom" not in linked
        if history or recovery:
            assert "total_mom" not in atoms
    if not history:
        status = result["report"]["requirement_coverage"][0]["status"]
        assert status == ("covered" if variant == "direction" else "facts_only")


@pytest.mark.parametrize("history", [True, False])
@pytest.mark.parametrize("recovery", [True, False])
@pytest.mark.parametrize("variant", ["valid", "wrong", "unused", "unverified"])
def test_only_delivered_calculations_remain_in_evidence(history, recovery, variant):
    from test_inquiry_calculation import (
        AnalysisReportRequest,
        CalculationReference,
        calculate_analysis_results,
        compose_analysis_report,
        setup_comparison,
    )

    service, actor, req, _, _ = setup_comparison(
        unit="元", encoding=None, current="120", base="100",
    )
    receipt = calculate_analysis_results(service, actor, req, "delta")
    delta = next(item for item in receipt["evidence_items"] if item["name"] == "difference")
    left, right = delta["input_refs"]
    ref = delta["ref"]
    note = {
        "valid": observation("差额为{{" + ref + "}}。", ref),
        "wrong": observation("差额更低。", ref, measure="value", relation="lt"),
        "unused": observation("{{" + left + "}}。", left, ref),
        "unverified": dict(observation("核实排名居首的原因。", ref), purpose="follow_up"),
    }[variant]
    focus = ([left, right] if history else []) + ([ref] if recovery else [])
    result = compose_analysis_report(service, actor, AnalysisReportRequest(
        run_refs=req.run_refs, context_run_refs=req.run_refs if history else [],
        summary="|期末|期初|\n|---|---|\n|{{" + left + "}}|{{" + right + "}}|",
        calculation_refs=[CalculationReference(**receipt["calculation_ref"])],
        explicit_comparison_values=True, fallback=recovery,
        preserve_valid_conclusions=recovery, focus_refs=focus, interpretations=[note],
    ))
    items = {a["ref"] for a in result["evidence_items"]}
    expected = {ref} if variant == "valid" else set()
    linked = {r for b in result["report"]["body_evidence"] for r in b["evidence_refs"]}
    assert linked <= items
    assert items == {left, right} | expected
    assert set(result.get("value_presentations", {})) <= items
    assert ("小于0.01万元" in result["public_answer"]) == (variant == "valid")



@pytest.mark.parametrize("history", [True, False])
@pytest.mark.parametrize("recovery", [True, False])
@pytest.mark.parametrize("variant", ["authorized", "missing", "cite", "no_receipt", "reversed"])
def test_cross_turn_difference_needs_its_own_receipt_and_two_visible_inputs(
    history, recovery, variant,
):
    from copy import deepcopy

    from test_inquiry_calculation import (
        AnalysisReportRequest,
        CalculationReference,
        calculate_analysis_results,
        compose_analysis_report,
        setup_comparison,
    )

    service, actor, req, source, _ = setup_comparison(
        unit="元", encoding=None, current="120", base="100",
    )
    runs = {}
    for i, fact in enumerate(source["evidence_items"][:2]):
        run = f"analysis:source-{i}"
        runs[run] = dict(
            source, run_ref=run, scope_id=f"scope-{i}", execution_turn_id=f"turn-{i}",
            evidence_items=[dict(fact, ref=run + ".f1")],
            rows=[row for row in source["rows"] if row["stat_date"] == fact["date"]],
            actual_dates=[fact["date"]], analysis_date=fact["date"],
        )
    service.authorized_evidence = lambda _actor, ref: deepcopy(runs[ref])
    req.run_refs = list(runs)
    left, right = [run + ".f1" for run in runs]
    req.current_ref, req.base_ref = left, right
    receipt = calculate_analysis_results(service, actor, req, "split-runs")
    ref = next(a["ref"] for a in receipt["evidence_items"] if a["name"] == "difference")
    focus = [left] if variant == "missing" else [left, right]
    body = "{{" + left + "}}"
    if variant != "missing":
        body += "、{{" + right + ("|cite" if variant == "cite" else "") + "}}"
    note = (observation("差额更低。", ref, measure="value", relation="lt")
            if variant == "reversed" else observation("差额为{{" + ref + "}}。", ref))
    result = compose_analysis_report(service, actor, AnalysisReportRequest(
        run_refs=req.run_refs, context_run_refs=req.run_refs if history else req.run_refs[1:],
        summary=body, explicit_comparison_values=True,
        calculation_refs=[] if variant == "no_receipt" else [
            CalculationReference(**receipt["calculation_ref"])
        ],
        fallback=recovery, preserve_valid_conclusions=recovery,
        focus_refs=focus if history or recovery else [],
        interpretations=[note, observation("{{" + right + "}}。", right)],
    ))
    items = {a["ref"] for a in result["evidence_items"]}
    # 另一轮原值只作为指定计算输入，不能因此成为普通解读的直接证据。
    assert result["interpretation_issues"]["2"] == "reference"
    assert "更低" not in result["public_answer"]
    assert ("小于0.01万元" in result["public_answer"]) == (variant == "authorized")
    assert (ref in items) == (variant == "authorized")
    if history:
        assert set(result["evidence_view"]["focus_refs"]) == set(focus)


@pytest.mark.parametrize("mixed", [True, False])
@pytest.mark.parametrize("recovery", [True, False])
@pytest.mark.parametrize("variant", ["plain", "difference", "unverified", "body", "only"])
def test_withdrawn_auxiliary_keeps_both_body_values_when_note_uses_a_calculation(
    variant, mixed, recovery,
):
    from copy import deepcopy

    from test_inquiry_calculation import (
        AnalysisReportRequest,
        CalculationReference,
        calculate_analysis_results,
        compose_analysis_report,
        setup_comparison,
    )

    from ask_metric.application.analysis_execution import _project_current_metric_evidence

    service, actor, req, source, _ = setup_comparison(
        unit="元", encoding=None, current="120", base="100",
    )
    sources = {source["run_ref"]: source}
    if mixed:
        old = deepcopy(source)
        old.update(run_ref="analysis:old", execution_turn_id="past", scope_id="past")
        old["evidence_items"] = [old["evidence_items"][1]]
        old["rows"] = [old["rows"][1]]
        source["evidence_items"] = source["evidence_items"][:1]
        source["rows"] = source["rows"][:1]
        for batch in [source, old]:
            batch["actual_dates"] = [batch["evidence_items"][0]["date"]]
            batch["analysis_date"] = batch["actual_dates"][0]
        sources[old["run_ref"]] = old
        req.run_refs = list(sources)
    service.authorized_evidence = lambda _actor, run: deepcopy(sources[run])
    receipt = calculate_analysis_results(service, actor, req, "split-runs")
    delta = next(a for a in receipt["evidence_items"] if a["name"] == "difference")
    left, right = delta["input_refs"]
    ref = delta["ref"]
    source["evidence_items"].append(dict(
        source["evidence_items"][0], metric_code="aux", ref="extra", fact_id="aux-fact",
    ))
    source["rows"].append(dict(source["rows"][0], metric_code="aux"))
    sources[source["run_ref"]] = _project_current_metric_evidence(source, {"aux": "辅助指标"})
    notes = {
        "plain": [], "body": [], "only": [],
        "difference": [observation("差额为{{" + ref + "}}。", ref)],
        "unverified": [dict(observation("核实全辖居首的原因。", ref), purpose="follow_up")],
    }[variant]
    body = "" if variant == "only" else "{{" + left + "}}、{{" + right + "}}"
    focus = [left, right]
    if variant in {"body", "only"}:
        body = (body + "\n\n" if body else "") + "差额为{{" + ref + "}}。"
        focus = [ref]
    result = compose_analysis_report(service, actor, AnalysisReportRequest(
        run_refs=req.run_refs, summary=body,
        calculation_refs=[CalculationReference(**receipt["calculation_ref"])]
        if variant != "plain" else [],
        explicit_comparison_values=True, fallback=recovery, preserve_valid_conclusions=recovery,
        focus_refs=focus if recovery else [], context_run_refs=req.run_refs[1:],
        interpretations=notes,
    ))
    expected = {ref} if variant in {"difference", "body", "only"} else set()
    assert {a["ref"] for a in result["evidence_items"]} == {left, right} | expected
    assert result.get("interpretation_issues", {}) == (
        {"1": "unverified"} if variant == "unverified" else {}
    )
    assert ("小于0.01万元" in result["public_answer"]) == bool(expected)
    assert result["partial_analysis"] and "居首" not in result["public_answer"]
    if variant != "only":
        assert result["public_answer"].count("0.01万元") >= 2


@pytest.mark.parametrize("income", [True, False])
@pytest.mark.parametrize("note", ["repeat", "unsupported", "empty"])
def test_a_repeated_observation_cannot_explain_a_cause(income, note):
    options, name, value = single_value_case(income=income)
    draft = name + "为" + value + "。"
    ref = options["source"]["evidence_items"][0]["ref"]
    notes = {
        "repeat": [observation(value + "。", ref)],
        "unsupported": [dict(observation("核对全省第一的原因。", ref), purpose="follow_up")],
        "empty": [],
    }[note]
    answer = report(draft, presentation={"profile": "diagnostic"}, interpretations=notes, **options)
    assert answer["report"]["requirement_coverage"][0]["status"] == "facts_only"
    assert answer["partial_analysis"] and "无法确认具体原因" in answer["public_answer"]
    assert "第一" not in answer["public_answer"]
    assert not answer.get("unbound_paragraphs")
    assert not answer.get("missing_interpretation")


@pytest.mark.parametrize("goal", [None, "breakdown", "contribution"])
@pytest.mark.parametrize("kind", ["composition", "classification"])
@pytest.mark.parametrize("repeat", [True, False])
@pytest.mark.parametrize("recovery", [True, False])
def test_only_a_delivered_verified_breakdown_can_cover_a_numeric_investigation(
    goal, kind, repeat, recovery,
):
    from test_model_explanations import deliver
    from test_report_lineage import report_source

    source, service, req = report_source(kind)
    req.attribution_refs = [req.lineage_ref]
    req.lineage_ref = None
    refs = [a["ref"] for a in source["evidence_items"] if a["metric_code"].endswith("-mom")]
    req.summary = "。".join("{{" + ref + "|change}}" for ref in refs)
    if recovery:
        req.fallback = req.preserve_valid_conclusions = True
        req.focus_refs = refs
    if goal:
        req = type(req).model_validate({**req.model_dump(), "attribution_goal": goal})
    notes = [observation("{{" + refs[0] + "|change}}。", refs[0])] if repeat else []
    answer = deliver(req, service, notes)
    text = answer["public_answer"]
    for pct in ("-50.00%", "150.00%"):
        assert (pct in text) == (kind == "composition")
    supported = goal == "breakdown" or goal == "contribution" and kind == "composition"
    assert answer["report"]["requirement_coverage"][0]["status"] == (
        "covered" if supported else "facts_only"
    )
    assert answer["partial_analysis"] != supported
    assert ("无法确认具体原因" in text) == (goal is None)
    assert not answer.get("missing_interpretation")


@pytest.mark.parametrize("recovery", [True, False])
@pytest.mark.parametrize("variant", ["withdrawn", "wrong_identity", "wrong_value"])
def test_missing_input_is_dropped_only_with_an_authorized_withdrawal(recovery, variant):
    from copy import deepcopy

    from test_inquiry_calculation import (
        AnalysisReportRequest,
        ApplicationError,
        CalculationReference,
        calculate_analysis_results,
        compose_analysis_report,
        setup_comparison,
    )

    from ask_metric.application.analysis_execution import _project_current_metric_evidence

    service, actor, req, source, _ = setup_comparison(
        unit="元", encoding=None, current="120", base="100",
    )
    current, old = source, deepcopy(source)
    current["evidence_items"] = current["evidence_items"][:1]
    current["rows"] = current["rows"][:1]
    old.update(run_ref="analysis:old", execution_turn_id="past", scope_id="past")
    old["evidence_items"] = old["evidence_items"][1:2]
    old["rows"] = old["rows"][1:2]
    sources = {s["run_ref"]: s for s in (current, old)}
    req.run_refs = list(sources)
    service.authorized_evidence = lambda _actor, run: deepcopy(sources[run])
    receipt = calculate_analysis_results(service, actor, req, "history-input")
    delta = next(a for a in receipt["evidence_items"] if a["name"] == "difference")
    left, right = delta["input_refs"]
    lost = old["evidence_items"][0]
    if variant == "wrong_identity":
        lost["fact_id"] = "different-id"
    elif variant == "wrong_value":
        current["evidence_items"][0]["value"] = "123"
    sources[old["run_ref"]] = _project_current_metric_evidence(
        old, {lost["metric_code"]: "旧期指标"},
    )
    request = AnalysisReportRequest(
        run_refs=req.run_refs, context_run_refs=[old["run_ref"]],
        summary="{{" + left + "}}、{{" + right + "}}\n\n差额{{" + delta["ref"] + "}}。",
        calculation_refs=[CalculationReference(**receipt["calculation_ref"])],
        explicit_comparison_values=True, fallback=recovery, preserve_valid_conclusions=recovery,
        focus_refs=[delta["ref"]] if recovery else [],
    )
    if variant != "withdrawn":
        with pytest.raises(ApplicationError) as error:
            compose_analysis_report(service, actor, request)
        assert error.value.code == "ANALYSIS_CALCULATION_SOURCE"
        return
    result = compose_analysis_report(service, actor, request)
    assert {a["ref"] for a in result["evidence_items"]} == {left}
    assert result["partial_analysis"] and "0.01万元" in result["public_answer"]
    assert "小于0.01万元" not in result["public_answer"]
    assert lost["fact_id"] not in str(result)


@pytest.mark.parametrize("goal,notice", [
    ("cause", "无法确认具体原因"),
    ("breakdown", "直接分项尚未全部核实"),
    ("contribution", "贡献占比"),
])
def test_timeout_cannot_mark_the_investigation_complete(goal, notice):
    from test_model_explanations import deliver
    from test_report_lineage import report_source

    _, service, req = report_source()
    req.attribution_refs = [req.lineage_ref]
    req.lineage_ref = None
    req.summary = ""
    req.presentation = None
    req.fallback = req.fallback_summary = req.concise_incomplete = True
    req.attribution_goal = goal
    result = deliver(req, service, [])
    assert result["partial_analysis"]
    assert result["report"]["requirement_coverage"][0]["status"] == "facts_only"
    assert notice in result["public_answer"] and "超时" in result["public_answer"]
    assert "150.00%" not in result["public_answer"]


@pytest.mark.parametrize("goal", ["cause", "breakdown", "contribution"])
@pytest.mark.parametrize("reverse", [True, False])
def test_explicit_parent_cannot_make_a_separate_balance_answer_incomplete(goal, reverse):
    from test_model_explanations import deliver
    from test_report_lineage import report_source

    source, service, req = report_source("classification")
    req.attribution_goal = goal
    req.attribution_refs = [req.lineage_ref]
    req.lineage_ref = None
    metrics = {m["code"]: m["binding_ref"] for m in source["metric_descriptors"]}
    base = next(a["ref"] for a in source["evidence_items"]
                if a["metric_code"] == "total" and a["date"] == source["analysis_date"])
    plan = source["plan"]
    plan["requirements"] = [
        {"id": "q1", "question": "当期余额"}, {"id": "q2", "question": "调查本期变化"},
    ]
    plan["steps"] = [
        dict(plan["steps"][0], id="s1", answers=["q1"], metric_refs=[metrics["total"]]),
        dict(plan["steps"][0], id="s2", answers=["q2"],
             metric_refs=[v for k, v in metrics.items() if k != "total"]),
    ]
    if reverse:
        plan["requirements"].reverse()
        plan["steps"].reverse()
    changes = [a["ref"] for a in source["evidence_items"] if a["metric_code"].endswith("-mom")]
    req.summary = "{{" + base + "}}。" + "。".join("{{" + ref + "|change}}" for ref in changes)
    result = deliver(req, service, [])
    status = {item["id"]: item["status"] for item in result["report"]["requirement_coverage"]}
    assert status["q1"] == "covered"
    assert status["q2"] == ("covered" if goal == "breakdown" else "facts_only")
    assert result["partial_analysis"] == (goal != "breakdown")
