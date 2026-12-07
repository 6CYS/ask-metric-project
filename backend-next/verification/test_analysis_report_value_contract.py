"""精确引用和结构化展示保持事实边界；自然措辞保留来源关联。"""

import pytest
from test_analysis_report_claims import evidence, report

from ask_metric.core.errors import ApplicationError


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
    metric.update(value_policy="source_raw_v1", value_basis="当日数" if ref == "total" else "较同期")
    atom = next(item for item in source["evidence_items"] if item["ref"] == ref)
    atom.update(value_policy="source_raw_v1", value="-108365900.12300", display="-108365900.12300")
    result = report(body, source=source, explicit_comparison_values=True,
                    value_formats=[{"ref": ref, "kind": "money"}])
    assert result["report"]["summary"] == expected


def test_increase_wrapper_on_a_negative_signed_difference_requires_direction_from_the_reference():
    with pytest.raises(ApplicationError, match=r"\|change") as caught:
        report("较上月增加{{total_mom|signed}}。", source=evidence("-3"), explicit_comparison_values=True)
    assert caught.value.code == "ANALYSIS_REPORT_NUMBER"


def test_unknown_percentage_encoding_cannot_be_displayed_as_verified_ratio():
    source = ratio_evidence()
    source["metric_descriptors"][-1].pop("value_encoding")
    with pytest.raises(ApplicationError) as caught:
        report("个人存款占比{{personal_ratio}}。", source=source)
    assert caught.value.code == "ANALYSIS_REPORT_NUMBER"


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
                                 value_policy="source_raw_v1", source_metric_code="total",
                                 source_amount_base_code="total")
        facts[code].update(metric_name=base + basis, value_policy="source_raw_v1")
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
    assert "-0.0326587，比例口径待确认" in result["public_answer"]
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
    assert "同向变化" in diagnosis["summary"] and "无法确认具体原因" in diagnosis["summary"]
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
                            value_policy="source_raw_v1", source_metric_code=base_code,
                            source_amount_base_code=base_code)
        facts[ref].update(date=day, value_policy="source_raw_v1", metric_name=base + basis)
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
        with pytest.raises(ApplicationError) as missing:
            report("主因是投资收益减少。", source=source, preview=True)
        assert missing.value.details["reason"] == "missing_body_reference"
        preview = report(body, **options, preview=True)
        assert preview["requires_full_summary"] and "主因是" not in preview["preview_text"]
        ordinary = report(body, **options)["public_answer"]
        assert "主因是" not in ordinary and "减少-" not in ordinary and "无法确认具体原因" in ordinary
        single = report("先看本行净收入金额{{total}}。", source=source,
                        value_formats=[{"ref": "total", "kind": "money"}])["public_answer"]
        assert "先看本行净收入金额" in single and "具体原因" not in single
