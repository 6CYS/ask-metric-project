"""精确引用和结构化展示保持事实边界；自然措辞保留来源关联。"""

import pytest
from test_analysis_report_claims import evidence, report

from ask_metric.application.verified_findings import attach_analysis_findings
from ask_metric.core.errors import ApplicationError


@pytest.mark.parametrize("preview", [False, True])
@pytest.mark.parametrize("unit,expected", [
    ("亿元", "1,234.50亿元"), ("元", "123,450,000,000.01元"), ("万元", "12,345,000.00万元"),
])
def test_explicit_money_display_survives_prose_normalization(preview, unit, expected):
    source = evidence()
    source["execution_mode"] = "inquiry"
    source["metric_descriptors"][0].update(unit="元")
    source["evidence_items"][0].update(unit="元", value="123450000000.005", display="1,234.5亿元")
    result = report(
        "余额为**{{total}}**" + unit + "，单位换算示例为1亿元。",
        source=source, preview=preview, explicit_comparison_values=True,
        value_formats=[{"ref": "total", "kind": "money", "unit": unit}],
    )
    text = result["preview_text"] if preview else result["report"]["summary"]
    assert text == f"余额为**{expected}**，单位换算示例为10,000万元。"
    assert result["value_presentations"]["total"]["display"] == expected


def test_explicit_money_display_owns_duplicate_literal_and_change_unit():
    source = evidence("-123450000000")
    source["execution_mode"] = "inquiry"
    for item in source["metric_descriptors"][:2]:
        item.update(unit="元")
    source["evidence_items"][0].update(value="123450000000", display="1,234.5亿元")
    options = dict(
        source=source, explicit_comparison_values=True,
        value_formats=[
            {"ref": ref, "kind": "money", "unit": "亿元"} for ref in ("total", "total_mom")
        ],
    )
    result = report("余额1,234.5亿元（{{total}}），较上月{{total_mom|change}}。", **options)
    assert result["report"]["summary"] == "余额1,234.50亿元，较上月减少1,234.50亿元。"
    with pytest.raises(ApplicationError, match="冲突"):
        report("余额{{total}}万元。", **options)


@pytest.mark.parametrize(
    ("body", "expected"),
    [
        ("余额为 **{{total}}**（100元）。", "余额为 **100元**。"),
        ("余额为{{total}} （ **100元** ）。", "余额为100元。"),
        ("余额为 __100元__（{{total}}）。", "余额为 __100元__。"),
        ("余额为100元 ( **{{total}}** )。", "余额为100元。"),
        ("余额为{{total}}（100.00元）。", "余额为100元。"),
    ],
)
def test_reference_and_equal_literal_are_one_value_before_expansion(body, expected):
    result = report(body)
    assert result["report"]["summary"] == expected
    assert "total" in result["report"]["body_evidence"][0]["evidence_refs"]


@pytest.mark.parametrize("preview", [False, True])
def test_calculated_percentage_change_cannot_be_rendered_as_a_multiple(preview):
    source = evidence()
    source["execution_mode"] = "inquiry"
    source["evidence_items"].append({
        "ref": "rate", "type": "calculation", "name": "change_rate",
        "formula": "(current-base)/base", "unit": "%", "value_policy": "derived_v1",
        "value_encoding": "ratio", "value": "2.52108", "display": "252.11%",
    })
    for template in ("{{rate}}倍（比较）", "**{{rate}}** 倍左右"):
        with pytest.raises(ApplicationError, match="变化率") as error:
            report(template, source=source, preview=preview)
        assert error.value.code == "ANALYSIS_REPORT_FORMAT"
    result = report("相对变化率为{{rate}}。", source=source, preview=preview)
    text = result["preview_text"] if preview else result["report"]["summary"]
    assert text == "相对变化率为252.11%。"


def test_untyped_raw_value_does_not_acquire_a_percentage_encoding():
    source = evidence()
    source["execution_mode"] = "inquiry"
    source["metric_descriptors"][0].update(value_policy="source_raw_v1", unit=None)
    source["evidence_items"][0].update(value_policy="source_raw_v1", display="100")
    assert report("原值{{total}}倍。", source=source)["report"]["summary"] == "原值100倍。"


@pytest.mark.parametrize(
    "body",
    [
        "余额为 **{{total}}**（999元）。",
        "余额为100万元（{{total}}）。",
        "余额为-100元（{{total}}）。",
        "余额为100元（{{unknown}}）。",
    ],
)
def test_conflicting_or_unknown_value_is_not_hidden_by_duplicate_normalization(body):
    with pytest.raises(ApplicationError):
        report(body)


@pytest.mark.parametrize(
    "body",
    [
        "余额为 **{{total}}**（存款口径）。",
        "余额为 **{{total}}**；个人存款为{{personal}}。",
        "余额为100元{{total|cite}}。",
        "余额为{{total}}（其中个人存款为60元{{personal|cite}}）。",
    ],
)
def test_normalization_keeps_explanations_and_other_facts(body):
    result = report(body)
    expected = (
        body.replace("{{total}}", "100元")
        .replace("{{personal}}", "60元")
        .replace("{{total|cite}}", "")
        .replace("{{personal|cite}}", "")
    )
    assert result["report"]["summary"] == expected


def ratio_evidence():
    source = evidence()
    atom = dict(
        source["evidence_items"][0],
        ref="personal_ratio",
        metric_code="personal_ratio",
        metric_name="个人存款占比",
        value="0.7522",
        unit="%",
        display="75.22%",
    )
    source["evidence_items"].append(atom)
    source["plan"]["steps"][0]["metric_refs"].append("personal_ratio")
    source["metric_descriptors"].append(
        {
            "binding_ref": "personal_ratio",
            "code": "personal_ratio",
            "name": "个人存款占比",
            "unit": "%",
            "semantic_status": "approved",
            "value_encoding": "ratio",
        }
    )
    return source


@pytest.mark.parametrize(
    "body",
    [
        "个人存款占比约四分之三{{personal_ratio|cite}}。",
        "个人存款占比约为75%{{personal_ratio|cite}}。",
        "个人存款约占四分之三{{personal_ratio|cite}}。",
    ],
)
def test_natural_approximation_keeps_explicit_source_without_claiming_numeric_verification(body):
    result = report(body, source=ratio_evidence())
    assert result["status"] == "succeeded"
    assert result["report"]["summary"] == body.replace("{{personal_ratio|cite}}", "")
    assert "personal_ratio" in result["report"]["body_evidence"][0]["evidence_refs"]


def test_equal_values_from_different_facts_are_not_collapsed():
    source = evidence()
    next(atom for atom in source["evidence_items"] if atom["ref"] == "personal")["display"] = (
        "100元"
    )
    next(atom for atom in source["evidence_items"] if atom["ref"] == "personal")["value"] = "100"
    result = report("两项分别为{{total}}（{{personal}}）。", source=source)
    assert result["report"]["summary"] == "两项分别为100元（100元）。"


def test_duplicate_normalization_does_not_shift_later_negative_comparison():
    result = report(
        "余额为 **{{total}}**（100元），较上月减少{{total_mom}}。", source=evidence("-3")
    )
    assert result["report"]["summary"] == "余额为 **100元**，较上月减少3元。"


@pytest.mark.parametrize(("body", "expected"), [
    ("较同期减少{{total_mom|signed}}。", "较同期减少10,836.59万元。"),
    ("较同期下降了 **{{total_mom|signed}}**。", "较同期下降了 **10,836.59万元**。"),
    ("差额为{{total_mom|signed}}。", "差额为-10,836.59万元。"),
    ("{{total_mom|signed}}", "-10,836.59万元"),
    ("| 指标 | 差额 |\n|---|---|\n| 余额 | {{total_mom|signed}} |",
     "| 指标 | 差额 |\n|---|---|\n| 余额 | -10,836.59万元 |"),
    ("余额减少{{total|signed}}。", "余额减少-10,836.59万元。"),
    ("较同期{{total_mom|change}}。", "较同期减少10,836.59万元。"),
])
def test_signed_negative_amount_only_uses_magnitude_in_a_decrease_wrapper(body, expected):
    ref = "total" if "{{total|" in body else "total_mom"
    source = evidence()
    metric = next(item for item in source["metric_descriptors"] if item["code"] == ref)
    metric.update(unit="元", value_basis="当日数" if ref == "total" else "较同期")
    atom = next(item for item in source["evidence_items"] if item["ref"] == ref)
    atom.update(unit="元", value="-108365900.12300", display="-108365900.12300元")
    result = report(body, source=source, explicit_comparison_values=True,
                    value_formats=[{"ref": ref, "kind": "money"}])
    assert result["report"]["summary"] == expected


def test_increase_wrapper_on_a_negative_signed_difference_requires_direction_from_the_reference():
    with pytest.raises(ApplicationError, match=r"\|change") as caught:
        report("较上月增加{{total_mom|signed}}。", source=evidence("-3"), explicit_comparison_values=True)
    assert caught.value.code == "ANALYSIS_REPORT_NUMBER"


def test_change_marks_locate_only_verified_amounts_in_the_delivered_summary_and_section():
    source = evidence("-31", "42")
    for item in source["metric_descriptors"]:
        item["unit"] = "元"
    body = ("截至2026-08-27，📊存款较上月{{total_mom|change}}，重复比较{{total_mom|change}}。"
            "\n\n📊存款较上月{{total_mom|change}}，重复比较{{total_mom|change}}。")
    sections = [{"title": "个人存款", "text": "📈较上月{{personal_mom|change}}。",
                 "evidence_refs": ["personal_mom"]}]
    result = report(body, source=source, sections=sections)["report"]
    paragraph = "📊存款较上月减少31元，重复比较减少31元。"
    assert result["summary"] == paragraph + "\n\n" + paragraph
    expected = []
    for index, text in enumerate((result["summary"], result["sections"][0]["text"])):
        magnitude = "31元" if index == 0 else "42元"
        parts = text.split(magnitude)
        for hit in range(len(parts) - 1):
            prefix = magnitude.join(parts[:hit + 1])
            expected.append({"start": len(prefix.encode("utf-16-le")) // 2, "text": magnitude,
                             "direction": "down" if index == 0 else "up",
                             **({"section_index": 0} if index else {})})
    assert result["presentation"]["changes"] == expected


def test_change_marks_leave_zero_balances_and_unconfirmed_units_plain():
    source = evidence("0", "-7")
    source["metric_descriptors"][1]["unit"] = "元"
    source["evidence_items"][0].update(value="-100", display="-100元")
    text = ("余额{{total|signed}}，较上月{{total_mom|change}}，"
            "个人存款较上月{{personal_mom|change}}。")
    output = report(text, source=source)
    assert "持平" in output["report"]["summary"]
    assert "changes" not in output["report"]["presentation"]
    assert "changes" not in report(text, source=source, preview=True)


def test_diagnostic_marks_catalogued_amount_differences_and_leaves_the_balance_plain():
    source = evidence("-310000", "420000")
    source["execution_mode"] = "inquiry"
    for metric in source["metric_descriptors"]:
        base = metric["code"].removesuffix("_mom")
        metric.update(unit="元", source_metric_code=base, base_name=base,
                      value_basis="较上月" if metric["code"].endswith("_mom") else "当日数")
    for atom in source["evidence_items"]:
        if atom["type"] == "fact":
            atom["unit"] = "元"
    refs = ["total", "total_mom", "personal_mom"]
    result = report("余额{{total}}，总额变动{{total_mom}}，个人存款变动{{personal_mom}}。",
                    source=source, explicit_comparison_values=True, value_refs=refs,
                    presentation={"profile": "diagnostic"})["report"]
    assert [(mark["text"], mark["direction"]) for mark in result["presentation"]["changes"]] == [
        ("31万元", "down"), ("42万元", "up"),
    ]
    for mark in result["presentation"]["changes"]:
        assert result["summary"][mark["start"]:].startswith(mark["text"])


def test_change_reference_renders_one_verified_direction_per_value():
    source = evidence("-31", "42")
    for item in source["metric_descriptors"]:
        item["unit"] = "元"
    text = ("总额较上月减少{{total_mom|change}}；个人存款较上月增加{{personal_mom|change}}。"
            "比较增加、减少的分项。")
    result = report(text, source=source)["report"]
    summary = "总额较上月减少31元；个人存款较上月增加42元。比较增加、减少的分项。"
    assert result["summary"] == summary
    assert result["presentation"]["changes"] == [
        {"start": summary.index("31元"), "text": "31元", "direction": "down"},
        {"start": summary.index("42元"), "text": "42元", "direction": "up"},
    ]


def test_change_reference_preserves_direction_on_the_previous_line():
    result = report("对公存款减少\n{{personal_mom|change}}。", source=evidence("-31", "42"))
    assert result["report"]["summary"] == "对公存款减少\n增加42元。"


@pytest.mark.parametrize("value", ["2", "0"])
def test_conflicting_direction_is_returned_to_the_author_without_swapping_verbs(value):
    with pytest.raises(ApplicationError) as error:
        report("总额较上月减少**{{total_mom|change}}**。", source=evidence(value))
    assert error.value.code == "ANALYSIS_REPORT_NUMBER"


def test_only_the_bound_change_is_marked_after_removing_a_duplicate_scope_paragraph():
    source = evidence("-31")
    source["metric_descriptors"][1]["unit"] = "元"
    scope = report("余额{{total}}。", source=source)["report"]["presentation"]["scope"]
    text = scope + "\n\n较上月减少{{total_mom|signed}}，复核{{total_mom|change}}。"
    result = report(text, source=source)["report"]
    assert result["summary"] == "较上月减少31元，复核减少31元。"
    assert result["presentation"]["changes"] == [
        {"start": result["summary"].rindex("31元"), "text": "31元", "direction": "down"},
    ]


@pytest.mark.parametrize(("unit", "encoding", "atom_type", "kind", "magnitude"), [
    ("户", None, "fact", "count", "3户"),
    ("%", "percent", "fact", "ratio", "3%"),
    ("%", "percent", "calculation", "ratio", "3个百分点"),
])
def test_change_marks_follow_the_formal_unit_of_count_rate_and_calculated_differences(
    unit, encoding, atom_type, kind, magnitude,
):
    source = evidence("-3")
    metric = source["metric_descriptors"][1]
    role = "rate" if atom_type == "fact" and unit == "%" else "difference"
    metric.update(unit=unit, value_encoding=encoding,
                  analysis_hint={"comparison": "mom", "comparison_role": role})
    atom = source["evidence_items"][1]
    atom.update(type=atom_type, unit=unit, value_encoding=encoding, display="-3" + unit)
    if atom_type == "calculation":
        current = source["evidence_items"][0]
        current.update(value="12", display="12%", unit=unit, value_encoding=encoding)
        source["metric_descriptors"][0].update(unit=unit, value_encoding=encoding)
        source["actual_dates"].append("2026-07-27")
        previous = dict(current, ref="previous", date="2026-07-27", value="15", display="15%")
        source["evidence_items"].append(previous)
        atom.update(name="difference", input_refs=["total", "previous"],
                    metric_code=current["metric_code"], metric_name=current["metric_name"])
    result = report("较上月{{total_mom|change}}。", source=source,
                    value_formats=[{"ref": "total_mom", "kind": kind}])["report"]
    assert result["summary"] == "较上月减少" + magnitude + "。"
    assert result["presentation"]["changes"] == [
        {"start": 5, "text": magnitude, "direction": "down"},
    ]


def test_unknown_percentage_encoding_cannot_be_displayed_as_verified_ratio():
    source = ratio_evidence()
    source["metric_descriptors"][-1].pop("value_encoding")
    with pytest.raises(ApplicationError) as caught:
        report("个人存款占比{{personal_ratio}}。", source=source)
    assert caught.value.code == "ANALYSIS_REPORT_NUMBER"


@pytest.mark.parametrize(("unit", "raw"), [("元", "0.123456789"), ("万元", "0.123456789"), ("亿元", "0.123456789")])
def test_catalog_source_unit_requested_in_report_retains_exact_amount(unit, raw):
    source = evidence()
    source.update(execution_mode="inquiry")
    source["metric_descriptors"][0].update(unit=unit)
    source["evidence_items"][0].update(unit=unit, value=raw, display=raw + unit)
    result = report("原值为{{total}}" + unit + "。", source=source, explicit_comparison_values=True,
                    value_formats=[{"ref": "total", "kind": "raw"}])
    assert result["report"]["summary"] == "原值为" + raw + unit + "。"


def test_unconfirmed_catalog_percentage_shows_exact_source_only_on_signed_reference():
    source = ratio_evidence()
    metric = source["metric_descriptors"][-1]
    metric.pop("value_encoding")
    source["evidence_items"][-1]["value"] = "0.752246804567"
    options = dict(source=source, value_formats=[{"ref": "personal_ratio", "kind": "ratio"}])
    result = report("源值为{{personal_ratio|signed}}。", **options)
    assert "0.752246804567" in result["report"]["summary"] and "待确认" in result["report"]["summary"]
    with pytest.raises(ApplicationError):
        report("源值为{{personal_ratio|signed}}%。", **options)


def test_structured_reference_rejects_a_conflicting_adjacent_display_unit():
    source = evidence()
    source["metric_descriptors"][0].update(unit="户")
    source["evidence_items"][0].update(unit="户", display="100户")
    with pytest.raises(ApplicationError) as caught:
        report("数量为{{total}}元。", source=source, value_formats=[{"ref": "total", "kind": "count"}])
    assert caught.value.code == "ANALYSIS_REPORT_FORMAT"


@pytest.mark.parametrize(
    "body", ["余额为--100元。", "余额为++100元。", "余额为100元{{personal|cite}}。"]
)
def test_full_quantity_and_explicit_source_are_validated_in_table(body):
    with pytest.raises(ApplicationError) as caught:
        report("| 指标 | 数值 |\n|---|---|\n| 余额 | " + body + " |")
    assert caught.value.code == "ANALYSIS_REPORT_NUMBER"


@pytest.mark.parametrize(
    "body",
    [
        "个人存款占比超过四分之三{{personal_ratio|cite}}。",
        "个人存款占比高于75%{{personal_ratio|cite}}。",
        "个人存款占比不低于75%{{personal_ratio|cite}}。",
        "个人存款占比不足八成{{personal_ratio|cite}}。",
    ],
)
def test_natural_comparison_preserves_source_without_lexical_judgment(body):
    result = report(body, source=ratio_evidence())
    assert result["report"]["summary"] == body.replace("{{personal_ratio|cite}}", "")
    assert "personal_ratio" in result["report"]["body_evidence"][0]["evidence_refs"]


def test_quantity_comparison_uses_explicit_reference_before_resolving_ambiguity():
    source = ratio_evidence()
    source["org_codes"].append("O2")
    source["org_names"].append("另一测试机构")
    source["evidence_items"].append(
        dict(
            source["evidence_items"][-1],
            ref="other_org_ratio",
            org_code="O2",
            org_name="另一测试机构",
            value="0.8",
            display="80%",
        )
    )
    result = report("1. 测试机构：个人存款占比超过75%{{personal_ratio|cite}}。", source=source)
    refs = result["report"]["body_evidence"][0]["evidence_refs"]
    assert "personal_ratio" in refs
    assert "other_org_ratio" not in refs


def test_unknown_growth_encoding_keeps_verified_comparisons_together_within_the_same_scope():
    source = evidence("-30000", "50000")
    day, base = "2026-08-27", "净收入金额"
    descriptors = {m["code"]: m for m in source["metric_descriptors"]}
    facts = {a["ref"]: a for a in source["evidence_items"] if a["type"] == "fact"}
    for code, basis in [
        ("total", "当日数"), ("total_mom", "较同期"),
        ("personal_mom", "较上月"), ("personal", "较同期增幅"),
    ]:
        descriptors[code].update(name=base + basis, value_basis=basis, base_name=base,
                                 unit="%" if code == "personal" else "元", source_metric_code="total",
                                 source_amount_base_code="total")
        facts[code].update(metric_name=base + basis, unit=descriptors[code]["unit"])
    facts["personal"].update(value="-0.0326587", display="-0.0326587")
    formats = [
        {"ref": ref, "kind": "ratio" if ref == "personal" else "money"}
        for ref in ("total", "personal_mom", "total_mom", "personal")
    ]
    options = dict(source=source, value_formats=formats, explicit_comparison_values=True,
                   value_refs=[f["ref"] for f in formats])
    draft = ("净收入{{total}}。较上月减少{{personal_mom}}，较同期增加{{total_mom}}。"
             "增幅为{{personal}}，即增长3.26%。原因是投资收益增长。")
    result = report(draft, **options)
    lines = result["report"]["summary"].split("\n\n")
    assert any(base in line and "较同期减少3万元" in line and "较上月增加5万元" in line for line in lines)
    assert not any(x in result["public_answer"] for x in ["增长3.26%", "原因是投资收益", "较同期增加"])
    assert "-0.0326587" in result["public_answer"] and "编码待确认" in result["public_answer"]
    group = next(p for p in result["report"]["body_evidence"] if "total_mom" in p["evidence_refs"])
    assert set(group["evidence_refs"]) == {"total", "personal_mom", "total_mom"}
    source["actual_dates"].append("2026-07-31")
    facts["personal_mom"]["date"] = "2026-07-31"
    result = report(draft, **options)
    lines = result["report"]["summary"].split("\n\n")
    assert any(day in line and "较同期减少3万元" in line and "较上月" not in line for line in lines)
    assert any("2026-07-31" in line and "较上月增加5万元" in line and "较同期" not in line for line in lines)

    # 同一机构的异期分项可以作为观察线索，不能据此确认本期原因。
    descriptors["personal_mom"].update(base_name="利息净收入金额", source_metric_code="interest",
                                       source_amount_base_code="interest")
    source["metric_descriptors"].append(dict(
        descriptors["total"], code="interest", binding_ref="b-interest", name="利息净收入金额当日数",
        base_name="利息净收入金额", source_metric_code="interest",
    ))
    source["plan"]["steps"][0]["metric_refs"].append("b-interest")
    split = report(draft, **options)["report"]["summary"]
    assert "利息净收入金额较上月增加5万元" in split
    assert "2026-07-31" in split and "2026-08-27" in split
    assert "原因是投资收益" not in split

    # 比较基准、机构和日期都相同，才可以据两项实际差额说明同向或反向。
    descriptors["personal_mom"].update(value_basis="较同期", name="利息净收入金额较同期")
    facts["personal_mom"].update(date=day, value="-50000", metric_name="利息净收入金额较同期")
    result = report(draft, **options)
    summary = result["report"]["summary"]
    assert "利息净收入金额较同期也减少5万元" in summary
    linked = next(p for p in result["report"]["body_evidence"] if "personal_mom" in p["evidence_refs"])
    assert {"total_mom", "personal_mom"} <= set(linked["evidence_refs"])
    diagnosis = report(draft, presentation={"profile": "diagnostic"}, **options)["report"]
    assert "同向变化可作为核查线索" not in diagnosis["summary"]
    assert "无法确认具体原因" in diagnosis["summary"]
    assert "无法确认具体原因" not in summary
    assert {"total_mom", "personal_mom"} <= set(diagnosis["body_evidence"][-1]["evidence_refs"])
    facts["personal_mom"].update(value="50000")
    assert "较同期也" not in report(draft, **options)["report"]["summary"]
    facts["personal_mom"].update(value="-50000", date="2026-07-31")
    summary = report(draft, **options)["report"]["summary"]
    assert "较同期也" not in summary and "原因" not in summary


@pytest.mark.parametrize("with_formats", [False, True])
@pytest.mark.parametrize("fallback", [False, True])
def test_diagnostic_cannot_claim_a_cause_from_only_observed_amounts(with_formats, fallback):
    source = evidence("-147035000", "-188791200")
    source["actual_dates"].append("2026-07-31")
    facts = {atom["ref"]: atom for atom in source["evidence_items"] if atom["type"] == "fact"}
    source["execution_mode"] = "inquiry"
    metrics = {m["code"]: m for m in source["metric_descriptors"]}
    for ref, base, day, basis, base_code in [
        ("total", "净收入金额", "2026-08-27", "当日数", "total"),
        ("total_mom", "净收入金额", "2026-08-27", "较同期", "total"),
        ("personal_mom", "投资收益金额", "2026-07-31", "较同期", "investment"),
    ]:
        metrics[ref].update(name=base + basis, value_basis=basis, base_name=base,
                            unit="元", source_metric_code=base_code,
                            source_amount_base_code=base_code)
        facts[ref].update(date=day, unit="元", metric_name=base + basis)
    refs = ["total", "total_mom", "personal_mom"]
    options = dict(source=source, explicit_comparison_values=True, fallback=fallback,
                   value_formats=[{"ref": ref, "kind": "money"} for ref in refs] if with_formats else [])
    body = ("净收入为{{total}}，同比减少{{total_mom|signed}}。"
            "主因是投资收益同比减少{{personal_mom|signed}}。")
    result = report("" if fallback else body, **options, value_refs=refs, focus_refs=refs if fallback else [],
                    presentation={"profile": "diagnostic"})
    answer = result["public_answer"]
    assert "主因是" not in answer and "减少-" not in answer and "同向变化" not in answer
    assert "较同期减少14,703.5万元" in answer and "2026-07-31" in answer
    assert "无法确认具体原因" in answer
    if not fallback and with_formats:
        diagnosis = {"profile": "diagnostic"}
        with pytest.raises(ApplicationError) as missing:
            report("主因是投资收益减少。", source=source, preview=True, presentation=diagnosis)
        assert missing.value.details["reason"] == "missing_body_reference"
        preview = report(body, **options, preview=True, presentation=diagnosis)
        assert preview["requires_full_summary"] and "主因是" not in preview["preview_text"]
        money = [{"ref": "total", "kind": "money"}]
        balance = "先看本行净收入金额{{total}}。"
        single = report(balance, source=source, value_formats=money)["report"]["summary"]
        assert single.startswith("先看本行净收入金额") and "投资收益" not in single
        assert report(balance, source=source, value_formats=money, preview=True)["preview_text"] == single
        unsupported = "投资收益下跌直接导致净收入为{{total}}。"
        protected = report(unsupported, source=source, value_formats=money, presentation=diagnosis)
        assert "直接导致" not in protected["report"]["summary"] and "无法确认具体原因" in protected["report"]["summary"]
        # 草稿逐句到达。后到的比较事实可以补充当期值，不能改写或移动已播出的句子。
        preview_text = ""
        for sequence in (["total"], ["total", "personal_mom"], ["total", "personal_mom", "total_mom"]):
            draft = "。".join("{{" + ref + "|signed}}" for ref in sequence) + "。"
            selected = [{"ref": ref, "kind": "money"} for ref in sequence]
            arguments = dict(source=source, value_refs=sequence, value_formats=selected, presentation=diagnosis)
            text = report(draft, **arguments, preview=True)["preview_text"]
            assert text.startswith(preview_text) and text
            preview_text = text
        assert report(draft, **arguments)["report"]["summary"].startswith(preview_text)
        delta = "同比变化{{total_mom|change}}。"
        delta_format = [{"ref": "total_mom", "kind": "money"}]
        final_delta = report(delta, source=source, value_formats=delta_format)["report"]["summary"]
        assert final_delta == "同比变化减少14,703.5万元。"
        assert report(delta, source=source, value_formats=delta_format, preview=True)["preview_text"] == final_delta


def test_single_observation_date_is_displayed_consistently_in_preview_and_final():
    text = "截至2026-08-27，余额为{{total}}。"
    final = report(text)["report"]["summary"]
    assert final == "余额为100元。"
    assert report(text, preview=True)["preview_text"] == final


@pytest.mark.parametrize(("value", "encoding", "role", "expected"), [
    ("-0.0043763095", "ratio", "difference", "较同期下降（比值-0.0044）"),
    ("0.0043763095", "ratio", "difference", "较同期上升（比值0.0044）"),
    ("0", "ratio", "difference", "较同期持平（比值0）"),
    ("-0.0043763095", None, "difference", "较同期为原值-0.0043763095，比例口径待确认"),
    ("-0.0043763095", "ratio", None, "较同期为比值-0.0044"),
])
def test_observed_ratio_difference_preserves_source_scale_and_verified_direction(value, encoding, role, expected):
    source = evidence(value)
    metric = next(item for item in source["metric_descriptors"] if item["code"] == "total_mom")
    metric.update(name="不良贷款比率较同期", value_policy="source_raw_v1", quantity_kind="ratio", source_value_encoding=encoding,
                  base_name="不良贷款比率", value_basis="较同期", analysis_hint={"comparison": "yoy", "comparison_role": role})
    atom = next(item for item in source["evidence_items"] if item["ref"] == "total_mom")
    atom.update(value_policy="source_raw_v1", display=value, metric_name=metric["name"])
    result = report("{{total_mom|signed}}。", source=source, value_refs=["total_mom"],
                    value_formats=[{"ref": "total_mom", "kind": "ratio"}], presentation={"profile": "diagnostic"})
    assert "不良贷款比率" + expected in result["report"]["summary"]
    assert result["report"]["body_evidence"][0]["evidence_refs"] == ["total_mom"]


@pytest.mark.parametrize(("value", "direction"), [("-31", "减少"), ("0", "持平"), ("0.0000003", "增加")])
def test_direction_only_uses_the_signed_fact_and_selected_baseline(value, direction):
    source = evidence(value, "91")
    body = "各项存款余额较上月{{total_mom|direction}}。"
    final = report(body, source=source)["report"]
    assert direction in final["summary"] and "元" not in final["summary"]
    assert final["body_evidence"][0]["evidence_refs"] == ["total_mom"]
    assert report(body, source=source, preview=True)["preview_text"] == final["summary"]
    recovered = report("{{total_mom|direction}}", source=source, fallback=True, focus_refs=["total_mom"])
    assert "各项存款余额较上月" + direction in recovered["report"]["summary"]
    assert "元" not in recovered["report"]["summary"]


def test_a_balance_cannot_supply_a_comparison_direction():
    with pytest.raises(ApplicationError) as error:
        report("各项存款{{total|direction}}。")
    assert error.value.code == "ANALYSIS_REPORT_NUMBER"


@pytest.mark.parametrize("punctuation", ["", "。"])
@pytest.mark.parametrize("use_judgment", [True, False])
def test_a_citation_to_a_comparison_cannot_certify_a_contradiction_or_cause(use_judgment, punctuation):
    source = evidence("-31", "91")
    source["execution_mode"] = "inquiry"
    ref = source["verified_findings"]["items"][0]["ref"] if use_judgment else "total_mom"
    summary = "先看已核实的期末余额{{total}}。\n\n清收直接导致各项存款较上月增加" + punctuation + "{{" + ref + "|cite}}。"
    answer = report(summary, source=source)["report"]
    assert answer["summary"].startswith("先看已核实的期末余额100元。")
    assert "各项存款余额较上月减少" in answer["summary"]
    assert all(word not in answer["summary"] for word in ["直接导致", "增加", "31元", "个人存款"])
    assert "total_mom" in answer["body_evidence"][1]["evidence_refs"]


def test_diagnostic_direction_only_does_not_reinsert_the_amount():
    source = evidence("-31", "91")
    source["execution_mode"] = "inquiry"
    options = dict(source=source, presentation={"profile": "diagnostic"}, value_refs=["total_mom"])
    draft = "清收直接导致存款{{total_mom|direction}}。"
    answer = report(draft, **options)["report"]["summary"]
    assert "较上月减少" in answer and "无法确认具体原因" in answer
    assert "直接导致" not in answer and "31元" not in answer


def test_chart_values_require_displayed_numbers_bound_to_their_facts():
    summary = "范围见来源{{total|cite}}，当前个人存款60元{{personal|cite}}。"
    result = report(summary)
    assert result["report"]["body_evidence"][0]["chart_refs"] == ["personal"]


@pytest.mark.parametrize("status", ["missing", "unverified"])
def test_common_date_preview_rebuilds_each_latest_value_once(status):
    source = evidence()
    source.update(execution_mode="inquiry", common_date_status=status)
    source["actual_dates"].append("2026-07-31")
    personal = next(atom for atom in source["evidence_items"] if atom["ref"] == "personal")
    personal["date"] = "2026-07-31"
    first = "各项存款{{total}}。"
    complete = first + "\n\n个人存款{{personal}}。"
    initial = report(first, source=source, preview=True)
    preview = report(complete, source=source, preview=True)
    assert initial.get("requires_full_summary") and preview.get("requires_full_summary")
    assert initial["preview_text"] == preview["preview_text"]
    assert preview["preview_text"] == report(complete, source=source)["report"]["summary"]
    assert preview["preview_text"].count("截至2026-07-31") == 1
    assert preview["preview_text"].count("截至2026-08-27") == 1
    assert set(preview["body_evidence"][1]["evidence_refs"]) == {
        "total", "total_mom", "personal", "corporate",
    }


def test_empty_result_preview_is_one_authorized_disclosure():
    from test_inquiry_empty_delivery import empty_delivery

    from ask_metric.application.analysis_report import compose_analysis_report

    _, service, request, _ = empty_delivery()
    request.fallback = False
    request.preview = True
    request.summary = "没有存款。"
    result = compose_analysis_report(service, object(), request)
    assert result.get("requires_full_summary")
    assert request.summary not in result["preview_text"]
    assert "未取得可用数值" in result["preview_text"]
    service.tasks.get_task_result.assert_called_once()


def test_diagnostic_with_verified_direction_and_no_value_refs_only_delivers_observations():
    source = evidence("-31")
    finding = source["verified_findings"]["items"][0]["ref"]
    body = "结论是清收直接导致变化。{{" + finding + "}}"
    answer = report(body, source=source, presentation={"profile": "diagnostic"})["report"]
    assert "直接导致" not in answer["summary"] and "较上月减少" in answer["summary"]
    assert "无法确认具体原因" in answer["summary"] and "31元" not in answer["summary"]


def test_topic_document_uses_the_visible_heading_after_date_normalization():
    draft = "# 存款分析报告（截至2026-08-27）\n\n余额为{{total}}。"
    result = report(draft, presentation={"document_kind": "report"})["report"]
    assert result["presentation"]["document_title"] == "存款分析报告"
    assert result["summary"] == "# 存款分析报告\n\n余额为100元。"
    assert "document_title" not in report(draft)["report"]["presentation"]


@pytest.mark.parametrize("use_direction", [False, True])
def test_projected_topic_document_keeps_only_supported_observations_and_a_neutral_title(use_direction):
    source = evidence("-31")
    ref = source["verified_findings"]["items"][0]["ref"] if use_direction else "personal"
    draft = "# 清收直接导致存款下跌\n\n清收直接导致变化。{{" + ref + "}}"
    options = dict(source=source, presentation={"document_kind": "report", "profile": "diagnostic"})
    result = report(draft, **options)["report"]
    title = result["presentation"]["document_title"]
    assert result["summary"].startswith("# " + title + "\n\n")
    assert title.endswith("分析报告")
    assert "清收直接导致" not in result["summary"]
    assert "无法确认具体原因" in result["summary"]
    assert result["body_evidence"][0]["evidence_refs"] == []
    assert result["body_evidence"][1]["evidence_refs"]
    preview = report(draft, preview=True, **options)
    assert preview.get("requires_full_summary")
    assert result["summary"].startswith(preview["preview_text"])


def test_recovered_document_does_not_reissue_a_requested_report_title():
    result = report("# 专题报告\n\n{{total}}", fallback=True, focus_refs=["total"],
                    presentation={"document_kind": "report"})["report"]
    assert "document_title" not in result["presentation"]


def test_recovery_can_deliver_a_balance_with_one_comparison_direction():
    options = dict(source=evidence("-31"), fallback=True, focus_refs=["total_mom", "personal"])
    answer = report("{{total_mom|direction}}{{personal}}", **options)["report"]["summary"]
    assert "较上月减少" in answer and "60元" in answer and "31元" not in answer


def test_formatted_formal_comparison_with_legacy_unsigned_placeholder_recovers_the_fact():
    source = evidence("-31")
    source["execution_mode"] = "inquiry"
    atom = next(a for a in source["evidence_items"] if a["ref"] == "total_mom")
    metric = next(m for m in source["metric_descriptors"] if m["code"] == "total_mom")
    metric.update(value_policy="source_raw_v1", source_amount_base_code="total", base_name="各项存款余额")
    atom.update(value_policy="source_raw_v1")
    result = report("各项存款变动完全源自清收，同比增加{{total_mom}}。", source=source,
                    explicit_comparison_values=True, value_formats=[{"ref": "total_mom", "kind": "money"}])
    summary = result["report"]["summary"]
    assert "各项存款余额较上月减少" in summary and "完全源自" not in summary and "同比" not in summary


def test_withdrawing_one_fact_keeps_direction_selection_for_the_remaining_fact():
    source = evidence("-31", "91")
    source["withdrawn_refs"] = ["personal_mom"]
    source["evidence_items"] = [a for a in source["evidence_items"] if "personal_mom" not in
                                [a["ref"], *a.get("input_refs", [])]]
    answer = report("{{total_mom|direction}}{{personal_mom|direction}}", source=source,
                    fallback=True, focus_refs=["total_mom", "personal_mom"])["report"]["summary"]
    assert "较上月减少" in answer and "31元" not in answer and "91元" not in answer


def unconfirmed_comparison_source():
    source = evidence("-0.031")
    metric = next(m for m in source["metric_descriptors"] if m["code"] == "total_mom")
    metric.update(name="拨备覆盖比率较同期", quantity_kind="ratio", value_basis="较同期",
                  value_policy="source_raw_v1", source_value_encoding=None,
                  analysis_hint={"comparison_role": "difference", "comparison": "yoy"})
    atom = next(a for a in source["evidence_items"] if a["ref"] == "total_mom")
    atom.update(value_policy="source_raw_v1", metric_name=metric["name"], display=atom["value"])
    return source


@pytest.mark.parametrize("mode", ["direction", "change"])
@pytest.mark.parametrize("location", ["summary", "section", "table", "heading"])
def test_unconfirmed_comparison_cannot_sign_a_draft_with_converted_percentage_points(mode, location):
    comparison = "{{total_mom|" + mode + "}}"
    invalid = "拨备覆盖比率下降" + comparison + "，表明风险抵补能力减弱。"
    summary = "# 贷款质量报告\n\n余额为{{total}}。\n\n较同期变动值对应约-3.1个百分点，但口径尚未确认。"
    if location == "table":
        summary += "\n\n| 指标 | 同比变化 |\n|---|---|\n| 拨备覆盖比率 | " + comparison + " |"
    if location == "summary":
        summary += "\n\n" + invalid
    sections = []
    if location in {"section", "heading"}:
        sections = [{"title": invalid if location == "heading" else "拨备情况",
                     "text": invalid if location == "section" else "数值为{{total}}。",
                     "evidence_refs": ["total_mom"] if location == "section" else ["total"]}]
    with pytest.raises(ApplicationError) as error:
        report(summary, source=unconfirmed_comparison_source(), sections=sections,
               presentation={"document_kind": "report"}, value_formats=[{"ref": "total_mom", "kind": "ratio"}])
    assert error.value.code == "ANALYSIS_REPORT_NUMBER"
    assert all(text in error.value.message for text in ["拨备覆盖比率较同期", "原值", "-0.031",
                                                       "口径待确认", "|signed", "百分点"])


def test_corrected_report_can_show_the_unconfirmed_comparison_as_a_signed_raw_value():
    draft = "# 贷款质量报告\n\n拨备覆盖比率较同期为{{total_mom|signed}}。"
    result = report(draft, source=unconfirmed_comparison_source(), presentation={"document_kind": "report"},
                    value_formats=[{"ref": "total_mom", "kind": "ratio"}])["report"]
    assert result["presentation"]["document_title"] == "贷款质量报告"
    assert "原值-0.031，比例口径待确认" in result["summary"] and "百分点" not in result["summary"]


@pytest.mark.parametrize(("value", "directions"), [
    ("0.00019", ("增加0.02个百分点", "上升0.02个百分点")),
    ("-0.00019", ("减少0.02个百分点", "下降0.02个百分点")),
    ("0", ("持平",)),
])
def test_confirmed_ratio_difference_uses_its_signed_direction_without_a_format_override(value, directions):
    source = evidence(comparison="10000", personal_comparison=value)
    source["execution_mode"] = "inquiry"
    ratio = next(metric for metric in source["metric_descriptors"] if metric["code"] == "personal_mom")
    ratio.update(name="不良贷款比率较同期", unit="%", value_encoding="ratio", value_basis="较同期",
                 analysis_hint={"comparison_role": "difference", "comparison": "yoy"})
    facts = {atom["ref"]: atom for atom in source["evidence_items"]}
    facts["personal_mom"].update(metric_name=ratio["name"], unit="%", display=value)
    facts["total_mom"]["unit"] = "元"

    options = dict(source=source, explicit_comparison_values=True)
    draft = "不良贷款比率较同期上升{{personal_mom}}，可结合贷款规模观察。"
    if value != "0.00019":
        with pytest.raises(ApplicationError) as error:
            report(draft, **options)
        assert error.value.code == "ANALYSIS_REPORT_NUMBER"
        draft = draft.replace("上升{{personal_mom}}", "{{personal_mom|change}}")
    for body in ("存款余额较上月增加{{total_mom}}，" + draft, draft):
        answer = report(body, **options)["report"]["summary"]
        assert any("不良贷款比率较同期" + direction in answer for direction in directions)
        if body == draft:
            assert "可结合贷款规模观察" in answer
        assert report(body, preview=True, **options)["preview_text"] == answer


@pytest.mark.parametrize("raw_policy", [True, False])
def test_unscaled_official_difference_supports_direction_without_percentage_points(raw_policy):
    source = evidence("-0.0994000000")
    metric = next(item for item in source["metric_descriptors"] if item["code"] == "total_mom")
    metric.update(name="拨备覆盖比率较同期", value_basis="较同期", quantity_kind="ratio",
                  unit=None if raw_policy else "%")
    atom = next(item for item in source["evidence_items"] if item["ref"] == "total_mom")
    atom.update(metric_name=metric["name"], display=atom["value"])
    if raw_policy:
        atom["value_policy"] = metric["value_policy"] = "source_raw_v1"
    source["evidence_items"] = [item for item in source["evidence_items"] if item["type"] == "fact"]
    attach_analysis_findings(source)
    finding = next(f for f in source["verified_findings"]["items"]
                   if atom["ref"] in f["evidence_refs"])
    source["execution_mode"] = "inquiry"
    for ref in ("{{total_mom|direction}}", "{{" + finding["ref"] + "}}"):
        draft = "扩张导致拨备变化" + ref + "。"
        result = report(draft, source=source)
        summary = result["report"]["summary"]
        assert "拨备覆盖比率较同期减少" in summary
        assert "导致" not in summary and "百分点" not in summary
        assert "暂不用于分析" not in " ".join(result["gaps"])
        preview = report(draft, source=source, preview=True)["preview_text"]
        assert "拨备覆盖比率较同期减少" in preview and summary.startswith(preview)
    table = "| 指标 | 同比 |\n|---|---|\n| 拨备覆盖比率 | 9.94个百分点{{total_mom|cite}} |"
    with pytest.raises(ApplicationError):
        report(table, source=source)


@pytest.mark.parametrize("literal", ["-3.1%", "-3.1个百分点", "3.2个百分点"])
def test_unscaled_difference_accepts_direction_and_checks_separately_stated_magnitude(literal):
    source = evidence("-0.031", "0.031")
    source["execution_mode"] = "inquiry"
    unscaled = next(m for m in source["metric_descriptors"] if m["code"] == "total_mom")
    unscaled.update(name="拨备覆盖比率较同期", quantity_kind="ratio", value_basis="较同期",
                    unit="%", value_encoding=None)
    known = next(m for m in source["metric_descriptors"] if m["code"] == "personal_mom")
    known.update(name="不良贷款比率较同期", unit="%", value_basis="较同期", value_encoding="ratio",
                 analysis_hint={"comparison_role": "difference", "comparison": "yoy"})
    facts = {atom["ref"]: atom for atom in source["evidence_items"] if atom["type"] == "fact"}
    facts["total_mom"].update(metric_name=unscaled["name"], unit="%", display="-0.031")
    facts["personal_mom"].update(metric_name=known["name"], unit="%", display="3.1个百分点")
    options = dict(source=source, explicit_comparison_values=True, presentation={"document_kind": "report"},
                   value_formats=[{"ref": "total_mom", "kind": "ratio"}])
    draft = "# 贷款质量报告\n\n拨备覆盖比率较同期{{total_mom|direction}}。"
    assert "拨备覆盖比率较同期减少" in report(draft, **options)["report"]["summary"]
    with pytest.raises(ApplicationError) as error:
        report(draft + "\n\n较同期变动值约" + literal + "。", **options)
    assert error.value.code == "ANALYSIS_REPORT_NUMBER"
    supported = draft + "不良贷款比率较同期增加3.1个百分点{{personal_mom|cite}}。"
    result = report(supported, **options)["report"]["summary"]
    assert "拨备覆盖比率较同期减少" in result and "3.1个百分点" in result


@pytest.mark.parametrize("role", ["rate", None])
def test_unknown_ratio_encoding_without_a_formal_difference_rejects_direction(role):
    source = evidence("-0.031")
    atom = next(a for a in source["evidence_items"] if a["ref"] == "total_mom")
    metric = next(m for m in source["metric_descriptors"] if m["code"] == "total_mom")
    metric.update(quantity_kind="ratio", value_policy="source_raw_v1", source_value_encoding=None,
                  analysis_hint={"comparison_role": role, "comparison": "yoy"})
    atom.update(value_policy="source_raw_v1")
    with pytest.raises(ApplicationError) as error:
        report("同比{{total_mom|direction}}。", source=source)
    assert error.value.code == "ANALYSIS_REPORT_NUMBER"


def test_recovery_of_cited_extent_shows_only_the_bound_magnitude_and_verified_direction():
    source = evidence("-31", "91")
    draft = "清收造成增长31元{{total_mom|cite}}。另参考个人余额{{personal|cite}}。"
    result = report(draft, source=source, fallback=True, focus_refs=["total_mom", "personal"])["report"]
    assert "各项存款余额较上月减少31元" in result["summary"] and "清收" not in result["summary"]
    assert "60元" not in result["summary"]
    assert result["body_evidence"][0].get("chart_refs", result["body_evidence"][0]["evidence_refs"]) == ["total_mom"]


def test_late_comparison_citation_does_not_replace_an_earlier_sourced_sentence():
    source = evidence("-31")
    prefix = "先看本行已经核实的期末余额{{total}}。"
    first = report(prefix, source=source, preview=True)["preview_text"]
    draft = prefix + "总额增加归功于清收。{{total_mom|cite}}"
    answer = report(draft, source=source)["report"]["summary"]
    assert answer.startswith(first) and "较上月减少" in answer and "清收" not in answer
    assert report(draft, source=source, preview=True)["preview_text"] == answer


def test_recovery_keeps_bound_value_before_cite_when_another_fact_is_withdrawn():
    source = evidence("-31", "91")
    source["withdrawn_refs"] = ["personal_mom"]
    source["evidence_items"] = [a for a in source["evidence_items"] if "personal_mom" not in
                                [a["ref"], *a.get("input_refs", [])]]
    draft = "个人存款为60元{{personal|cite}}，另项变化{{personal_mom|direction}}。"
    result = report(draft, source=source, fallback=True, focus_refs=["personal", "personal_mom"])
    assert "60元" in result["report"]["summary"] and "91元" not in result["report"]["summary"]


def test_diagnostic_gap_is_a_limit_and_does_not_license_a_cause():
    source = evidence()
    source["execution_mode"] = "inquiry"
    source["evidence_items"].append({"ref": "missing", "type": "gap", "display": "同期明细未取得。"})
    result = report("清收导致余额达到{{total}}。{{missing}}", source=source,
                    presentation={"profile": "diagnostic"})["report"]["summary"]
    assert "清收导致" not in result
    assert "100元" in result and "同期明细未取得" in result and "无法确认具体原因" in result


@pytest.mark.parametrize("preview", [True, False])
def test_equivalent_amount_note_uses_the_reference_precision(preview):
    source = evidence()
    source["execution_mode"] = "inquiry"
    source["metric_descriptors"][0].update(unit="元")
    source["evidence_items"][0].update(unit="元", value="123456700", display="1.23亿元")
    options = dict(source=source, preview=preview, explicit_comparison_values=True,
                   value_formats=[{"ref": "total", "kind": "money", "unit": "万元"}])
    result = report("余额{{total}}（1.234567亿元，即12,345.67万元）。", **options)
    text = result["preview_text"] if preview else result["report"]["summary"]
    assert text == "余额12,345.67万元。"
    with pytest.raises(ApplicationError) as caught:
        report("余额{{total}}（1.23亿元，即12,345.67万元）。", **options)
    assert caught.value.code == "ANALYSIS_REPORT_NUMBER"
    assert "另有" in report("余额{{total}}（另有两项待审）。", **options)[
        "preview_text" if preview else "public_answer"
    ]


def same_value_two_orgs():
    source = evidence()
    source["execution_mode"] = "inquiry"
    source["org_codes"].append("O2")
    source["org_names"].append("另一测试机构")
    source["metric_descriptors"][0].update(unit="元")
    item = source["evidence_items"][0]
    item.update(unit="元", value="112340000", display="11,234万元")
    source["evidence_items"].append(
        dict(item, ref="second", org_code="O2", org_name="另一测试机构")
    )
    return source


@pytest.mark.parametrize("preview", [True, False])
def test_exact_org_metric_label_requires_its_own_fact(preview):
    options = dict(source=same_value_two_orgs(), preview=preview)
    text = "另一测试机构的各项存款余额当日数为 **{{total}}**（本期）。"
    with pytest.raises(ApplicationError) as caught:
        report(text, **options)
    assert caught.value.code == "ANALYSIS_REPORT_REFERENCE"
    report(text.replace("total", "second"), **options)
    report("与另一测试机构比较，测试机构的各项存款余额当日数为{{total}}。", **options)
    report("另一测试机构的各项存款余额当日数是{{total}}的同等水平，实际为{{second}}。", **options)
    report("若以另一测试机构为参照，测试机构为{{total}}。", **options)


@pytest.mark.parametrize("preview", [True, False])
def test_money_column_uses_reference_display_unit_and_row_identity(preview):
    options = dict(
        source=same_value_two_orgs(), preview=preview, explicit_comparison_values=True,
        value_formats=[
            {"ref": ref, "kind": "money", "unit": "万元"} for ref in ("total", "second")
        ],
    )
    table = (
        "| 机构 | 各项存款余额当日数（万元） |\n|---|---|\n"
        "| 测试机构 | {{total}} |\n| 另一测试机构 | {{second}} |"
    )
    report(table, **options)
    report(
        "| 机构 | 对照机构 | 各项存款余额当日数（万元） |\n|---|---|---|\n"
        "| 测试机构 | 另一测试机构 | {{second}} |", **options,
    )
    report(table.replace("（万元）", ""), **options)
    with pytest.raises(ApplicationError) as unit:
        report(table.replace("（万元）", "（元）"), **options)
    assert unit.value.code == "ANALYSIS_REPORT_FORMAT"
    with pytest.raises(ApplicationError) as organization:
        report(table.replace("{{second}}", "{{total}}"), **options)
    assert organization.value.code == "ANALYSIS_REPORT_REFERENCE"


@pytest.mark.parametrize("preview", [False, True])
def test_formal_change_label_keeps_qualifier_and_does_not_repeat_period(preview):
    source = evidence("-3")
    source["metric_descriptors"][1].update(
        name="存款余额（限定口径）较上月增量", base_name="存款余额",
    )
    source["evidence_items"][1]["metric_name"] = source["metric_descriptors"][1]["name"]
    result = report("变化{{total_mom|direction}}。", source=source, preview=preview)
    text = result["preview_text"] if preview else result["report"]["summary"]
    assert "存款余额（限定口径）较上月减少" in text
    assert "较上月增量较上月" not in text


def test_projected_comparisons_only_merge_identical_consecutive_evidence():
    result = report(
        "总额{{total_mom|direction}}。总额{{total_mom|direction}}。"
        "分项{{personal_mom|direction}}。另一个说明。总额{{total_mom|direction}}。",
        source=evidence("-3", "5"),
    )
    text = result["report"]["summary"]
    assert text.count("各项存款余额较上月减少") == 2
    assert text.count("个人存款余额较上月增加") == 1
