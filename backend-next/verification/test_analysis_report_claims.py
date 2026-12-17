"""报告比较结论契约；合成证据只用于隔离校验测试。"""

from contextlib import nullcontext
from copy import deepcopy
from types import SimpleNamespace

import pytest

from ask_metric.application.analysis_report import AnalysisReportRequest, compose_analysis_report
from ask_metric.application.verified_findings import (
    attach_analysis_findings,
    attach_overview_findings,
)
from ask_metric.core.errors import ApplicationError


def observation(text, *refs, relation=None, measure="value"):
    note = {"text": text, "evidence_refs": list(refs)}
    if relation:
        note["comparisons"] = [
            {"input_refs": list(refs), "measure": measure, "relation": relation}
        ]
    return note


def evidence(comparison="3", personal_comparison=None):
    metrics = [
        ("total", "各项存款余额当日数", "100", None),
        ("total_mom", "各项存款余额较上月", comparison, "较上月"),
        ("personal", "个人存款余额当日数", "60", None),
        ("corporate", "对公存款余额当日数", "40", None),
    ]
    if personal_comparison is not None:
        metrics.append(("personal_mom", "个人存款余额较上月", personal_comparison, "较上月"))
    descriptors = [
        {"binding_ref": code, "code": code, "name": name, "value_basis": basis}
        for code, name, _value, basis in metrics
    ]
    atoms = [
        {
            "ref": code,
            "type": "fact",
            "value": value,
            "display": f"{value}元",
            "metric_code": code,
            "metric_name": name,
            "date": "2026-08-27",
            "org_code": "O1",
            "org_name": "测试机构",
        }
        for code, name, value, _ in metrics
    ]
    return attach_analysis_findings(
        {
            "run_ref": "run-1",
            "scope_id": "scope-1",
            "conversation_id": "session-1",
            "status": "succeeded",
            "org_codes": ["O1"],
            "org_names": ["测试机构"],
            "date_selection": "exact",
            "requested_start": "2026-08-27",
            "requested_end": "2026-08-27",
            "analysis_date": "2026-08-27",
            "checked_on": "2026-10-25",
            "actual_dates": ["2026-08-27"],
            "metric_descriptors": descriptors,
            "evidence_items": atoms,
            "plan": {
                "objective": "核实存款变化",
                "requirements": [{"id": "q1", "question": "存款如何变化"}],
                "steps": [
                    {
                        "id": "s1",
                        "method": "observe",
                        "answers": ["q1"],
                        "metric_refs": [code for code, *_ in metrics],
                    }
                ],
            },
            "gaps": [],
            "limitations": [],
            "defaults_applied": [],
            "observations": [],
            "rows": [],
            "columns": [],
            "tasks": [],
            "complete": True,
            "requirement_dispositions": [],
            "source_notice": "隔离测试证据",
        }
    )


def report(
    body, *, source=None, sections=None, fallback=False, fallback_summary=False, organizations=(), bindings=None,
    explicit_comparison_values=False, value_formats=(), value_refs=(), focus_refs=(), presentation=None, preview=False,
    concise_incomplete=False, requested_org_codes=(), interpretations=None,
    required_observations=(), preserve_valid_conclusions=False,
):
    source = source or evidence()
    semantics = SimpleNamespace(
        resolve=lambda _ref: None,
        source_bases={},
        items={
            item["code"]: SimpleNamespace(name=item["name"])
            for item in source["metric_descriptors"]
        },
    )
    service = SimpleNamespace(
        authorized_evidence=lambda _actor, _ref: deepcopy(source),
        semantics=lambda _actor, **_: semantics,
        tasks=SimpleNamespace(uow_factory=lambda: nullcontext(SimpleNamespace(
            organization_catalog=SimpleNamespace(list_enabled=lambda: organizations),
        ))),
    )
    return compose_analysis_report(
        service,
        object(),
        AnalysisReportRequest(
            run_refs=["run-1"],
            summary=body,
            fact_bindings=bindings or [],
            sections=sections or [],
            fallback=fallback,
            preserve_valid_conclusions=preserve_valid_conclusions,
            fallback_summary=fallback_summary,
            concise_incomplete=concise_incomplete,
            requested_org_codes=list(requested_org_codes),
            required_observations=list(required_observations),
            interpretations=interpretations,
            explicit_comparison_values=explicit_comparison_values,
            value_formats=list(value_formats),
            value_refs=list(value_refs), focus_refs=list(focus_refs), presentation=presentation, preview=preview,
        ),
    )


@pytest.mark.parametrize("body", [
    "存款余额保持增长，较上月多{{total_mom}}。",
    "从总量看存款变化为{{total_mom}}，个人存款余额为{{personal}}。",
    "存款增长的原因需要继续核实，现有比较结果为{{total_mom}}。",
])
def test_natural_business_narrative_does_not_require_fixed_direction_grammar(body):
    result = report(body)
    assert result["status"] == "succeeded"
    assert body.split("{{")[0] in result["report"]["summary"]
    assert not result.get("narrative_repaired")


def deposit_change_source(difference, personal_day="2026-07-31"):
    source = evidence(difference, personal_comparison="10000")
    source["execution_mode"] = "inquiry"
    source["actual_dates"].append("2026-07-31")
    facts = {a["ref"]: a for a in source["evidence_items"] if a["type"] == "fact"}
    facts["total"]["value"] = "1000000"
    facts["personal"].update(date=personal_day, value="600000")
    facts["personal_mom"]["date"] = personal_day
    facts["corporate"]["date"] = "2026-07-31"
    descriptors = {m["code"]: m for m in source["metric_descriptors"]}
    for ref, base, name, basis in [
        ("total", "total", "各项存款余额", "当日数"),
        ("total_mom", "total", "各项存款余额", "较上月"),
        ("personal", "personal", "个人存款余额", "当日数"),
        ("personal_mom", "personal", "个人存款余额", "较上月"),
    ]:
        descriptors[ref].update(
            base_name=name, value_basis=basis, source_metric_code=base,
            source_amount_base_code=base, unit="元",
        )
        facts[ref].update(unit="元", display=facts[ref]["value"] + "元")
    return source


@pytest.mark.parametrize(("difference", "direction"), [("30000", "增加"), ("-30000", "减少")])
@pytest.mark.parametrize("explicit_change", [False, True])
def test_current_balance_and_change_share_one_scope_in_preview_and_final(
    difference, direction, explicit_change,
):
    change = "{{total_mom|change}}" if explicit_change else direction + "{{total_mom}}"
    draft = (
        "截至2026-08-27，测试机构各项存款余额为{{total}}，较上月" + change + "。"
        "\n\n截至2026-07-31，个人存款余额为{{personal}}。"
    )
    options = dict(
        source=deposit_change_source(difference), explicit_comparison_values=True,
        value_formats=[{"ref": ref, "kind": "money"} for ref in ("total", "total_mom", "personal")],
    )
    result = report(draft, **options)["report"]
    sentences = result["summary"].split("。")
    assert any("100万元" in s and "较上月" in s and direction + "3万元" in s for s in sentences)
    assert result["summary"].count("2026-08-27") == 1
    assert result["summary"].count("测试机构") == 1
    assert any("2026-07-31" in s and "个人存款" in s and "60万元" in s for s in sentences)
    assert set(result["body_evidence"][0]["evidence_refs"]) == {"total", "total_mom"}
    assert report(draft, preview=True, **options)["preview_text"] == result["summary"]


def test_adjacent_balance_paragraphs_share_scope_until_a_new_heading():
    total = "各项存款余额为{{total}}，较上月增加{{total_mom}}。"
    personal = "个人存款余额为{{personal}}，较上月增加{{personal_mom}}。"
    body = "\n\n".join([total, personal, "**分项回顾**", personal])
    refs = ("total", "total_mom", "personal", "personal_mom")
    options = dict(
        source=deposit_change_source("30000", personal_day="2026-08-27"),
        explicit_comparison_values=True,
        value_formats=[{"ref": ref, "kind": "money"} for ref in refs],
    )
    summary = report(body, **options)["report"]["summary"]
    before_heading, after_heading = summary.split("**分项回顾**")
    for scope in ("2026-08-27", "测试机构"):
        assert before_heading.count(scope) == after_heading.count(scope) == 1
    assert "各项存款余额" in before_heading and "个人存款余额" in before_heading
    assert "100万元" in before_heading and "60万元" in before_heading and "60万元" in after_heading
    assert report(body, preview=True, **options)["preview_text"] == summary


@pytest.mark.parametrize(("different", "qualifier"), [
    ("org", "另一机构"), ("day", "2026-07-31"), ("catalog_source", "各项存款余额"),
])
def test_change_with_a_different_scope_or_source_keeps_its_own_subject(different, qualifier):
    source = deposit_change_source("30000")
    change = next(a for a in source["evidence_items"] if a["ref"] == "total_mom")
    if different == "org":
        source["org_codes"].append("O2")
        source["org_names"].append(qualifier)
        change.update(org_code="O2", org_name=qualifier)
    elif different == "day":
        change["date"] = qualifier
    else:
        metric = next(m for m in source["metric_descriptors"] if m["code"] == "total_mom")
        metric.update(source_metric_code="other_source", source_amount_base_code="other_source")
    result = report(
        "各项存款余额为{{total}}，较上月增加{{total_mom}}。", source=source,
        explicit_comparison_values=True,
        value_formats=[{"ref": ref, "kind": "money"} for ref in ("total", "total_mom")],
    )
    summary = result["report"]["summary"]
    assert "100万元" in summary and "增加3万元" in summary
    between_values = summary.split("100万元", 1)[1].split("增加3万元", 1)[0]
    assert qualifier in between_values


@pytest.mark.parametrize("value,direction", [("3", "增加"), ("0", "持平"), ("-3", "减少")])
def test_server_verified_finding_is_rendered_with_its_actual_direction(value, direction):
    source = evidence(comparison=value)
    finding = source["verified_findings"]["items"][0]
    result = report("{{" + finding["ref"] + "}}", source=source)
    assert result["report"]["summary"] == f"各项存款余额较上月{direction}。"
    assert any(item["evidence_refs"] == sorted([finding["ref"], "total_mom"])
               for item in result["report"]["body_evidence"])


@pytest.mark.parametrize(
    "body",
    [
        "各项存款余额较上月增加{{total_mom}}。",
        "各项存款余额较上月增加3元{{total_mom|cite}}。",
        "当前余额为{{personal}}，缺少比较数据，不能认定各类均增长。",
        "尚无法判断个人存款是否增长，需要补充比较数据。",
        "各类是否全部下降，尚需核实。",
    ],
)
def test_verified_values_and_explicit_limits_remain_available(body):
    assert report(body)["status"] == "succeeded"


def test_fallback_drops_unverified_heading_and_keeps_verified_facts():
    result = report("**总量与分类均呈增长**\n\n当前余额为{{total}}。", fallback=True)
    assert "分类均呈增长" not in result["public_answer"]
    assert "各项存款余额当日数为100元。" in result["public_answer"]
    assert result["public_answer"].count("100元") == 1
    assert "100元" in result["public_answer"]
    assert result["partial_analysis"] is False


@pytest.mark.parametrize(
    "body,value",
    [
        ("较上月减少3元{{total_mom|cite}}。", "-3"),
        ("较上月减少{{total_mom}}。", "-3"),
    ],
)
def test_negative_comparison_keeps_valid_absolute_amount_expression(body, value):
    assert report(body, source=evidence(comparison=value))["status"] == "succeeded"


@pytest.mark.parametrize(
    "body,expected",
    [
        ("较上月减少约{{total_mom}}。", "较上月减少约3元。"),
        ("较上月减少约 **{{total_mom}}**。", "较上月减少约 **3元**。"),
        ("较上月减少约为{{total_mom}}。", "较上月减少约为3元。"),
        ("较上月减少了{{total_mom}}。", "较上月减少了3元。"),
    ],
)
def test_negative_comparison_connectors_render_absolute_amount(body, expected):
    result = report(body, source=evidence(comparison="-3"))
    assert result["report"]["summary"] == expected


def test_numeric_formatting_preserves_negative_balance_sign():
    source = evidence()
    atom = next(item for item in source["evidence_items"] if item["ref"] == "total")
    atom.update(value="-100", display="-100元")
    result = report("余额下降到{{total}}，当前余额下降{{total}}。", source=source)
    assert result["report"]["summary"] == "余额下降到-100元，当前余额下降-100元。"


def test_negative_balance_cannot_authorize_an_unsigned_table_value():
    source = evidence()
    atom = next(item for item in source["evidence_items"] if item["ref"] == "total")
    atom.update(value="-100", display="-100元")
    with pytest.raises(ApplicationError) as caught:
        report("| 指标 | 余额 |\n|---|---|\n| 各项存款 | 100元{{total|cite}} |", source=source)
    assert caught.value.code == "ANALYSIS_REPORT_NUMBER"


@pytest.mark.parametrize("heading", ["**增长情况分析**", "## 增长情况分析"])
def test_neutral_heading_does_not_assert_direction(heading):
    assert report(heading + "\n\n当前余额为{{total}}。")["status"] == "succeeded"


@pytest.mark.parametrize(
    "body",
    [
        "较上月增加 **{{total_mom}}**。",
        "较上月**增加**{{total_mom}}。",
        "各类都增长了吗？",
        "个人存款增长与否尚未确认。",
    ],
)
def test_emphasis_and_postposed_questions_remain_available(body):
    assert report(body)["status"] == "succeeded"


def test_natural_count_and_comparison_do_not_create_implicit_evidence():
    body = "两类存款中，个人存款余额较高。"
    result = report(body)
    assert result["report"]["summary"] == body
    assert result["report"]["body_evidence"] == [{"paragraph": 1, "evidence_refs": []}]
    assert result["narrative_repaired"] is False


def test_fallback_preserves_finding_facts_without_repeating_the_same_direction():
    source = evidence()
    finding = source["verified_findings"]["items"][0]
    body = "{{" + finding["ref"] + "}}，即所有分类都在增长。"
    result = report(body, source=source, fallback=True)
    assert result["partial_analysis"] is False
    assert "所有分类都在增长" not in result["public_answer"]
    assert result["report"]["summary"].count("较上月增加") == 1
    assert "较上月增加3元" in result["report"]["summary"]
    assert any(item["evidence_refs"] == ["total_mom"]
               for item in result["report"]["body_evidence"])


def institution_evidence():
    source = evidence(comparison="-3.25")
    first = next(atom for atom in source["evidence_items"] if atom["ref"] == "total_mom")
    first["org_name"] = "测试甲农村商业银行"
    first["display"] = "-3.25亿元"
    second = dict(
        first,
        ref="other_mom",
        org_code="O2",
        org_name="测试乙农村商业银行",
        value="-1.50",
        display="-1.50亿元",
    )
    source["evidence_items"].append(second)
    source["org_codes"] = ["O1", "O2"]
    source["org_names"] = [first["org_name"], second["org_name"]]
    for atom in source["evidence_items"]:
        if atom.get("org_code") == "O1" and atom["type"] == "fact":
            atom["org_name"] = first["org_name"]
    return source


@pytest.mark.parametrize("body", [
    "2026-08-27，测试甲行存款是全省下降的最主要来源。",
    "2026-08-26，测试甲农村商业银行各项存款余额较上月减少999亿元。",
    "{{total_mom}}{{other_mom}}，说明各机构都在下降。",
])
def test_fallback_uses_complete_evidence_instead_of_guessing_facts_from_bad_prose(body):
    source = institution_evidence()
    result = report(body, source=source, fallback=True)
    summary = result["report"]["summary"]
    assert "测试甲农村商业银行：-3.25亿元" in summary
    assert "测试乙农村商业银行：-1.50亿元" in summary
    assert "个人存款余额当日数" in summary
    assert "999" not in summary and "最主要来源" not in summary
    assert result["partial_analysis"] is True  # 第二家机构没有余额及分类数据。
    refs = {ref for item in result["report"]["body_evidence"] for ref in item["evidence_refs"]}
    assert {"total_mom", "other_mom", "personal", "corporate"} <= refs
    assert result["evidence_items"] == source["evidence_items"]


@pytest.mark.parametrize("body", ["{{missing}}", "{{total_mom}}{{missing}}"])
def test_fallback_rejects_unknown_references_even_with_other_valid_facts(body):
    with pytest.raises(ApplicationError) as caught:
        report(body, source=institution_evidence(), fallback=True)
    assert caught.value.code == "ANALYSIS_REPORT_REFERENCE"


def test_fallback_does_not_choose_between_conflicting_facts_with_same_identity():
    source = institution_evidence()
    original = next(atom for atom in source["evidence_items"] if atom["ref"] == "total_mom")
    source["evidence_items"].append(dict(original, ref="conflicting", value="-8", display="-8亿元"))
    with pytest.raises(ApplicationError) as caught:
        report("各机构下降。", source=source, fallback=True)
    assert caught.value.code == "ANALYSIS_REPORT_REFERENCE"


@pytest.mark.parametrize("direction", ["降", "减"])
def test_existing_short_direction_words_keep_correct_negative_comparison(direction):
    result = report(f"各项存款较上月{direction}" + "{{total_mom}}。", source=evidence("-3"))
    assert f"较上月{direction}3元" in result["public_answer"]


def test_verified_literal_and_reference_have_same_coverage_and_completion():
    literal = report("当前余额为100元{{total|cite}}。")
    reference = report("当前余额为{{total}}。")
    assert literal["public_answer"] == reference["public_answer"]
    assert literal["partial_analysis"] is False
    assert literal["report"]["requirement_coverage"] == reference["report"]["requirement_coverage"]
    assert literal["report"]["body_evidence"] == reference["report"]["body_evidence"]


def test_literal_binding_matches_complete_value_instead_of_numeric_suffix():
    source = evidence()
    other = next(atom for atom in source["evidence_items"] if atom["ref"] == "personal")
    other.update(value="1100", display="1100元")
    literal = report("当前余额为100元{{total|cite}}。", source=source)
    reference = report("当前余额为{{total}}。", source=source)
    assert literal["partial_analysis"] is False
    assert literal["report"]["body_evidence"] == reference["report"]["body_evidence"]
    assert literal["report"]["requirement_coverage"] == reference["report"]["requirement_coverage"]


@pytest.mark.parametrize("fallback", [False, True])
@pytest.mark.parametrize("already_in_body", [False, True])
def test_report_gap_is_visible_once_in_summary_and_public_answer(fallback, already_in_body):
    source = evidence()
    gap = "部分请求机构未取得有效值。"
    source.update(gaps=[gap, gap], complete=False)
    body = "当前余额为{{total}}。" + ("\n\n" + gap if already_in_body else "")
    result = report(body, source=source, fallback=fallback)
    assert result["report"]["summary"].count(gap) == 1
    assert result["public_answer"].count(gap) == 1
    assert result["gaps"] == [gap]
    assert result["partial_analysis"] is True


def test_recovery_keeps_comparison_value_without_repeating_official_judgment():
    source = evidence()
    result = report("各机构均下降。", source=source, fallback=True)
    assert result["report"]["summary"].count("较上月增加") == 1
    assert "较上月增加3元" in result["report"]["summary"]
    assert "已核验比较判断" not in result["report"]["summary"]
    assert "。。" not in result["public_answer"]


def test_literal_binding_does_not_cover_unanswered_second_requirement():
    source = evidence()
    source["plan"]["requirements"] = [
        {"id": "q1", "question": "余额是多少"}, {"id": "q2", "question": "个人存款是多少"},
    ]
    source["plan"]["steps"] = [
        {"id": "s1", "method": "observe", "answers": ["q1"],
         "metric_refs": ["total", "total_mom", "corporate"]},
        {"id": "s2", "method": "observe", "answers": ["q2"], "metric_refs": ["personal"]},
    ]
    with pytest.raises(ApplicationError) as caught:
        report("当前余额为100元{{total|cite}}。", source=source)
    assert caught.value.code == "ANALYSIS_REPORT_PROSE_COVERAGE"


@pytest.mark.parametrize("body", [
    "尚不能判断两项指标的方向是否一致。",
    "不能依据不同基期的数据，认定两项指标方向相反。",
])
def test_direction_relation_question_or_boundary_remains_available(body):
    assert report(body)["status"] == "succeeded"


@pytest.mark.parametrize("body", [
    "余额为{{total}}，尚不能认定规模处于较高水平。",
    "现有数值不能判断费用控制是否总体平稳。",
    "是否主动压降，需要结合实际管理措施核实。",
    "可以核实费用刚性是否相对较强。",
])
def test_evaluation_boundaries_and_verification_questions_remain_available(body):
    assert report(body)["status"] == "succeeded"


@pytest.mark.parametrize("body", [
    "费用控制是否总体平稳，需进一步核实。",
    "费用控制总体平稳与否尚需核实。",
    "不能依据不同基期的数据，认定两项指标方向相反。",
    "无法仅凭当前数值，判断费用控制总体平稳。",
])
def test_uncertainty_directly_governing_claim_remains_allowed(body):
    assert report(body)["status"] == "succeeded"


@pytest.mark.parametrize("fallback", [False, True])
def test_unreferenced_cyclic_or_missing_dependencies_are_hard_errors(fallback):
    for parents in [["cyclic"], ["missing"]]:
        source = evidence()
        source["evidence_items"].append({"ref": "cyclic", "type": "observation",
                                         "display": "依据不完整。", "input_refs": parents})
        with pytest.raises(ApplicationError) as caught:
            report("当前余额{{total}}。", source=source, fallback=fallback)
        assert caught.value.code == "ANALYSIS_REPORT_REFERENCE"


def test_verified_comparison_uses_business_wording_and_keeps_shared_boundary():
    source = {"org_codes": ["O1"], "analysis_date": "2026-08-27", "evidence_items": [
        {"ref": "total.mom.difference", "value": "-2", "display": "-2元"},
        {"ref": "total.yoy.difference", "value": "3", "display": "3元"},
    ]}
    topic = {"metrics": [{"id": "total", "label": "各项存款"}], "relationships": []}
    result = attach_overview_findings(source, topic)
    findings = result["verified_findings"]["items"]
    divergence = next(item for item in findings if item["kind"] == "baseline_divergence")
    assert divergence["text"] == "截至2026-08-27，各项存款较上月减少、较同期增加。"
    assert "连续趋势" in result["verified_findings"]["boundary"]
    assert divergence["evidence_refs"] == ["total.mom.difference", "total.yoy.difference"]


@pytest.mark.parametrize("value", ["999元", "100万元"])
def test_table_still_rejects_unverified_numbers_and_units(value):
    body = "| 指标 | 余额 |\n|---|---|\n| 各项存款 | " + value + "{{total|cite}} |"
    with pytest.raises(ApplicationError) as caught:
        report(body)
    assert caught.value.code == "ANALYSIS_REPORT_NUMBER"


@pytest.mark.parametrize("day", [
    "2026-08-27", "2026年8月27日", "2026年08月27日", "8月27日", "08月27日",
])
def test_known_date_accepts_chinese_padding_and_month_day(day):
    result = report(f"截至{day}，余额为{{{{total}}}}。")
    assert result["status"] == "succeeded"
    assert result["narrative_repaired"] is False
    assert "余额为100元" in result["report"]["summary"]




def test_known_date_does_not_remove_an_unverified_business_number():
    with pytest.raises(ApplicationError) as caught:
        report(
            "截至2026年08月27日。\n\n"
            "| 指标 | 余额 |\n|---|---|\n| 各项存款 | 999元{{total|cite}} |"
        )
    assert caught.value.code == "ANALYSIS_REPORT_NUMBER"


@pytest.mark.parametrize("body", ["{{unknown}}", "存款增长{{unknown|cite}}。"])
def test_natural_narrative_still_rejects_unknown_references(body):
    with pytest.raises(ApplicationError) as caught:
        report(body)
    assert caught.value.code == "ANALYSIS_REPORT_REFERENCE"


def test_cited_comparison_judgment_and_displayed_balance_retain_their_evidence():
    finding = evidence()["verified_findings"]["items"][0]["ref"]
    result = report("存款较上月有所增长{{" + finding + "|cite}}，当前余额为{{total}}。")
    assert "各项存款余额较上月增加" in result["report"]["summary"]
    assert "100元" in result["report"]["summary"] and "3元" not in result["report"]["summary"]
    assert set(result["report"]["body_evidence"][0]["evidence_refs"]) >= {
        finding, "total_mom", "total",
    }


def test_section_heading_rejects_conflicting_duplicate_display():
    with pytest.raises(ApplicationError) as caught:
        report("余额为{{total}}。", sections=[{
            "title": "存款{{total}}（999元）", "text": "个人余额为{{personal}}。",
            "evidence_refs": ["personal"],
        }])
    assert caught.value.code == "ANALYSIS_REPORT_NUMBER"


@pytest.mark.parametrize(("value", "direction"), [
    ("-3", "减少3元"), ("3", "增加3元"), ("0", "持平"),
])
def test_comparison_reference_explicitly_selects_change_or_signed_value(value, direction):
    body = "较上月{{total_mom|change}}，有符号差额为{{total_mom|signed}}。"
    result = report(body, source=evidence(value))
    assert result["report"]["summary"] == f"较上月{direction}，有符号差额为{value}元。"


def test_balance_is_not_a_comparison_even_if_its_value_is_negative():
    with pytest.raises(ApplicationError) as caught:
        report("期末余额{{total|change}}。")
    assert caught.value.code == "ANALYSIS_REPORT_NUMBER"


@pytest.mark.parametrize("body", ["较上月少了{{total_mom}}。", "较上月缩水了{{total_mom}}。"])
def test_negative_comparison_requires_explicit_presentation_in_current_prose(body):
    with pytest.raises(ApplicationError) as caught:
        report(body, source=evidence("-3"), explicit_comparison_values=True)
    assert caught.value.code == "ANALYSIS_REPORT_NUMBER"


def test_signed_comparison_table_remains_valid_without_prose_modifiers():
    body = "| 指标 | 环比差额 |\n|---|---|\n| 余额 | {{total_mom}} |"
    result = report(body, source=evidence("-3"), explicit_comparison_values=True)
    assert "| 余额 | -3元 |" in result["report"]["summary"]


@pytest.mark.parametrize(("value", "display", "direction"), [
    ("-3", "-3元", "减少3元"), ("3", "+3元", "增加3元"), ("0", "0元", "持平"),
])
def test_fallback_renders_direction_from_the_same_verified_value(value, display, direction):
    source = evidence(value)
    atom = next(item for item in source["evidence_items"] if item["ref"] == "total_mom")
    atom["display"] = display
    result = report("", source=source, fallback=True, explicit_comparison_values=True)
    assert direction in result["report"]["summary"]
    assert "total_mom" in {ref for block in result["report"]["body_evidence"]
                           for ref in block["evidence_refs"]}


@pytest.mark.parametrize(("value", "magnitude"), [("-0.013", "0.013"), ("-0.000001", "小于0.0001")])
def test_formal_ratio_change_uses_unsigned_magnitude_and_keeps_ratio_scale(value, magnitude):
    source = evidence(value)
    metric = next(item for item in source["metric_descriptors"] if item["code"] == "total_mom")
    metric.update(value_policy="source_raw_v1", source_value_encoding="ratio")
    result = report(
        "{{total_mom|change}}。", source=source,
        value_formats=[{"ref": "total_mom", "kind": "ratio"}],
    )
    assert result["report"]["summary"] == f"减少比值{magnitude}。"


def test_formatted_comparison_attached_amount_must_match_its_presentation():
    source = evidence("-20752300.7399978640")
    atom = next(item for item in source["evidence_items"] if item["ref"] == "total_mom")
    atom["unit"] = "元"
    kwargs = dict(source=source, value_formats=[{"ref": "total_mom", "kind": "money"}])
    good = report("变化额为{{total_mom|signed}}（即约-2,075.23万元）。", **kwargs)
    assert good["report"]["summary"] == "变化额为-2,075.23万元。"
    with pytest.raises(ApplicationError) as caught:
        report("变化额为{{total_mom|signed}}（即约-2,075.24万元）。", **kwargs)
    assert caught.value.code == "ANALYSIS_REPORT_NUMBER"
    assert "按原口径" in report("变化额为{{total_mom|signed}}（按原口径）。", **kwargs)["public_answer"]


@pytest.mark.parametrize("unit", ["家", "人", "户"])
def test_inline_reference_owns_its_formatted_count_unit(unit):
    source = evidence("3")
    atom = next(item for item in source["evidence_items"] if item["ref"] == "total")
    atom.update(unit=unit, display="100" + unit)
    result = report("数量为{{total}}" + unit + "，逐家家访。", source=source,
                    value_formats=[{"ref": "total", "kind": "count", "unit": unit}])
    assert result["report"]["summary"] == f"数量为100{unit}，逐家家访。"


def test_raw_ratio_preserves_all_returned_digits_and_does_not_assume_percent():
    source = evidence("-0.0591469949")
    atom = next(item for item in source["evidence_items"] if item["ref"] == "total_mom")
    atom["value_policy"] = "source_raw_v1"
    result = report("同比原值为{{total_mom|signed}}。", source=source,
                    value_formats=[{"ref": "total_mom", "kind": "raw"}])
    assert "-0.0591469949" in result["report"]["summary"]
    assert "%" not in result["report"]["summary"]


def test_historical_converted_value_cannot_be_labeled_as_the_source_raw_value():
    with pytest.raises(ApplicationError) as caught:
        report("原值{{total}}。", value_formats=[{"ref": "total", "kind": "raw"}])
    assert caught.value.code == "ANALYSIS_REPORT_FORMAT"

@pytest.mark.parametrize(("mode", "signed_value", "target"), [
    ("signed", "-2,075.23万元", "-2,075.23万元"),
    ("change", "2,075.23万元", "减少2,075.23万元"),
])
@pytest.mark.parametrize("as_table", [False, True])
def test_each_adjacent_comparison_amount_must_agree_with_the_formatted_value(
    mode, signed_value, target, as_table,
):
    source = evidence("-20752300.7399978640")
    atom = next(item for item in source["evidence_items"] if item["ref"] == "total_mom")
    atom["unit"] = "元"
    kwargs = dict(source=source, explicit_comparison_values=True,
                  value_formats=[{"ref": "total_mom", "kind": "money"}])
    prefix = "| 指标 | 较上月 |\n|---|---|\n| 余额 | " if as_table else "变化为"
    end = " |" if as_table else "。"
    ref = "{{total_mom|" + mode + "}}"
    attached = ref + "（即约" + signed_value + "）"
    valid = prefix + attached + " (≈" + signed_value + ")（按原口径）" + end
    assert report(valid, **kwargs)["report"]["summary"] == prefix + target + "（按原口径）" + end
    for value in ("3,333.33万元", "-3,333.33万元"):
        with pytest.raises(ApplicationError) as caught:
            report(prefix + attached + "（即约" + value + "）" + end, **kwargs)
        assert caught.value.code == "ANALYSIS_REPORT_NUMBER"

@pytest.mark.parametrize(("encoding", "suffix"), [
    (None, "%"), ("ratio", "％"), ("ratio", " **万元**"), ("percent", "个百分点"),
])
def test_raw_reference_cannot_acquire_a_different_unit_from_the_adjacent_text(encoding, suffix):
    source = evidence("-0.0591469949")
    metric = next(item for item in source["metric_descriptors"] if item["code"] == "total_mom")
    metric.update(value_policy="source_raw_v1", source_value_encoding=encoding)
    with pytest.raises(ApplicationError) as caught:
        report("原值为**{{total_mom|signed}}**" + suffix + "。", source=source,
               value_formats=[{"ref": "total_mom", "kind": "raw"}])
    assert caught.value.code == "ANALYSIS_REPORT_FORMAT"


@pytest.mark.parametrize(("encoding", "tail"), [("percent", "％"), ("ratio", "（沿用来源编码）")])
def test_raw_reference_preserves_a_confirmed_unit_or_explanatory_text(encoding, tail):
    source = evidence("-0.0591469949")
    metric = next(item for item in source["metric_descriptors"] if item["code"] == "total_mom")
    metric.update(value_policy="source_raw_v1", source_value_encoding=encoding)
    result = report("原值为{{total_mom|signed}}" + tail + "。", source=source,
                    value_formats=[{"ref": "total_mom", "kind": "raw"}])
    assert result["report"]["summary"] == "原值为-0.0591469949" + tail + "。"


def test_literal_before_signed_reference_does_not_authorize_a_second_amount_or_bare_direction():
    source = evidence("-3")
    for body in ("-3元（{{total_mom|signed}}）（999元）。", "较上月减少-3元（{{total_mom}}）。"):
        with pytest.raises(ApplicationError) as caught:
            report(body, source=source, explicit_comparison_values=True)
        assert caught.value.code == "ANALYSIS_REPORT_NUMBER"

def test_raw_amount_accepts_its_proven_source_scale_only():
    source = evidence()
    metric = next(item for item in source["metric_descriptors"] if item["code"] == "total")
    metric.update(unit="元", base_name="存款余额", value_basis="当日数")
    options = dict(source=source, value_formats=[{"ref": "total", "kind": "raw"}])
    assert report("原值{{total}}元。", **options)["report"]["summary"] == "原值100元。"
    with pytest.raises(ApplicationError) as caught:
        report("原值{{total}}万元。", **options)
    assert caught.value.code == "ANALYSIS_REPORT_FORMAT"


@pytest.mark.parametrize("tail", ["（即较上年同期下降约5.91%）。", "。\n\n换算后为5.91%。"])
@pytest.mark.parametrize("kind", ["raw", "ratio"])
def test_source_values_render_the_selected_observations_without_unproven_conversions(tail, kind):
    source = evidence("-0.0591469949")
    ref = "total_mom"
    fact = next(atom for atom in source["evidence_items"] if atom["ref"] == ref)
    fact.update(value_policy="source_raw_v1", unit=None, display="-0.0591469949",
                metric_name="营业收入金额较同期增幅")
    ratio = next(item for item in source["metric_descriptors"] if item["code"] == ref)
    ratio.update(value_policy="source_raw_v1", quantity_kind="ratio", value_basis="较同期增幅", name="营业收入金额较同期增幅")
    metrics = {item["code"]: item for item in source["metric_descriptors"]}
    metrics["total"]["unit"] = "元"
    metrics["personal"].update(unit="%", quantity_kind="ratio", value_encoding="percent", name="个人存款占比")
    share = next(atom for atom in source["evidence_items"] if atom["ref"] == "personal")
    share.update(metric_name="个人存款占比", display="60%", unit="%", value_encoding="percent")
    refs = [ref, "total", "personal"]
    result = report(
        "指标原值为{{total_mom}}" + tail + " 同时查询存款{{total}}、占比{{personal}}。", source=source,
        value_formats=[{"ref": ref, "kind": kind}, {"ref": "total", "kind": "money"},
                       {"ref": "personal", "kind": "ratio"}], value_refs=refs,
    )
    summary = result["report"]["summary"]
    assert "-0.0591469949" in summary and "5.91%" not in summary
    assert "0.01万元" in summary and "60%" in summary and "测试机构" in summary and "2026-08-27" in summary
    assert [paragraph["evidence_refs"] for paragraph in result["report"]["body_evidence"]] == [[r] for r in refs]


def test_source_values_preserve_raw_format_in_recovery():
    source = evidence("-0.0591469949")
    fact = next(atom for atom in source["evidence_items"] if atom["ref"] == "total_mom")
    fact.update(value_policy="source_raw_v1", display="-0.0591469949")
    result = report("", fallback=True, source=source, value_refs=["total_mom"], focus_refs=["total_mom"],
                    value_formats=[{"ref": "total_mom", "kind": "raw"}])
    assert "-0.0591469949" in result["report"]["summary"]
    assert result["report"]["body_evidence"] == [{"paragraph": 1, "evidence_refs": ["total_mom"]}]


def test_observed_raw_value_and_business_meaning_use_signed_catalog_metadata():
    source = evidence("-0.0591469949")
    metric = next(item for item in source["metric_descriptors"] if item["code"] == "total_mom")
    fact = next(item for item in source["evidence_items"] if item["ref"] == "total_mom")
    metric.update(value_policy="source_raw_v1", description="按同一统计范围比较两个时点的余额。",
                  explanation="用于观察两期余额的变化。")
    fact.update(value_policy="source_raw_v1")
    result = report("指标原值{{total_mom}}。请结合目录口径理解其经营含义。", source=source,
                    value_formats=[{"ref": "total_mom", "kind": "raw"}], value_refs=["total_mom"])
    assert "-0.0591469949" in result["public_answer"]
    assert metric["description"] in result["public_answer"] and metric["explanation"] in result["public_answer"]


@pytest.mark.parametrize("mismatch", ["refs", "sections", "analysis", "raw"])
def test_source_values_cannot_hide_a_selected_source_or_an_independent_analysis(mismatch):
    source = evidence("-0.0591469949")
    fact = next(item for item in source["evidence_items"] if item["ref"] == "total_mom")
    fact["value_policy"] = "source_raw_v1"
    formats = [{"ref": "total_mom", "kind": "raw"}] if mismatch != "raw" else []
    body = "{{total_mom}}" + ("，{{personal}}" if mismatch == "refs" else "")
    sections = [{"title": "另一项", "text": "{{personal}}", "evidence_refs": ["personal"]}] if mismatch == "sections" else []
    if mismatch == "analysis":
        source["plan"]["steps"][0]["method"] = "compare"
    with pytest.raises(ApplicationError) as caught:
        report(body, source=source, sections=sections, value_formats=formats, value_refs=["total_mom"])
    assert caught.value.code == "ANALYSIS_REPORT_REFERENCE"


@pytest.mark.parametrize(("encoding", "expected"), [
    (None, "原值-0.0591469949，比例口径待确认"), ("ratio", "比值-0.0591"), ("percent", "-0.06%"),
])
def test_unconfirmed_ratio_precision_is_preserved_in_normal_narrative_and_known_formats(encoding, expected):
    source = evidence("-0.0591469949")
    metric = next(item for item in source["metric_descriptors"] if item["code"] == "total_mom")
    metric.update(value_policy="source_raw_v1", quantity_kind="ratio", source_value_encoding=encoding)
    fact = next(item for item in source["evidence_items"] if item["ref"] == "total_mom")
    fact["value_policy"] = "source_raw_v1"
    result = report("结果为{{total_mom|signed}}。", source=source,
                    value_formats=[{"ref": "total_mom", "kind": "ratio"}])
    assert expected in result["report"]["summary"]
    if encoding is None:
        assert result["value_presentations"]["total_mom"]["rounded"] is False


def test_target_codes_narrow_coverage_without_adding_auxiliary_or_unknown_organizations():
    from test_inquiry_report_claims import paired

    source = paired()
    source["plan"]["requirements"][0]["question"] = "我行各项存款余额是多少？"
    options = dict(
        source=source, explicit_comparison_values=True, requested_org_codes=["O1", "OUTSIDE"],
    )
    complete = report("甲机构各项存款余额{{total}}。", **options)
    assert not complete["partial_analysis"]
    assert complete["report"]["requirement_coverage"][0]["status"] == "covered"
    wrong = report("乙机构各项存款余额{{second_total}}。", **options)
    assert wrong["partial_analysis"] and "甲机构" in str(wrong["gaps"])
    assert "OUTSIDE" not in str(wrong)


def test_legacy_organization_scope_accepts_one_issued_measure_per_requested_organization():
    from test_inquiry_report_claims import paired

    source = paired()
    source["plan"]["requirements"][0]["question"] = (
        "甲机构各项存款余额、乙机构个人存款余额分别是多少？"
    )
    source["evidence_items"] = [
        atom for atom in source["evidence_items"] if atom["ref"] in {"total", "second_personal"}
    ]
    complete = report(
        "甲机构各项存款余额{{total}}，乙机构个人存款余额{{second_personal}}。",
        source=source, explicit_comparison_values=True, requested_org_codes=["O1", "O2"],
    )
    assert not complete["partial_analysis"]


@pytest.mark.parametrize("body,missing", [
    ("甲机构各项存款余额{{total}}，乙机构个人存款余额{{second_personal}}。", set()),
    ("甲机构个人存款余额{{personal}}，乙机构各项存款余额{{second_total}}。", {"O1", "O2"}),
    ("甲机构各项存款余额{{total}}。", {"O2"}),
    ("乙机构个人存款余额{{second_personal}}。", {"O1"}),
])
def test_required_measures_are_bound_to_their_requested_organizations(body, missing):
    from test_inquiry_report_claims import paired

    source = paired()
    source["plan"]["requirements"][0]["question"] = (
        "甲机构各项存款余额、乙机构个人存款余额分别是多少？"
    )
    required = [
        {"metric_code": "total", "org_codes": ["O1"]},
        {"metric_code": "personal", "org_codes": ["O2"]},
    ]
    result = report(body, source=source, explicit_comparison_values=True,
                    required_observations=required)
    assert result["partial_analysis"] is bool(missing)
    expected = "facts_only" if missing else "covered"
    assert result["report"]["requirement_coverage"][0]["status"] == expected
    labels = {"O1": "甲机构的各项存款余额", "O2": "乙机构的个人存款余额"}
    gaps = "、".join(result["gaps"])
    assert {code for code, label in labels.items() if label in gaps} == missing


@pytest.mark.parametrize("remaining", [{"second_total"}, {"second_total", "personal"}])
def test_no_requested_fact_cannot_be_satisfied_by_auxiliary_facts(remaining):
    from test_inquiry_report_claims import paired

    source = paired()
    source["plan"]["requirements"][0]["question"] = "我行各项存款余额是多少？"
    source["evidence_items"] = [a for a in source["evidence_items"] if a["ref"] in remaining]
    wrong = report(
        "乙机构各项存款余额{{second_total}}。",
        source=source, explicit_comparison_values=True, requested_org_codes=["O1"],
    )
    assert wrong["partial_analysis"] and "甲机构" in str(wrong["gaps"])


def test_separate_targets_do_not_inherit_other_requirements_organizations():
    from test_inquiry_report_claims import paired

    source = paired()
    source["plan"]["requirements"] = [
        {"id": "q1", "question": "甲机构各项存款余额"},
        {"id": "q2", "question": "乙机构个人存款余额"},
    ]
    source["plan"]["steps"] = [
        {"id": "s1", "method": "observe", "answers": ["q1"],
         "metric_refs": ["total", "total_mom", "corporate"]},
        {"id": "s2", "method": "observe", "answers": ["q2"],
         "metric_refs": ["personal", "personal_mom"]},
    ]
    complete = report(
        "甲机构各项存款余额{{total}}，乙机构个人存款余额{{second_personal}}。",
        source=source, explicit_comparison_values=True, requested_org_codes=["O1", "O2"],
    )
    assert not complete["partial_analysis"]
    assert all(q["status"] == "covered" for q in complete["report"]["requirement_coverage"])


@pytest.mark.parametrize("question", [
    "甲乙存款各多少？", "按上次口径对照", "不要公司户，只看合计和个人",
])
def test_declared_coordinates_require_each_cell_even_if_both_organizations_have_one(question):
    from test_inquiry_report_claims import paired

    source = paired()
    source["plan"]["requirements"][0]["question"] = question
    required = [
        {"metric_code": code, "org_codes": ["O1", "O2"], "dates": ["2026-08-27"]}
        for code in ("total", "personal")
    ]
    options = dict(source=source, explicit_comparison_values=True, required_observations=required)
    body = "甲机构{{total}}，乙机构{{second_personal}}。"
    complete = report(body + "甲机构{{personal}}，乙机构{{second_total}}。", **options)
    assert complete["report"]["requirement_coverage"][0]["status"] == "covered"
    assert not complete["partial_analysis"]
    for partial_source in [False, True]:
        if partial_source:
            source["evidence_items"] = [
                item for item in source["evidence_items"]
                if item["ref"] in {"total", "second_personal"}
            ]
        incomplete = report(body, **options)
        assert incomplete["partial_analysis"]
        assert incomplete["report"]["requirement_coverage"][0]["status"] != "covered"
        assert all(name in str(incomplete["gaps"]) for name in ("甲机构", "乙机构"))


def test_comparison_scope_cannot_be_met_by_current_value_or_other_period():
    from datetime import date
    from unittest.mock import Mock

    from test_inquiry_analysis import request, setup_service
    from test_metric_comparison_bindings import bind, metric

    from ask_metric.domain.query_execution import QueryExecutionResult

    catalog = [
        metric("total", "当日数"), metric("total_mom", "较上月"), metric("total_yoy", "较同期"),
    ]
    semantics, choices = bind(catalog, ["total"], include_comparisons=True)
    service, _, actor = setup_service()
    payload = request(
        semantics, "total", date_selection="exact", start="2026-08-27", end="2026-08-27",
    )
    refs = [row["binding_ref"] for row in [*choices["items"], *choices["comparison_items"]]]
    payload.plan.steps[0].metric_refs = refs
    context = {
        "payload": payload, "actor": actor, "run_id": "analysis:scope", "lease": "lease",
        "bindings": {ref: semantics.resolve(ref) for ref in refs},
        "org_codes": ["O1"], "org_names": {"O1": "甲机构"}, "today": date(2026, 8, 27),
        "semantics": semantics, "deadline": float("inf"),
        "state": {"query_results": {}, "query_count": 0, "completed_steps": {}},
    }
    service.execution.planner = SimpleNamespace(max_limit=100)
    service.tasks.submit_question = Mock(side_effect=lambda command: SimpleNamespace(
        task_id=command.basic_query.metric_codes[0], version=1,
    ))
    values = {"total": "50000", "total_mom": "500", "total_yoy": "300"}
    service.execution.execute = Mock(side_effect=lambda command: QueryExecutionResult(
        task_id=command.task_id, status="succeeded", query_shape="basic_query", facts=[{
            "metric_code": command.task_id, "org_code": "O1",
            "org_name": "甲机构", "date": "2026-08-27",
            "unit": "元", "value": values[command.task_id], "fact_id": command.task_id,
        }]))
    service._save = Mock()
    step = service._execute_step(context, payload.plan.steps[0])
    context["state"]["completed_steps"]["s1"] = step
    source = service._finish(context)
    ids = {row["metric_code"]: row["ref"]
           for row in source["evidence_items"] if row["type"] == "fact"}
    source["plan"]["requirements"][0]["question"] = "和之前一样"
    required = {"metric_code": "total", "org_codes": ["O1"], "comparisons": ["mom"]}
    options = dict(source=source, explicit_comparison_values=True, required_observations=[required])
    mom = "环比{{" + ids["total_mom"] + "|change}}。"
    yoy = "同比{{" + ids["total_yoy"] + "|change}}。"
    assert report("当期{{" + ids["total"] + "}}。", **options)["partial_analysis"]
    assert not report(mom, **options)["partial_analysis"]
    required["comparisons"].append("yoy")
    partial = report(mom, **options)
    assert partial["partial_analysis"] and "同期" in str(partial["gaps"])
    assert not report(mom + yoy, **options)["partial_analysis"]
    required.update(metric_code="total_yoy", comparisons=["yoy"])
    assert not report(yoy, **options)["partial_analysis"]
    assert report(mom, **options)["partial_analysis"]
    required["comparisons"].append("mom")
    assert report(mom + yoy, **options)["partial_analysis"]


def test_ranking_scope_does_not_display_all_underlying_members():
    from test_analysis_report_tables import amount_ranking

    source = amount_ranking()
    source["execution_mode"] = "inquiry"
    rank = next(row for row in source["evidence_items"] if row["ref"] == "rank-1")
    other = next(code for code in source["org_codes"] if code != rank["org_code"])
    required = {"metric_code": "total_mom", "org_codes": [other]}
    opts = dict(source=source, explicit_comparison_values=True, required_observations=[required])
    assert report("本次后序第1名{{rank-1}}。", **opts)["partial_analysis"]
    required["org_codes"] = [rank["org_code"]]
    assert report("环比{{total_mom|change}}。", **opts)["partial_analysis"]
    assert not report("本次后序第1名{{rank-1}}。", **opts)["partial_analysis"]
    required.update(org_codes=source["org_codes"], aggregate=True)
    assert not report("本次后序第1名{{rank-1}}。", **opts)["partial_analysis"]


@pytest.mark.parametrize("aggregate", [True, False])
def test_ranked_list_requires_the_complete_signed_result_not_the_whole_cohort(aggregate):
    from test_analysis_report_tables import amount_ranking, ranking_source, table

    source = ranking_source()
    source["execution_mode"] = "inquiry"
    required = {"metric_code": "total_mom", "org_codes": source["org_codes"],
                "aggregate": aggregate, "ranking": True}
    opts = dict(source=source, explicit_comparison_values=True, required_observations=[required])
    first = "本次后序第1名{{rank-1}}。"
    assert report(first, **opts)["partial_analysis"]
    assert not report(first + "本次后序第2名{{rank-2}}。", **opts)["partial_analysis"]
    assert not report(table(), **opts)["partial_analysis"]
    single = amount_ranking()
    single["execution_mode"] = "inquiry"
    assert not report(first, **{**opts, "source": single})["partial_analysis"]


def test_diagnostic_coverage_depends_on_delivered_explanation_not_auxiliary_gaps():
    from test_inquiry_report_claims import period_source

    source, draft = period_source({"较上月": {"total": "-40000", "乙项": "-10000"}})
    source["gaps"] = ["辅助项目缺少同期观察。"]
    refs = ["total较上月", "乙项较上月"]
    options = dict(source=source, explicit_comparison_values=True,
                   presentation={"profile": "diagnostic"})
    for relation, expected in (("lt", "covered"), ("gt", "facts_only")):
        insight = observation("可分开核对两类客户。", *refs, relation=relation, measure="change")
        result = report(draft, interpretations=[insight], **options)
        assert result["report"]["requirement_coverage"][0]["status"] == expected


def test_set_filter_delivers_its_judgment_without_publishing_rejected_values():
    from test_inquiry_filter_report import filtered_source

    source = filtered_source()
    required = [{"metric_code": "total", "org_codes": ["A", "B"], "aggregate": True}]
    result = report("查看结果。", source=source, required_observations=required)
    assert not result["partial_analysis"]
    assert "1家满足" in result["public_answer"]
    assert "8元" not in result["public_answer"]
