"""解释由模型撰写，数值对照以所选原始事实为准。"""

import pytest
from test_analysis_report_claims import observation, report
from test_inquiry_report_claims import nested_attribution, period_source
from test_report_comparison_delivery import peers, trend

from ask_metric.application.analysis_report import AnalysisReportRequest, compose_analysis_report


def deliver(request, service, insights):
    args = AnalysisReportRequest.model_validate(
        {
            **request.model_dump(),
            "interpretations": insights,
        }
    )
    return compose_analysis_report(service, object(), args)


def test_separate_baselines_may_share_a_summary_but_not_an_arithmetic_comparison():
    _, service, request = nested_attribution()
    summary = "同比压力集中在甲项，环比增量则集中在乙项，两个期间要分开看。"
    review = "把客户分成新增和续作两组，再看哪一组在变化。"
    wrong = "两个期间的差额可以直接合在一起。"
    notes = [
        observation(summary, "left-yoy", "right-mom"),
        observation(wrong, "left-yoy", "right-mom", relation="lt", measure="change"),
        observation(review, "right-mom"),
    ]
    result = deliver(request, service, notes)
    assert result["invalid_interpretations"] == [2]
    assert result["interpretation_issues"] == {"2": "comparison"}
    text = result["report"]["summary"]
    assert text.startswith(summary + "\n\n" + review)
    assert wrong not in text
    assert result["report"]["lineage"]["placement"] == {"after_paragraph": 3}
    assert result["partial_analysis"]


def test_structured_check_uses_raw_values_and_preserves_unconventional_language():
    source = peers("1000000.00001")
    notes = [
        observation("两家展示值相同，乙机构原值略高。", "total", "second_total", relation="lt"),
        observation("两家原值相等。", "total", "second_total", relation="eq"),
        observation("把续作客户单独拉出来看，或许能解释差异。", "total"),
    ]
    result = report(
        "甲机构{{total}}，乙机构{{second_total}}。",
        source=source,
        explicit_comparison_values=True,
        interpretations=notes,
    )
    assert result["invalid_interpretations"] == [2]
    assert result["interpretation_issues"] == {"2": "comparison"}
    text = result["report"]["summary"]
    assert text.startswith(notes[0]["text"] + "\n\n" + notes[2]["text"])
    assert text.count("100万元") == 2
    assert "原值相等" not in text


@pytest.mark.parametrize(
    "measure,relation,valid",
    [
        ("change", "gt", False),
        ("change", "lt", True),
        ("magnitude", "gt", True),
        ("change", "same", True),
        ("change", "opposite", False),
        ("rate", "lt", False),
    ],
)
def test_signed_difference_and_magnitude_are_not_growth_rates(measure, relation, valid):
    source, draft = period_source({"较上月": {"total": "-40000", "乙项": "-10000"}})
    note = observation(
        "可以分开核对两类客户。", "total较上月", "乙项较上月", relation=relation, measure=measure
    )
    result = report(
        draft,
        source=source,
        explicit_comparison_values=True,
        presentation={"profile": "diagnostic"},
        interpretations=[note],
    )
    assert (note["text"] in result["report"]["summary"]) is valid
    assert result.get("invalid_interpretations", []) == ([] if valid else [1])


def test_trend_reversal_requires_correct_ordered_observations():
    good = "中间一期是高点，之后有所回吐，期末仍高过期初。"
    wrong = "从期初起没有回落过。"
    refs = ["jun", "jul", "aug"]
    notes = []
    for text, second in [(good, "gt"), (wrong, "lt")]:
        item = observation(text, *refs)
        item["comparisons"] = [
            {"input_refs": ["jun", "jul"], "relation": "lt", "measure": "value"},
            {"input_refs": ["jul", "aug"], "relation": second, "measure": "value"},
        ]
        notes.append(item)
    result = report(
        "依次为{{jun}}、{{jul}}和{{aug}}。",
        source=trend(),
        explicit_comparison_values=True,
        interpretations=notes,
    )
    assert result["invalid_interpretations"] == [2]
    assert result["interpretation_issues"] == {"2": "comparison"}
    assert good in result["report"]["summary"] and wrong not in result["report"]["summary"]


def test_comparison_cannot_use_an_operand_not_cited_by_this_insight():
    source = peers()
    note = observation("没有引用对手机构。", "total", "second_total", relation="lt")
    note["evidence_refs"] = ["total"]
    result = report(
        "甲机构{{total}}，乙机构{{second_total}}。",
        source=source,
        explicit_comparison_values=True,
        interpretations=[note],
    )
    assert result["invalid_interpretations"] == [1]
    assert note["text"] not in result["public_answer"]


def test_old_diagnostic_input_does_not_generate_a_business_finding():
    from test_report_lineage import report_source

    source, service, request = report_source("classification")
    changes = [a for a in source["evidence_items"] if a["metric_code"].endswith("-mom")]
    request.summary = "。".join("{{" + a["ref"] + "}}" for a in changes)
    result = compose_analysis_report(service, object(), request)
    text = result["report"]["summary"]
    assert not any(word in text for word in ("已查分项", "最大", "逆向", "分项来看"))
    assert result["report"]["lineage"]["children"]
    assert result["partial_analysis"]


@pytest.mark.parametrize("kind", ["composition", "classification"])
def test_contribution_proof_is_available_without_a_chart_but_never_implied_by_classification(kind):
    from test_report_lineage import report_source

    source, service, request = report_source(kind)
    request.attribution_refs = [request.lineage_ref]
    request.lineage_ref = None
    refs = [a["ref"] for a in source["evidence_items"] if a["metric_code"].endswith("-mom")]
    request.summary = "。".join("{{" + ref + "|change}}" for ref in refs)
    note = observation("建议先核对变动较大的账户。", *refs)
    result = deliver(request, service, [note])
    text = result["report"]["summary"]
    assert text.startswith(note["text"])
    assert "lineage" not in result["report"]
    for pct in ("-50.00%", "150.00%"):
        assert (pct in text) == (kind == "composition")
    assert "逆向增加" not in text and "最大" not in text


@pytest.mark.parametrize(
    ("measure", "relation", "valid"),
    [
        ("change", "lt", True),
        ("change", "gt", False),
        ("change", "eq", False),
        ("magnitude", "lt", False),
        ("rate", "lt", False),
        ("value", "gt", False),
        ("change", "opposite", False),
    ],
)
def test_change_sign_does_not_need_an_invented_second_reference(measure, relation, valid):
    source, draft = period_source({"较上月": {"total": "-40000"}})
    note = observation("本期较上月回落。", "total较上月", relation=relation, measure=measure)
    result = report(draft, source=source, explicit_comparison_values=True, interpretations=[note])
    assert (note["text"] in result["report"]["summary"]) is valid
    assert "4万元" in result["report"]["summary"]


@pytest.mark.parametrize("separator", ["。", "，", "；"])
def test_unknown_quantity_never_leaves_an_orphaned_inference(separator):
    source, draft = period_source({"较上月": {"total": "-40000"}})
    statement = "合计较上月{{total较上月|change}}。"
    suggestion = "把业务发生和记账时点分开核对。"
    ungrounded = "其中新客占85%" + separator + "所以风险集中。"
    notes = [observation(text, "total较上月") for text in (statement, ungrounded, suggestion)]
    result = report(draft, source=source, explicit_comparison_values=True, interpretations=notes)
    text = result["report"]["summary"]
    assert "合计较上月减少4万元。" in text and suggestion in text
    assert "85%" not in text and "风险集中" not in text
    assert result["interpretation_issues"] == {"2": "number"}
    for mark in result["report"]["presentation"]["changes"]:
        assert text[mark["start"] :].startswith(mark["text"])


def test_equality_uses_original_formal_differences_without_requiring_a_second_encoding():
    source, draft = period_source({"较同期": {"total": "-40000", "乙项": "-40000"}})
    note = observation("两项减少的金额相同。", "total较同期", "乙项较同期", relation="eq")
    result = report(draft, source=source, explicit_comparison_values=True, interpretations=[note])
    assert result["report"]["summary"].startswith(note["text"])


def test_different_units_are_normalized_only_with_trusted_amounts():
    from ask_metric.application.report_claims import NumericComparison

    source, _ = period_source(
        {"较同期": {"total": "-10000.00000000000000000000000000000001", "乙项": "-1"}}
    )
    facts = {a["ref"]: a for a in source["evidence_items"]}
    metrics = {m["code"]: m for m in source["metric_descriptors"]}
    right = facts["乙项较同期"]
    right["unit"] = metrics[right["metric_code"]]["unit"] = "万元"
    pair = NumericComparison(
        input_refs=("total较同期", "乙项较同期"), measure="magnitude", relation="gt"
    )
    amounts = {ref: {"verified_amount": True} for ref in pair.input_refs}
    assert pair.relation in pair.relations(facts, metrics, amounts, set())
    right["unit"] = "元"
    assert not pair.relations(facts, metrics, amounts, set())


def test_an_independent_supplement_cannot_explain_a_different_reporting_date():
    extra, service, request = nested_attribution()
    extra["actual_dates"].append("2026-07-31")
    next(f for f in extra["evidence_items"] if f["ref"] == "left-yoy")["date"] = "2026-07-31"
    old = observation("本期的压力来自甲项。", "left-yoy")
    current = observation("乙项环比回升。", "right-mom", measure="change", relation="gt")
    result = deliver(request, service, [old, current])
    text = result["report"]["summary"]
    assert result["interpretation_issues"] == {"1": "scope"}
    assert old["text"] not in text and current["text"] in text
    assert "2026-07-31" in text and "2026-08-31" in text


def test_comparing_siblings_separately_does_not_authorize_a_cross_organization_comparison():
    from test_report_comparison_delivery import peer_changes

    source, draft = peer_changes()
    pairs = [["total", "personal"], ["second_total", "second_personal"]]
    note = observation("甲机构余额明显高于乙机构。", *pairs[0], *pairs[1])
    note["comparisons"] = [
        {"measure": "value", "input_refs": pair, "relation": "gt"} for pair in pairs
    ]
    result = report(draft, source=source, explicit_comparison_values=True, interpretations=[note])
    assert result["interpretation_issues"] == {"1": "comparison"}
    assert note["text"] not in result["report"]["summary"]


def test_comparison_of_period_magnitudes_requires_the_same_source_metric():
    source, draft = period_source({"较同期": {"total": "-40000"}, "较上月": {"乙项": "-10000"}})
    note = observation(
        "环比减少得少。", "total较同期", "乙项较上月", relation="gt", measure="magnitude"
    )
    result = report(draft, source=source, explicit_comparison_values=True, interpretations=[note])
    assert result["interpretation_issues"] == {"1": "comparison"}
    assert note["text"] not in result["report"]["summary"]


def test_inline_fact_reference_already_in_the_table_is_its_own_citation():
    _, service, request = nested_attribution()
    note = observation(
        "环比两项均回升。甲项{{left-mom|change}}，乙项{{right-mom|change}}。", "left-mom"
    )
    result = deliver(request, service, [note])
    text = result["report"]["summary"]
    assert text.startswith("环比两项均回升。甲项增加1万元，乙项增加4万元。")
    assert "invalid_interpretations" not in result
    assert result["report"]["body_evidence"][0]["evidence_refs"] == ["left-mom", "right-mom"]
    for mark in result["report"]["presentation"]["changes"]:
        assert text[mark["start"] :].startswith(mark["text"])


def test_inline_reference_does_not_expand_the_body_or_license_another_comparison():
    _, service, request = nested_attribution()
    note = observation("还可按客户类型分组。另有{{right-yoy|change}}。", "left-mom")
    first = deliver(request, service, [note])
    assert first["invalid_interpretations"] == [1] and first["partial_analysis"]
    assert "另有" not in first["report"]["summary"]
    # 作者重新提交独立解读，未选事实仍不得借用另一段的依据。
    result = deliver(
        request,
        service,
        [
            observation("还可按客户类型分组。", "left-mom"),
            observation("另有{{right-yoy|change}}。", "left-mom"),
        ],
    )
    assert result["report"]["summary"].startswith("还可按客户类型分组。")
    assert "另有" not in result["report"]["summary"]
    assert result["report"]["body_evidence"][0]["evidence_refs"] == ["left-mom"]
    assert result["invalid_interpretations"] == [2]


def test_formal_change_in_an_insight_does_not_need_duplicate_columns_in_the_table():
    source = peers()
    body = "甲机构余额{{total}}，乙机构余额{{second_total}}。"
    note = observation(
        "余额和变动方向分开看。甲机构环比{{total_mom|change}}，乙机构环比{{second_total_mom|change}}。",
        "total_mom",
        "second_total_mom",
        relation="opposite",
        measure="change",
    )
    unrelated = observation(
        "个人存款变动相同。", "personal_mom", "second_personal_mom", relation="eq", measure="change"
    )
    result = report(
        body, source=source, explicit_comparison_values=True, interpretations=[note, unrelated]
    )
    assert result["interpretation_issues"] == {"2": "reference"}
    text = result["report"]["summary"]
    assert text.startswith("余额和变动方向分开看。甲机构环比减少3万元，乙机构环比增加2万元。")
    assert "个人存款" not in text
    assert result["report"]["body_evidence"][0]["evidence_refs"] == note["evidence_refs"]
    (coverage,) = result["report"]["requirement_coverage"]
    (baseline,) = report(body, source=source, explicit_comparison_values=True)["report"][
        "requirement_coverage"
    ]
    assert coverage == {**baseline, "interpretation_indices": [1]}


def test_supplement_must_be_a_formal_comparison_of_the_displayed_organization():
    primary = "甲机构余额{{total}}。"
    note = observation("另一家回升。", "second_total_mom", relation="gt", measure="change")
    result = report(
        primary, source=peers(), explicit_comparison_values=True, interpretations=[note]
    )
    assert result["interpretation_issues"] == {"1": "reference"}
    assert note["text"] not in result["public_answer"]


def test_overview_can_separate_metrics_with_distinct_reporting_dates():
    overview = observation("各项指标的统计日不同，规模与构成应分开看。", "total", "corporate")
    source = peers()
    result = report(
        "甲机构余额{{total}}。对公指标{{corporate}}。",
        source=source,
        explicit_comparison_values=True,
        interpretations=[overview],
    )
    assert "interpretation_issues" not in result
    assert result["report"]["summary"].startswith(overview["text"])


def test_two_dates_of_the_same_metric_still_require_an_explicit_comparison():
    trend_claim = observation("全程抬升。", "jun", "jul", "aug")
    result = report(
        "依次为{{jun}}、{{jul}}和{{aug}}。",
        source=trend(),
        explicit_comparison_values=True,
        interpretations=[trend_claim],
    )
    # 引用时点不能签发趋势结论，缺少相邻比较时仍只交付已核实的观察值。
    assert result["missing_comparison_count"] == 2
    assert trend_claim["text"] not in result["public_answer"]
    assert result["invalid_interpretations"] == [1]
    assert "interpretation_verification" not in result
    assert result["partial_analysis"] and result["result_completeness"] == "partial"
    assert result["report"]["requirement_coverage"][0]["status"] != "covered"


def test_derived_differences_require_identical_comparison_coordinates_and_units():
    from ask_metric.application.report_claims import NumericComparison

    source = peers()
    metrics = {m["code"]: m for m in source["metric_descriptors"]}
    facts = {a["ref"]: a for a in source["evidence_items"]}
    shown = {ref: {"verified_amount": True} for ref in facts}
    for ref, value in [("total", "-2000000"), ("personal", "0")]:
        facts[ref + "-delta"] = {
            "type": "calculation",
            "name": "difference",
            "unit": "元",
            "value": value,
            "metric_code": ref,
            "date": facts[ref]["date"],
            "org_code": facts[ref]["org_code"],
            "input_refs": [ref, "second_" + ref],
        }
    pair = NumericComparison(
        input_refs=("total-delta", "personal-delta"), measure="magnitude", relation="gt"
    )
    assert pair.relation in pair.relations(facts, metrics, shown, set())
    other = dict(facts)
    other["total-delta"] = {**facts["total-delta"], "name": "reconcile"}
    del other["total-delta"]["metric_code"]
    assert not pair.relations(other, metrics, shown, set())
    assert not pair.model_copy(update={"measure": "rate"}).relations(facts, metrics, shown, set())
    facts["second_personal"]["date"] = "2026-07-31"
    assert not pair.relations(facts, metrics, shown, set())
    facts["second_personal"]["date"] = facts["second_total"]["date"]
    shown["second_total"].clear()
    assert not pair.relations(facts, metrics, shown, set())


def test_failed_relations_explain_the_exact_operand_order_without_any_business_text():
    source = peers()
    item = observation("此处有待重写的判断。", "total_mom", "second_total_mom")
    item["comparisons"] = [
        {"input_refs": item["evidence_refs"], "measure": "change", "relation": "same"},
        {"input_refs": item["evidence_refs"], "measure": "magnitude", "relation": "lt"},
        {"input_refs": item["evidence_refs"], "measure": "rate", "relation": "gt"},
    ]
    result = report(
        "甲机构{{total_mom|change}}，乙机构{{second_total_mom|change}}。",
        source=source,
        explicit_comparison_values=True,
        interpretations=[item],
    )
    assert result["comparison_feedback"] == {
        "1": {
            "1": ["lt", "opposite"],
            "2": ["gt"],
            "3": [],
        }
    }
    assert item["text"] not in result["public_answer"]
