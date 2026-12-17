"""通过实际报告入口区分已交付事实、口径、排名统计与待核实的调查。"""

import pytest
from test_analysis_report_claims import observation, report
from test_analysis_report_sources import setup_report_sources
from test_analysis_report_tables import _with_ranking_counts, amount_ranking
from test_delivery_receipts import ledger as ledger
from test_required_relations import (
    BALANCES,
    deliver,
    issued_drill,
    peers,
    point_with_notes,
    single_value_case,
)

from ask_metric.application.analysis_report import AnalysisReportRequest, compose_analysis_report
from ask_metric.core.errors import ApplicationError


@pytest.mark.parametrize("preview", [False, True])
@pytest.mark.parametrize("modes,headers", [
    (["higher_count", "lower_count"], ["原值较高的机构", "原值较低的机构"]),
    (["mean", "difference_from_mean"], ["同日均值", "本机构减同日均值"]),
    (["median", "difference_from_median"], ["同日中位数", "本机构减同日中位数"]),
])
def test_rank_statistic_has_its_own_column(preview, modes, headers):
    source = _with_ranking_counts(amount_ranking())
    source["execution_mode"] = "inquiry"
    cells = ["{{rank-1|" + mode + "}}" for mode in modes]
    body = ("|排名（后序）|统计甲|统计乙|\n|---|---|---|\n|{{rank-1}}|"
            + "|".join(cells) + "|")
    result = report(
        body, source=source, preview=preview, explicit_comparison_values=True,
        required_observations=[dict(metric_code="total_mom", org_codes=["O1"], ranking=True)],
        value_formats=[dict(ref="rank-1", kind="ranking")],
    )
    text = result["preview_text"] if preview else result["report"]["summary"]
    assert "第1名" in text
    assert all(label in text.splitlines()[0] for label in headers)
    if not preview:
        assert not result["partial_analysis"]


@pytest.mark.parametrize("preview", [True, False])
@pytest.mark.parametrize("mode,header", [
    ("higher_count", "原值较高的机构"), ("mean", "同日均值"),
])
def test_statistic_never_serves_as_the_rank(preview, mode, header):
    source = _with_ranking_counts(amount_ranking())
    source["execution_mode"] = "inquiry"
    result = report(
        "|排名（后序）|\n|---|\n|{{rank-1|" + mode + "}}|",
        source=source, preview=preview, explicit_comparison_values=True,
        required_observations=[dict(metric_code="total_mom", org_codes=["O1"], ranking=True)],
        value_formats=[dict(ref="rank-1", kind="ranking")],
    )
    text = result["preview_text"] if preview else result["report"]["summary"]
    assert header in text and "排名（后序）" not in text
    if not preview:
        assert result["partial_analysis"]


@pytest.mark.parametrize("recovery,preview", [(False, True), (True, False), (False, False)])
@pytest.mark.parametrize("cited", [False, True])
@pytest.mark.parametrize("forged", [False, True])
def test_catalog_limitation_belongs_to_visible_metric(recovery, preview, cited, forged):
    source, semantics = issued_drill("parent")
    ref = source["evidence_items"][0]["ref"]
    descriptor = source["metric_descriptors"][0]
    bound = semantics.resolve(descriptor["binding_ref"])
    limit = bound["limitations"][0]
    if forged:
        limit = "甲行已排在全省首位。"
        descriptor["limitations"] = source["limitations"] = [limit]
    sources, service, _ = setup_report_sources(1, "final")
    sources["run-1"] = source
    service.semantics = lambda *_args, **_kwargs: semantics
    table = "|指标|本期|\n|---|---|\n|" + bound["name"] + "|{{" + ref + "}}|"
    payload = AnalysisReportRequest(
        run_refs=["run-1"], summary=table + "\n\n" + limit + (
            "{{" + ref + "|cite}}" if cited else ""
        ), preview=preview, explicit_comparison_values=True,
        required_observations=[dict(metric_code="parent", org_codes=["A"], dates=["2026-10-26"])],
        focus_refs=[ref] if recovery else [],
        fallback=recovery, preserve_valid_conclusions=recovery,
    )
    result = compose_analysis_report(service, object(), payload)
    text = result["preview_text"] if preview else result["report"]["summary"]
    if forged:
        assert limit not in text
    else:
        assert not result.get("requires_full_summary")
        assert limit in text
        if not preview:
            assert not result["partial_analysis"]
            assert result["report"]["body_evidence"][-1]["evidence_refs"] == [ref]


@pytest.mark.parametrize("encoding,value", [("ratio", "-0.0019"), ("percent", "-0.19")])
@pytest.mark.parametrize("caption", ["个百分点", "百分点", "%"])
@pytest.mark.parametrize("preview", [False, True])
def test_formal_point_difference_table_unit(encoding, value, caption, preview):
    from test_analysis_report_value_contract import evidence

    from ask_metric.core.errors import ApplicationError

    source = evidence(comparison="10000", personal_comparison=value)
    source["execution_mode"] = "inquiry"
    ratio = next(m for m in source["metric_descriptors"] if m["code"] == "personal_mom")
    ratio.update(
        name="不良贷款比率较同期", unit="%", value_encoding=encoding, value_basis="较同期",
        analysis_hint={"comparison_role": "difference", "comparison": "yoy"},
    )
    facts = {a["ref"]: a for a in source["evidence_items"]}
    facts["personal_mom"].update(metric_name=ratio["name"], unit="%", display=value)
    facts["total_mom"]["unit"] = "元"
    body = "|同比变动（" + caption + "）|\n|---|\n|{{personal_mom|change}}|"
    options = dict(source=source, explicit_comparison_values=True, preview=preview)
    if caption == "%":
        with pytest.raises(ApplicationError, match="单位"):
            report(body, **options)
        return
    result = report(body, **options)
    text = result["preview_text"] if preview else result["report"]["summary"]
    assert "同比变动" in text and "减少0.19个百分点" in text


@pytest.mark.parametrize("preview", [True, False])
@pytest.mark.parametrize("swapped", [False, True])
def test_horizontal_rank_keeps_the_issued_organization(preview, swapped):
    from test_analysis_report_tables import ranking_source

    from ask_metric.core.errors import ApplicationError

    source = ranking_source()
    source["execution_mode"] = "inquiry"
    names = source["org_names"]
    labels = names[::-1] if swapped else names
    body = "|" + "|".join(labels) + "|\n|---|---|\n|{{rank-1}}|{{rank-2}}|"
    opts = dict(source=source, preview=preview, explicit_comparison_values=True,
                value_formats=[dict(ref=ref, kind="ranking") for ref in ("rank-1", "rank-2")])
    if swapped:
        with pytest.raises(ApplicationError, match="机构"):
            report(body, **opts)
        return
    result = report(body, **opts)
    text = result["preview_text"] if preview else result["report"]["summary"]
    assert all(name in text.splitlines()[0] for name in names)
    assert "第1名" in text and "第2名" in text


@pytest.mark.parametrize("label", ["原值较高的机构", "原值较低的机构"])
def test_rank_count_with_explicit_column_name(label):
    source = _with_ranking_counts(amount_ranking())
    source["execution_mode"] = "inquiry"
    body = "|排名（后序）|" + label + "|\n|---|---|\n|{{rank-1}}|{{rank-1|higher_count}}|"
    result = report(
        body, source=source, explicit_comparison_values=True,
        value_formats=[dict(ref="rank-1", kind="ranking")],
    )
    assert "原值较高的机构" in result["report"]["summary"].splitlines()[0]


@pytest.mark.parametrize("preview", [True, False])
@pytest.mark.parametrize("field,valid", [
    ("本次共覆盖2家机构。", True), ("本次覆盖2家机构。", True),
    ("本次共覆盖3家机构。", False), ("本次共覆盖2家客户。", False),
    ("本次逾期共覆盖2家机构。", False), ("本次未覆盖2家机构。", False),
    ("本次共覆盖2家机构，均低于同业。", False),
])
def test_sample_is_a_count_of_measured_organizations(field, valid, preview):
    result = deliver(peers(), BALANCES + field, order=False, preview=preview)
    text = result["preview_text"] if preview else result["public_answer"]
    assert (field in text) == valid
    if not preview:
        assert result["partial_analysis"] != valid


@pytest.mark.parametrize("status", ["failed", "cancelled", "running", "unknown"])
def test_incomplete_sample_must_not_sign_a_count(status):
    source = peers()
    source["tasks"] = [dict(task_id="aux", status=status, truncated=False)]
    field = "本次覆盖2家机构。"
    result = deliver(source, BALANCES + field, order=False)
    assert field not in result["public_answer"]
    assert result["partial_analysis"]


@pytest.mark.parametrize("history", [False, True])
def test_one_ranking_in_a_multi_metric_step_survives_focused_delivery(history):
    source = _with_ranking_counts(amount_ranking())
    source["execution_mode"] = "inquiry"
    metric = next(m for m in source["metric_descriptors"] if m["code"] == "total_mom")
    step = source["plan"]["steps"][0]
    assert len(step["metric_refs"]) > 1
    sources, service, _ = setup_report_sources(1, "final")
    sources["run-1"] = source
    payload = AnalysisReportRequest(
        run_refs=["run-1"], context_run_refs=["run-1"] if history else [],
        focus_refs=["rank-1"], fallback=not history, preserve_valid_conclusions=not history,
        explicit_comparison_values=True, value_formats=[dict(ref="rank-1", kind="ranking")],
        summary="|排名（后序）|家数|\n|---|---|\n|{{rank-1}}|{{rank-1|higher_count}}|",
        required_observations=[dict(metric_code=metric["code"], org_codes=["O1"], ranking=True)],
    )
    result = compose_analysis_report(service, object(), payload)
    text = result["report"]["summary"]
    assert "第1名" in text and "1家" in text
    assert all(a.get("metric_code", "total_mom") == "total_mom" for a in result["evidence_items"])


def sample_receipt():
    from ask_metric.application.verified_findings import attach_analysis_findings

    source = peers()
    source["tasks"] = [dict(
        task_id="points", result_id="block", status="succeeded", truncated=False,
        request=dict(metric_codes=["total"], org_codes=source["org_codes"],
                     time=dict(start="2026-08-27", end="2026-08-27")),
    )]
    for i, fact in enumerate(source["evidence_items"]):
        if fact["type"] == "fact":
            fact.update(fact_id=f"fact:points:{i}:metric_value", role="current")
    return attach_analysis_findings(source)


@pytest.mark.parametrize("preview", [True, False])
@pytest.mark.parametrize("reverse", [True, False])
def test_issued_count_is_scoped_to_metric_and_date(preview, reverse):
    source = sample_receipt()
    scope = source["sample_counts"][0]
    assert scope["value"] == 2 and scope["date"] == "2026-08-27"
    assert set(scope["input_refs"]) == {"total", "second_total"}
    item = "{{" + scope["ref"] + "|sample_count}}。"
    result = deliver(source, item + BALANCES if reverse else BALANCES + item,
                     order=False, preview=preview)
    text = result["preview_text"] if preview else result["report"]["summary"]
    assert "2家机构" in text and "100万元" in text and "300万元" in text
    assert ("2家机构" in text.split("100万元")[0]) == reverse
    if not preview:
        assert not result["partial_analysis"]


@pytest.mark.parametrize("case", [
    "withdrawn", "partial", "earlier", "unrelated", "wrong_unit", "wrong_count", "wrong_refs",
    "other_scope", "wrong_day", "failed", "truncated", "hidden",
])
def test_sample_is_recomputed_before_display(case):
    source = sample_receipt()
    scope = source["sample_counts"][0]
    task = source["tasks"][0]
    if case == "withdrawn":
        source["withdrawn_refs"] = ["second_total"]
    elif case == "partial":
        source["complete"] = False
    elif case == "earlier":
        task["request"]["time"]["end"] = "2026-08-26"
    elif case == "unrelated":
        task["request"]["metric_codes"] = ["personal"]
    elif case == "wrong_unit":
        scope["unit"] = "户"
    elif case == "wrong_count":
        scope["value"] = 3
    elif case == "wrong_refs":
        scope["input_refs"] = ["personal", "second_personal"]
    elif case == "other_scope":
        task["request"]["org_codes"] = ["O1"]
    elif case == "wrong_day":
        scope["date"] = "2026-08-26"
    elif case == "failed":
        task["status"] = "failed"
    elif case == "truncated":
        task["truncated"] = True
    else:
        source.pop("sample_counts")
    result = deliver(source, BALANCES + "{{total|sample_count}}。", order=False)
    assert result["partial_analysis"] and "家机构" not in result["report"]["summary"]
    assert "100万元" in result["public_answer"]
    assert ("300万元" in result["public_answer"]) == (case != "withdrawn")


@pytest.mark.parametrize("bad", [
    "逾期客户{{total|sample_count}}。", "全省第一{{total|sample_count}}。",
    "{{total|sample_count}}户。", "本次覆盖2家机构。", "逾期客户2家。", "本次覆盖3家机构。",
])
def test_sample_cannot_bind_free_premises_or_naked_numbers(bad):
    result = deliver(sample_receipt(), BALANCES + bad, order=False)
    assert result["unbound_paragraphs"] == [1]
    assert "家机构" not in result["report"]["summary"]
    assert "客户" not in result["report"]["summary"] and "第一" not in result["report"]["summary"]
    assert result["partial_analysis"] and "100万元" in result["public_answer"]
    assert result["report"]["requirement_coverage"][0]["status"] == "covered"


@pytest.mark.parametrize("history", [True, False])
def test_scoped_count_in_recovery_or_history_cannot_satisfy_values(history):
    source = sample_receipt()
    sources, service, _ = setup_report_sources(1, "final")
    sources["run-1"] = source
    for body in ["", BALANCES]:
        request = AnalysisReportRequest(
            run_refs=["run-1"], context_run_refs=["run-1"] if history else [],
            summary=body + "\n\n{{total|sample_count}}。", explicit_comparison_values=True,
            fallback=not history, preserve_valid_conclusions=not history,
            focus_refs=["total", "second_total"], required_observations=[
                dict(metric_code="total", org_codes=["O1", "O2"], dates=["2026-08-27"]),
            ],
        )
        result = compose_analysis_report(service, object(), request)
        assert "2家机构" in result["report"]["summary"]
        assert result["partial_analysis"] == (not body)
        assert not result["report"]["body_evidence"][-1].get("chart_refs")


@pytest.mark.parametrize("selection", ["latest", "latest_in_range", "exact"])
@pytest.mark.parametrize("variant", ["ok", "independent_days", "future", "invalid_owner"])
def test_sample_dates_and_owners(selection, variant):
    from ask_metric.application.verified_findings import sample_scope

    source = sample_receipt()
    spec = source["tasks"][0]["request"]
    spec["selection"] = selection
    end = "2026-08-26" if variant == "future" else "2026-08-27"
    spec["time"] = (dict(preset="latest", as_of=end) if selection == "latest"
                    else dict(start="2026-08-26", end=end))
    if variant == "independent_days":
        source["actual_dates"].append("2026-08-26")
        other = next(a for a in source["evidence_items"] if a["ref"] == "second_total")
        other["date"] = "2026-08-26"
    if variant == "invalid_owner":
        source["evidence_items"][0]["fact_id"] = "fact:points:other:0:metric_value"
    signed = sample_scope(source)
    if variant == "ok":
        assert len(signed) == 1 and signed[0]["value"] == 2
    elif variant == "independent_days" and selection == "exact":
        assert all(item["value"] == 1 for item in signed)
    else:
        assert not signed


@pytest.mark.parametrize("mode", ["change", "direction", "none"])
@pytest.mark.parametrize("reverse", [True, False])
def test_sample_inputs_cannot_become_delivered_changes(mode, reverse):
    from ask_metric.application.verified_findings import attach_analysis_findings

    source = sample_receipt()
    source["tasks"][0]["request"]["metric_codes"] = ["total_mom"]
    source = attach_analysis_findings(source)
    field = "{{total_mom|sample_count}}。"
    value = "{{total_mom|" + mode + "}}。" if mode != "none" else ""
    body = field + value if reverse else value + field
    result = report(body, source=source, explicit_comparison_values=True)
    paragraph = result["report"]["body_evidence"][0]
    assert "2家机构" in result["report"]["summary"]
    assert set(paragraph["evidence_refs"]) == {"total_mom", "second_total_mom"}
    assert paragraph["displayed_refs"] == (["total_mom"] if value else [])
    assert paragraph["chart_refs"] == (["total_mom"] if mode == "change" else [])


@pytest.mark.parametrize("preview", [False, True])
@pytest.mark.parametrize("has_balance", [True, False])
def test_diagnostic_sample_cannot_publish_an_unselected_balance(preview, has_balance):
    result = report(
        (BALANCES if has_balance else "") + "{{total|sample_count}}。", source=sample_receipt(),
        explicit_comparison_values=True, presentation={"profile":"diagnostic"}, preview=preview,
    )
    text = result["preview_text"] if preview else result["report"]["summary"]
    assert "2家机构" in text
    assert ("100万元" in text) == has_balance
    assert ("300万元" in text) == has_balance
    if not preview:
        assert result["partial_analysis"]
        assert result["report"]["body_evidence"][-1]["displayed_refs"] == []


@pytest.mark.parametrize("kind", ["composition", "classification"])
@pytest.mark.parametrize("goal", ["breakdown", "contribution", "cause"])
@pytest.mark.parametrize("recovery", [True, False])
def test_sample_does_not_invalidate_an_independent_breakdown(kind, goal, recovery):
    from test_model_explanations import deliver
    from test_report_lineage import report_source

    from ask_metric.application.verified_findings import attach_analysis_findings

    source, service, req = report_source(kind)
    parent = req.lineage_ref
    refs = [a["ref"] for a in source["evidence_items"] if a["metric_code"].endswith("-mom")]
    for index, atom in enumerate(source["evidence_items"]):
        atom.update(fact_id=f"fact:t:{index}:metric_value", role="current")
    source["tasks"] = [dict(
        task_id="t", status="succeeded", truncated=False,
        request=dict(metric_codes=[a["metric_code"] for a in source["evidence_items"]],
                     org_codes=source["org_codes"],
                     time=dict(start="2026-07-31", end="2026-08-31")),
    )]
    attach_analysis_findings(source)
    req.attribution_refs, req.lineage_ref = [parent], None
    req.summary = "".join("{{" + ref + "|change}}。" for ref in refs)
    req.summary += "{{" + parent + "|sample_count}}。"
    req.attribution_goal = goal
    if recovery:
        req.fallback = req.preserve_valid_conclusions = True
        req.focus_refs = refs
    result = deliver(req, service, [])
    assert "1家机构有数" in result["public_answer"]
    assert ("150.00%" in result["public_answer"]) == (kind == "composition")
    assert result["partial_analysis"] == (
        goal == "cause" or goal == "contribution" and kind == "classification"
    )


@pytest.mark.parametrize("mode", ["direction", "change"])
@pytest.mark.parametrize("recovery", [True, False])
def test_direction_supports_same_period_navigation_but_does_not_supply_an_amount(mode, recovery):
    source, semantics = issued_drill()
    ref = source["evidence_items"][0]["ref"]
    sources, service, _ = setup_report_sources(1, "final")
    sources["run-1"] = source
    service.semantics = lambda *_args, **_kwargs: semantics
    note = {"purpose": "follow_up", "evidence_refs": [ref], "followup_codes": ["right-a"]}
    result = compose_analysis_report(service, object(), AnalysisReportRequest(
        run_refs=["run-1"], summary="{{" + ref + "|" + mode + "}}。", interpretations=[note],
        explicit_comparison_values=True, focus_refs=[ref] if recovery else [], fallback=recovery,
        preserve_valid_conclusions=recovery,
        required_observations=[dict(metric_code="parent-a", org_codes=["A"])],
    ))
    summary = result["report"]["summary"]
    assert semantics.items["right-a"].name in summary
    assert "invalid_interpretations" not in result
    assert ("1万元" in summary) == (mode == "change")
    assert result["report"]["requirement_coverage"][0]["status"] == (
        "covered" if mode == "change" else "facts_only"
    )


@pytest.mark.parametrize("swapped", [False, True])
@pytest.mark.parametrize("wrong", [False, True])
@pytest.mark.parametrize("via_note", [False, True])
def test_same_bound_comparison_in_body_and_note_keeps_the_authors_order(swapped, wrong, via_note):
    subject, peer = "甲机构余额{{total}}", "乙机构余额{{second_total}}"
    if swapped:
        subject, peer = peer, subject
    word = "高于" if swapped != wrong else "低于"
    sentence = subject + "，" + word + peer + "。"
    note = observation(sentence, "total", "second_total", relation="lt")
    result = deliver(peers(), BALANCES if via_note else sentence, [note] if via_note else [])
    text = result["report"]["summary"]
    displayed = sentence.replace("{{total}}", "100万元").replace("{{second_total}}", "300万元")
    if wrong:
        assert displayed not in text
        if via_note:
            assert result["interpretation_issues"] == {"1": "expression"}
        return
    assert displayed in text
    assert not result["partial_analysis"] and not result.get("missing_comparison_count")


@pytest.mark.parametrize("suffix", ["，位居全省第一。", "，前者实际更高。", "。另有隐含差额。"])
def test_correct_order_cannot_authorize_an_additional_statement(suffix):
    note = observation("甲机构{{total}}低于乙机构{{second_total}}" + suffix,
                       "total", "second_total", relation="lt")
    result = deliver(peers(), BALANCES, [note])
    assert suffix not in result["public_answer"]
    assert "低于" in result["public_answer"]
    assert result["interpretation_issues"] == {"1": "expression"}
    assert not result.get("missing_comparison_count")


@pytest.mark.parametrize("recovery,history", [(False, False), (True, False), (False, True)])
@pytest.mark.parametrize("bad", [None, "premise", "binding", "changed", "comparison", "linked"])
@pytest.mark.parametrize("reverse", [False, True])
def test_planned_checks_are_not_results_or_claims(recovery, history, bad, reverse):
    source, semantics = issued_drill("parent")
    ref = source["evidence_items"][0]["ref"]
    sources, service, _ = setup_report_sources(1, "final")
    sources["run-1"] = source
    service.semantics = lambda *_args, **_kwargs: semantics

    def bind(code, label):
        semantics.items[code] = semantics.items[code].model_copy(update={"name": label})
        return semantics.binding(semantics.descriptor(code), "")

    field = bind("extra", "合同期限")
    term = bind("left", "续存期限分布")
    closing = bind("right", "结息日")
    outflow = bind("right-a", "资金转出时间")
    first = dict(purpose="follow_up", evidence_refs=[ref],
                 investigation=dict(inspect=[term], group_by=[field]))
    second = dict(purpose="hypothesis", evidence_refs=[ref],
                  investigation=dict(inspect=[outflow], contrast=[closing], group_by=[field]))
    if bad == "premise":
        second["text"] = "建议按合同期限核实本行位居全省第一的原因。"
    if bad == "binding":
        second["investigation"]["contrast"] = ["forged"]
    if bad == "changed":
        bind("right", "调整后口径")
    if bad == "comparison":
        second["comparisons"] = [dict(input_refs=[ref], measure="value", relation="gt")]
    if bad == "linked":
        second["evidence_refs"] = ["unknown"]
    options = dict(
        run_refs=["run-1"], summary="{{" + ref + "}}。", explicit_comparison_values=True,
        context_run_refs=["run-1"] if history else [],
        focus_refs=[ref] if history or recovery else [], fallback=recovery,
        preserve_valid_conclusions=recovery, interpretations=[second, first] if reverse
        else [first, second],
        required_observations=[] if history else [dict(metric_code="parent", org_codes=["A"])],
    )
    result = compose_analysis_report(service, object(), AnalysisReportRequest(**options))
    text = result["report"]["summary"]
    assert all(word in text for word in ("合同期限", "续存期限分布", "1万元", "分组"))
    assert ("结息日" in text and "资金转出时间" in text) == (bad is None)
    if not bad:
        assert (text.index("结息日") < text.index("续存期限分布")) == reverse
        assert "待验证" in text
    assert not any(word in text for word in ("位居", "第一", "调整后口径", "forged", term))
    assert result["row_count"] == 1 and {r["ref"] for r in result["evidence_items"]} == {ref}
    assert result.get("invalid_interpretations", []) == ([1 if reverse else 2] if bad else [])
    if not history:
        assert result["report"]["requirement_coverage"][0]["status"] == "covered"
        assert result["partial_analysis"] == bool(bad)
    assert not result.get("unbound_paragraphs")
    assert not result.get("missing_comparison_count")


@pytest.mark.parametrize("value,relation,operator", [
    ("1000000", "eq", "等于"), ("1000000.01", "lt", "低于"), ("999999.99", "gt", "高于"),
])
def test_presentation_precision_is_not_a_reason_to_rewrite_the_claim(value, relation, operator):
    sentence = "甲机构余额{{total}}" + operator + "乙机构余额{{second_total}}。"
    note = observation(sentence, "total", "second_total", relation=relation)
    result = deliver(peers(value), BALANCES, [note])
    assert not result.get("invalid_interpretations") and not result["partial_analysis"]
    assert not result.get("missing_comparison_count")
    if relation != "eq":
        assert value in result["report"]["summary"].replace(",", "")


@pytest.mark.parametrize("ambiguous", [False, True])
def test_theme_candidate_retains_a_unique_parent_and_period(ambiguous):
    from test_metric_comparison_bindings import bind, metric

    names = ["base", "other"] if ambiguous else ["base"]
    items = [metric(code, "当日数") for code in names] + [metric("year", "较年初")]
    semantics, _ = bind(items, names)
    family = {"topic": "cost", "metric_id": "expense"}
    semantics.topic_attributes = {code: {"analysis_hint": family} for code in names}
    semantics.topic_attributes["year"] = {
        "analysis_hint": dict(family, comparison="ytd", comparison_role="difference")
    }
    given = [semantics.descriptor(code) for code in names]
    result = semantics.comparison_candidates(given)
    if ambiguous:
        assert not result
    else:
        assert result[0]["comparison_period"] == "ytd" and result[0]["base_metric_code"] == "base"
        assert semantics.resolve(result[0]["binding_ref"])["code"] == "year"


@pytest.mark.parametrize("purpose", ["follow_up", "hypothesis"])
def test_verified_sign_is_a_valid_investigation_anchor_without_a_magnitude(purpose):
    source, semantics = issued_drill()
    fact = source["evidence_items"][0]
    fact.update(value_policy="source_raw_v1", unit=None)
    source["metric_descriptors"][0].update(
        value_policy="source_raw_v1", unit=None, quantity_kind="ratio", source_value_encoding=None
    )
    refs = [semantics.binding(semantics.descriptor(code), "") for code in ["left", "right"]]
    sources, service, _ = setup_report_sources(1, "final")
    sources["run-1"] = source
    service.semantics = lambda *_args, **_kwargs: semantics
    result = compose_analysis_report(service, object(), AnalysisReportRequest(
        run_refs=["run-1"], summary="{{" + fact["ref"] + "|direction}}。",
        interpretations=[dict(purpose=purpose, evidence_refs=[fact["ref"]],
                              investigation=dict(inspect=refs[:1], contrast=refs[1:]))],
        explicit_comparison_values=True,
        required_observations=[dict(metric_code="parent-a", org_codes=["A"])],
    ))
    assert "invalid_interpretations" not in result
    assert semantics.items["left"].name in result["report"]["summary"]
    assert result["report"]["requirement_coverage"][0]["status"] == "facts_only"
    assert "万元" not in result["report"]["summary"]


@pytest.mark.parametrize("variant", [
    "consistent", "owner", "base", "duplicate_id", "conflict", "missing_id", "same_ref",
])
def test_sample_checks_each_input_before_org_deduplication(variant):
    from ask_metric.application.verified_findings import sample_scope

    source = sample_receipt()
    first = next(a for a in source["evidence_items"] if a["ref"] == "total")
    second = next(a for a in source["evidence_items"] if a["ref"] == "second_total")
    other = dict(first, ref="extra", fact_id="fact:points:100:metric_value")
    if variant == "owner":
        other["fact_id"] = "fact:elsewhere:100:current_value"
    if variant == "base":
        other["fact_id"] = "fact:points:100:base_value"
    if variant == "missing_id":
        other.pop("fact_id")
    if variant == "duplicate_id":
        second["fact_id"] = first["fact_id"]
    if variant == "conflict":
        other["value"] = "-10"
    if variant == "same_ref":
        other["ref"] = "second_total"
    source["evidence_items"].append(other)
    counts = sample_scope(source)
    if variant == "consistent":
        assert [item["value"] for item in counts] == [2]
        assert set(counts[0]["input_refs"]) == {"total", "second_total"}
    else:
        assert not counts


def test_duplicate_count_claim_is_not_hidden_by_an_equal_valid_count():
    source = sample_receipt()
    source["sample_counts"].append(dict(source["sample_counts"][0], value=3))
    result = deliver(source, BALANCES + "{{total|sample_count}}。", order=False)
    assert "家机构" not in result["report"]["summary"]
    assert result["partial_analysis"] and "300万元" in result["report"]["summary"]


@pytest.mark.parametrize("key", ["ref", "fact_id"])
def test_sample_conflict_is_local_to_groups_sharing_the_identity(key):
    from ask_metric.application.verified_findings import sample_scope

    source = sample_receipt()
    facts = [a for a in source["evidence_items"] if a["ref"] in {"total", "second_total"}]
    source["evidence_items"] = [
        dict(fact, ref=f"r{idx}-{j}", metric_code=code,
             fact_id=f"fact:points:{idx * 2 + j}:metric_value")
        for idx, code in enumerate(["total", "left", "right"])
        for j, fact in enumerate(facts)
    ]
    source["tasks"][0]["request"]["metric_codes"] = ["total", "left", "right"]
    assert len(sample_scope(source)) == 3
    source["evidence_items"][2][key] = source["evidence_items"][0][key]
    assert [s["metric_code"] for s in sample_scope(source)] == ["right"]


@pytest.mark.parametrize("income", [False, True])
@pytest.mark.parametrize("case,recovery,history", [
    (variant, recover, reuse)
    for variant in ("point", "name", "date", "cumulative", "rank", "extra", "unbound")
    for recover, reuse in [(False, False), (True, False), (False, True)]
] + [
    ("why", False, False), ("wrong_day", False, False), ("yoy", False, False),
    ("wrong_day", True, False), ("yoy", True, False),
])
def test_reporting_date_limit_is_independent_of_unmet_obligations(case, income, recovery, history):
    from test_required_relations import point_with_notes, single_value_case

    options, name, value = single_value_case(income, extra=None)
    source = options["source"]
    metric = source["metric_descriptors"][0]
    metric.update(semantic_status="catalog_only", value_basis="当日数",
                  frequency=None, quantity_kind=None)
    goal = options["required_observations"][0]
    if case == "wrong_day":
        goal["dates"] = ["2025-08-27"]
    elif case == "yoy":
        goal["comparisons"] = ["yoy"]
    elif case == "why":
        options["presentation"] = {"profile": "diagnostic"}
    label = {"point": "", "date": "2026-08-27" + name, "cumulative": "本年累计" + name,
             "rank": "本期全辖第一的" + name}.get(case, name)
    body = label + value + "。" + ("该项为本季度累计。" if case == "extra" else "")
    notes = [dict(observation("调查全辖居首的原因。", "total"), purpose="follow_up")]
    result = point_with_notes(options, body, notes if case == "unbound" else [],
                              recovery=recovery, history=history)
    good = case in {"point", "name", "date"}
    assert result["partial_analysis"] != good
    assert "未确认累计起点" in result["public_answer"]
    assert all(word not in result["public_answer"] for word in ("第一", "居首", "本年", "本季度"))
    if good:
        assert not result.get("unbound_paragraphs")
        assert not any("累计起点" in gap for gap in result["gaps"])
        assert any("累计起点" in note for note in result["report"]["presentation"]["limitations"])


@pytest.mark.parametrize("income", [True, False])
@pytest.mark.parametrize("recovery,history", [(False, False), (True, False), (False, True)])
@pytest.mark.parametrize("formatting", [
    "本行的{}为", "您问的{}是", "本次查到的{}为", "{}（报表日2026-08-27）为",
])
def test_reporting_day_label_does_not_define_a_period_goal(income, recovery, history, formatting):
    from test_required_relations import point_with_notes, single_value_case

    options, name, value = single_value_case(income, extra=None)
    options["source"]["metric_descriptors"][0].update(
        semantic_status="catalog_only", value_basis="当日数", frequency=None, quantity_kind=None,
    )
    answer = point_with_notes(options, formatting.format(name) + value + "。", [],
                              recovery=recovery, history=history)
    assert not answer["partial_analysis"] and not answer["gaps"]
    assert "累计起点" in answer["public_answer"]
    assert any("累计起点" in s for s in answer["report"]["presentation"]["limitations"])


@pytest.mark.parametrize("where", ["note", "body", "both"])
@pytest.mark.parametrize("swapped,connector", [
    (False, "少于"), (False, "不及"), (False, "小于"),
    (True, "多于"), (True, "超过"), (True, "大于"),
])
def test_delivered_order_does_not_depend_on_connective_words(where, swapped, connector):
    parts = ["甲机构各项存款余额{{total}}", "乙机构各项存款余额{{second_total}}"]
    if swapped:
        parts.reverse()
    claim = connector.join(parts) + "。"
    note = observation(claim, "total", "second_total", relation="lt")
    if where == "both":
        note.pop("text")
    result = deliver(peers(), BALANCES if where == "note" else claim,
                     [] if where == "body" else [note])
    assert "100万元" in result["public_answer"] and "300万元" in result["public_answer"]
    assert not result.get("missing_comparison_count")
    assert result["report"]["requirement_coverage"][0]["status"] == "covered"
    assert not result.get("unbound_paragraphs") and not result.get("invalid_interpretations")
    assert not result["partial_analysis"]


@pytest.mark.parametrize("swapped", [False, True])
@pytest.mark.parametrize("where", ["note", "body"])
def test_arbitrary_connective_does_not_authorize_its_own_direction(swapped, where):
    parts = ["甲机构各项存款余额{{total}}", "乙机构各项存款余额{{second_total}}"]
    if swapped:
        parts.reverse()
    for connector in (["少于", "不及", "小于"] if swapped else ["多于", "超过", "大于"]):
        claim = connector.join(parts) + "。"
        note = observation(claim, "total", "second_total", relation="lt")
        result = deliver(peers(), BALANCES if where == "note" else claim,
                         [] if where == "body" else [note])
        assert connector not in result["report"]["summary"]
        if where == "body":
            listing = deliver(peers(), claim, order=False)
            assert connector not in listing["public_answer"]
            assert "低于" not in listing["public_answer"] and "高于" not in listing["public_answer"]


@pytest.mark.parametrize("recovery,history", [(False, False), (True, False), (False, True)])
@pytest.mark.parametrize("label", ["存款余额", "甲行的存款余额", "个人存款余额"])
def test_official_measure_cannot_be_reduced_to_another_metric(ledger, recovery, history, label):
    from test_delivery_receipts import DAY, issue

    receipt = issue(ledger, "A", ("part",), batch=False)
    ref = next(a["ref"] for a in receipt["evidence_items"] if a["type"] == "fact")
    request = AnalysisReportRequest(
        run_refs=[receipt["run_ref"]], context_run_refs=[receipt["run_ref"]] if history else [],
        summary=label + "为{{" + ref + "}}。", explicit_comparison_values=True,
        required_observations=[] if history else [
            dict(metric_code="part", org_codes=["A"], dates=[DAY]),
        ],
        focus_refs=[ref] if recovery or history else [], preserve_valid_conclusions=recovery,
        fallback=recovery,
    )
    try:
        result = compose_analysis_report(ledger.service, ledger.actor, request)
    except ApplicationError as exc:
        assert label != "个人存款余额" and exc.code == "ANALYSIS_REPORT_REFERENCE"
        return
    assert result["partial_analysis"] == (label != "个人存款余额")
    if label == "个人存款余额":
        assert "累计起点" in result["public_answer"]


@pytest.mark.parametrize("batch", [False, True])
@pytest.mark.parametrize("position", ["note", "body", "list", "opposite", "wanted_list"])
@pytest.mark.parametrize("operator", ["低于", "少于"])
def test_same_day_raw_order_outlives_uncertain_period(ledger, position, operator, batch):
    from test_delivery_receipts import DAY, issue

    receipt = issue(ledger, "AB", ("total",), batch=batch)
    refs = {a["org_code"]: a["ref"] for a in receipt["evidence_items"] if a["type"] == "fact"}
    left, right = ["甲行存款余额{{" + refs["A"] + "}}", "乙行存款余额{{" + refs["B"] + "}}"]
    statement = left + ("高于" if position == "opposite" else operator) + right + "。"
    listing = left + "，" + right + "。"
    query = dict(metric_code="total", org_codes=["A", "B"], dates=[DAY])
    if position != "wanted_list":
        query["relation"] = "order"
    request = AnalysisReportRequest(
        run_refs=[receipt["run_ref"]],
        summary=listing if position in {"list", "wanted_list", "note"} else statement,
        explicit_comparison_values=True, required_observations=[query],
        interpretations=[observation(statement, refs["A"], refs["B"], relation="lt")]
        if position == "note" else [],
    )
    result = compose_analysis_report(ledger.service, ledger.actor, request)
    assert "高于" not in result["public_answer"] and "累计起点" in result["public_answer"]
    if position in {"list", "opposite"}:
        assert result["partial_analysis"]
    else:
        assert not result["partial_analysis"] and not result.get("missing_comparison_count")
        assert result["report"]["requirement_coverage"][0]["status"] == "covered"
        assert ("低于" in result["report"]["summary"]) == (position != "wanted_list")


@pytest.mark.parametrize("amount", ["3000000", "1000000", "999999.99"])
@pytest.mark.parametrize("swapped", [True, False])
@pytest.mark.parametrize("joint", ["和", "，以及", "，另列"])
def test_two_visible_points_answer_a_listing_without_a_relation(amount, swapped, joint):
    parts = ["甲机构各项存款余额{{total}}", "乙机构各项存款余额{{second_total}}"]
    if swapped:
        parts.reverse()
    source = peers(amount)
    draft = joint.join(parts) + "。"
    result = deliver(source, draft, order=False)
    body = result["report"]["summary"]
    assert body.index("甲机构") > body.index("乙机构") if swapped else (
        body.index("乙机构") > body.index("甲机构")
    )
    assert body.count("万元") == 2 and not any(t in body for t in ("低于", "高于", "相等"))
    assert result["report"]["requirement_coverage"][0]["status"] == "covered"
    assert not result["partial_analysis"] and not result.get("unbound_paragraphs")
    preview = deliver(source, draft, order=False, preview=True)
    assert not preview.get("preview_text") or preview["preview_text"] in result["public_answer"]


@pytest.mark.parametrize("joint", ["高于", "超过800万元，", "排名第一。另有"])
def test_two_points_do_not_sign_external_claims(joint):
    draft = joint.join(["甲机构各项存款余额{{total}}", "乙机构各项存款余额{{second_total}}"])
    result = deliver(peers(), draft + "。", order=False)
    assert result["partial_analysis"] and joint.split("。")[0] not in result["public_answer"]


@pytest.mark.parametrize("mark", ["**", "__"])
@pytest.mark.parametrize("compare", [True, False])
@pytest.mark.parametrize("scope", ["value", "both"])
def test_bound_pair_preserves_emphasis_across_a_projection(mark, compare, scope):
    parts = []
    for org, ref in [("甲机构", "total"), ("乙机构", "second_total")]:
        key, token = org + "余额", "{{" + ref + "}}"
        parts.append(mark + key + token + mark if scope == "both" else key + mark + token + mark)
    draft = "和".join(parts) + "。"
    result = deliver(peers(), draft, order=compare)
    preview = deliver(peers(), draft, order=compare, preview=True)["preview_text"]
    for displayed in [preview, result["report"]["summary"]]:
        for part in parts:
            assert part.replace("{{total}}", "100万元").replace(
                "{{second_total}}", "300万元"
            ) in displayed
        assert displayed.count(mark) == 4
        assert ("低于" in displayed) == compare


@pytest.mark.parametrize("income", [True, False])
@pytest.mark.parametrize("recovery,history", [(False, False), (True, False), (False, True)])
@pytest.mark.parametrize("tail,valid", [
    ("（2026-08-27）", True), ("，报表日为2026年8月27日", True),
    ("（2026-08-25）", False), ("（2026-08-27，位列第一）", False),
    ("（2026-08-27和2026-08-26）", False),
])
def test_single_value_with_trailing_day(income, recovery, history, tail, valid):
    from test_required_relations import point_with_notes, single_value_case

    options, name, value = single_value_case(income, extra=None)
    options["source"]["metric_descriptors"][0].update(
        semantic_status="catalog_only", value_basis="当日数", frequency=None, quantity_kind=None,
    )
    draft = name + "为" + value + tail + "。"
    result = point_with_notes(options, draft, [], recovery=recovery, history=history)
    assert result["partial_analysis"] != valid
    assert "累计起点" in result["public_answer"]
    assert all(t not in result["public_answer"] for t in ("第一", "2026-08-25", "2026-08-26"))
    assert not any("累计起点" in gap for gap in result["gaps"])
    assert bool(result.get("unbound_paragraphs")) != valid


@pytest.mark.parametrize("compare", [True, False])
@pytest.mark.parametrize("swapped", [True, False])
@pytest.mark.parametrize("unit", ["亿元", "万元"])
def test_joint_does_not_hide_the_unit_of_either_operand(compare, swapped, unit):
    parts = ["甲机构余额**{{total}}**" + unit, "乙机构余额{{second_total}}"]
    if swapped:
        parts.reverse()
    draft = "和".join(parts) + "。"
    for preview in [True, False]:
        if unit == "亿元":
            with pytest.raises(ApplicationError) as error:
                deliver(peers(), draft, order=compare, preview=preview)
            assert error.value.code == "ANALYSIS_REPORT_FORMAT"
        else:
            result = deliver(peers(), draft, order=compare, preview=preview)
            text = result["preview_text"] if preview else result["report"]["summary"]
            assert "**100万元**" in text and text.count("万元") == 2
            assert not result.get("unbound_paragraphs")


@pytest.mark.parametrize("recovery,history", [(False, False), (True, False), (False, True)])
@pytest.mark.parametrize("sign", ["gt", "lt"])
@pytest.mark.parametrize("case", ["open", "point", "stale", "known", "premise", "second"])
def test_different_unobserved_hypotheses_are_not_results(recovery, history, sign, case):
    source, semantics = issued_drill()
    anchor = source["evidence_items"][0]["ref"]
    sources, service, _ = setup_report_sources(1, "final")
    sources["run-1"] = source
    service.semantics = lambda *_args, **_kwargs: semantics
    code = {"point": "left", "known": "parent-a"}.get(case, "left-a")
    test = semantics.binding(semantics.descriptor(code), "")
    question = dict(
        purpose="hypothesis", evidence_refs=[anchor], investigation=dict(inspect=[test], sign=sign),
    )
    if case == "stale":
        semantics.items[code] = semantics.items[code].model_copy(update={"name": "已变更"})
    if case == "premise":
        question["text"] = "请核实全辖第一的原因。"
    notes = [question]
    if case == "second":
        notes.append(dict(purpose="follow_up", evidence_refs=[anchor], text="核实全辖第一的原因。"))
    request = AnalysisReportRequest(
        run_refs=["run-1"], summary="{{" + anchor + "|change}}。", interpretations=notes,
        context_run_refs=["run-1"] if history else [], explicit_comparison_values=True,
        focus_refs=[anchor] if recovery or history else [], fallback=recovery,
        preserve_valid_conclusions=recovery, required_observations=[] if history else [
            dict(metric_code="parent-a", org_codes=["A"]),
        ],
    )
    result = compose_analysis_report(service, object(), request)
    body = result["report"]["summary"]
    assert "全辖第一" not in result["public_answer"] and "已变更" not in body
    assert "1万元" in body and not result.get("unbound_paragraphs")
    assert {e["ref"] for e in result["evidence_items"]} == {anchor}
    assert not result.get("missing_comparison_count")
    if case in {"open", "second"}:
        assert "待验证" in body and "短期产品余额较同期" in body
        assert ("＜ 0" in body) == (sign == "lt")
        assert ("＞ 0" in body) == (sign == "gt")
        assert result.get("invalid_interpretations", []) == ([2] if case == "second" else [])
    else:
        assert result["invalid_interpretations"] == [1] and "待验证" not in body
    if not history:
        assert result["report"]["requirement_coverage"][0]["status"] == "covered"
        assert result["partial_analysis"] == (case != "open")


@pytest.mark.parametrize("swapped", [True, False])
def test_bound_note_retains_selected_labels_and_order(swapped):
    parts = ["甲机构余额**{{total}}**", "乙机构余额**{{second_total}}**"]
    if swapped:
        parts.reverse()
    note = observation(("大于" if swapped else "小于").join(parts) + "。",
                       "total", "second_total", relation="lt")
    result = deliver(peers(), BALANCES, [note])
    lead = result["report"]["summary"].splitlines()[0]
    assert ("甲机构余额**100万元**" in lead and "乙机构余额**300万元**" in lead)
    assert lead.startswith("乙机构" if swapped else "甲机构")
    assert ("高于" if swapped else "低于") in lead and not result["partial_analysis"]


@pytest.mark.parametrize("mode", ["sign", "plan", "navigation", "mixed"])
@pytest.mark.parametrize("recovery,history", [(False, False), (True, False), (False, True)])
def test_next_steps_follow_the_answer_already_shown(mode, recovery, history):
    source, semantics = issued_drill()
    anchor = source["evidence_items"][0]["ref"]
    sources, service, _ = setup_report_sources(1, "final")
    sources["run-1"] = source
    service.semantics = lambda *_args, **_kwargs: semantics
    item, group = [semantics.binding(semantics.descriptor(c), "") for c in ["left-a", "right"]]
    expected = {
        "sign": dict(purpose="hypothesis", investigation=dict(inspect=[item], sign="gt")),
        "plan": dict(purpose="follow_up", investigation=dict(inspect=[item], group_by=[group])),
        "navigation": dict(purpose="follow_up", followup_codes=["left-a"]),
    }
    checks = list(expected.values()) if mode == "mixed" else [expected[mode]]
    notes = [dict(check, evidence_refs=[anchor]) for check in checks]
    args = dict(
        run_refs=["run-1"], summary="{{" + anchor + "|change}}。", explicit_comparison_values=True,
        context_run_refs=["run-1"] if history else [],
        required_observations=[] if history else [dict(metric_code="parent-a", org_codes=["A"])],
        focus_refs=[anchor] if recovery or history else [],
    )
    preview = compose_analysis_report(
        service, object(), AnalysisReportRequest(**{
            **args, "preview": True, "focus_refs": [anchor] if history else [],
        })
    )
    result = compose_analysis_report(service, object(), AnalysisReportRequest(
        **args, interpretations=notes, fallback=recovery, preserve_valid_conclusions=recovery
    ))
    report = result["report"]
    assert preview["preview_text"] and report["summary"].startswith(preview["preview_text"])
    assert not result.get("invalid_interpretations") and not result["partial_analysis"]
    assert report["body_evidence"][0]["evidence_refs"] == [anchor]
    assert [e.get("interpretation_index") for e in report["body_evidence"] if
            "interpretation_index" in e] == list(range(1, len(notes) + 1))
    for paragraph, record in enumerate(report["body_evidence"], 1):
        assert paragraph == record["paragraph"]
        if "interpretation_index" in record:
            assert record["displayed_refs"] == [] and record["chart_refs"] == []


@pytest.mark.parametrize("swapped", [False, True])
@pytest.mark.parametrize("unit", ["亿元", "万元"])
def test_bound_comparison_checks_both_display_units(swapped, unit):
    sides = ["甲机构余额**{{total}}**" + unit, "乙机构余额**{{second_total}}**"]
    if swapped:
        sides.reverse()
    note = observation(("大于" if swapped else "小于").join(sides) + "。",
                       "total", "second_total", relation="lt")
    result = deliver(peers(), BALANCES, [note])
    assert "亿元" not in result["public_answer"] and not result.get("missing_comparison_count")
    if unit == "亿元":
        assert result.get("interpretation_issues") == {"1": "expression"}
        assert result["partial_analysis"]
    else:
        assert not result["partial_analysis"] and "**100万元**" in result["public_answer"]


@pytest.mark.parametrize("case", ["period", "amount", "role", "value", "order", "reason"])
def test_proposed_sign_neither_changes_basis_nor_answers_a_goal(case):
    source, semantics = issued_drill()
    anchor = source["evidence_items"][0]["ref"]
    sources, service, _ = setup_report_sources(1, "final")
    sources["run-1"] = source
    service.semantics = lambda *_args, **_kwargs: semantics
    code = "left-b" if case == "period" else "left-a"
    inspect = [semantics.binding(semantics.descriptor(code), "")]
    if case == "amount":
        inspect.append(semantics.binding(semantics.descriptor("right-a"), ""))
    note = dict(
        purpose="follow_up" if case == "role" else "hypothesis",
        evidence_refs=[anchor], investigation=dict(inspect=inspect, sign="lt"),
    )
    goals = [dict(metric_code="parent-a", org_codes=["A"])]
    if case in {"value", "order"}:
        goals.append(dict(metric_code=code, org_codes=["A", "B"], relation="order")
                     if case == "order" else dict(metric_code=code, org_codes=["A"]))
    options = {"presentation": {"profile": "diagnostic"}} if case == "reason" else {}
    result = compose_analysis_report(service, object(), AnalysisReportRequest(
        run_refs=["run-1"], summary="{{" + anchor + "|change}}。", interpretations=[note],
        explicit_comparison_values=True, required_observations=goals, **options,
    ))
    assert result["partial_analysis"] and "1万元" in result["public_answer"]
    if case in {"period", "amount", "role"}:
        assert result.get("interpretation_issues") == {"1": "investigation.sign"}
        assert "＜ 0" not in result["public_answer"]
    else:
        assert result["report"]["requirement_coverage"][0]["status"] != "covered"
        if case == "order":
            assert result["missing_comparison_count"] == 1


@pytest.mark.parametrize("recovery,history", [(False, False), (True, False), (False, True)])
@pytest.mark.parametrize("plan", ["group", "codes", "test"])
@pytest.mark.parametrize("addition", ["action", "other", "premise", "amount", "reference", "stale"])
def test_navigation_survives_only_its_own_additional_comment(recovery, history, plan, addition):
    source, semantics = issued_drill()
    ref = source["evidence_items"][0]["ref"]
    sources, service, _ = setup_report_sources(1, "final")
    sources["run-1"] = source
    service.semantics = lambda *_args, **_kwargs: semantics
    field, group = [semantics.binding(semantics.descriptor(c), "") for c in ["left-a", "right"]]
    extra = {
        "action": "按合同期限对照续存分布。",
        "other": "核查合同到期前后的资金去向。",
        "premise": "核查该项在全辖居首的原因。",
        "amount": "核查已有75万元转出的原因。",
        "reference": "进一步核对{{other}}的差异。",
        "stale": "核查到期情况。",
    }[addition]
    selection = {
        "group": dict(purpose="follow_up", investigation=dict(inspect=[field], group_by=[group])),
        "codes": dict(purpose="follow_up", followup_codes=["left-a"]),
        "test": dict(purpose="hypothesis", investigation=dict(inspect=[field], sign="gt")),
    }[plan]
    name = semantics.items["left-a"].name
    if addition == "stale":
        del semantics.items["left-a"]
    note = dict(evidence_refs=[ref], text=extra, **selection)
    result = compose_analysis_report(service, object(), AnalysisReportRequest(
        run_refs=["run-1"], summary="{{" + ref + "|change}}。", explicit_comparison_values=True,
        interpretations=[note], focus_refs=[ref] if history or recovery else [],
        context_run_refs=["run-1"] if history else [], fallback=recovery,
        preserve_valid_conclusions=recovery,
        required_observations=[] if history else [dict(metric_code="parent-a", org_codes=["A"])],
    ))
    body = result["report"]["summary"]
    assert not result.get("unbound_paragraphs") and "1万元" in body
    assert (name in body) == (addition != "stale")
    assert all(t not in result["public_answer"] for t in ("居首", "75万元", "other"))
    if addition != "stale":
        assert result["report"]["body_evidence"][1]["interpretation_index"] == 1
        assert result["report"]["body_evidence"][1]["displayed_refs"] == []
        if plan == "group":
            assert semantics.items["right"].name in body
        if plan == "test":
            assert "＞ 0" in body
    if not history:
        assert result["report"]["requirement_coverage"][0]["status"] == "covered"
    if addition not in {"action", "other"}:
        assert result["partial_analysis"] and result["invalid_interpretations"] == [1]


@pytest.mark.parametrize("connector", ["，", "，而", "和", "超过", "高于", "本省第一，略低于"])
@pytest.mark.parametrize("declared", [True, False])
@pytest.mark.parametrize("order", [True, False])
def test_two_values_never_acquire_a_relation_from_unverified_words(connector, declared, order):
    draft = "甲机构余额{{total}}" + connector + "乙机构余额{{second_total}}。"
    claim = observation("比较", "total", "second_total", relation="lt")
    claim.pop("text")
    result = deliver(peers(), draft, [claim] if declared else [], order=order)
    body = result["report"]["summary"]
    assert "100万元" in body and "300万元" in body
    assert "高于" not in body and "超过" not in body and "本省第一" not in body
    assert body.count("低于") == int(declared)
    assert result.get("missing_comparison_count", 0) == int(order and not declared)
    status = result["report"]["requirement_coverage"][0]["status"]
    assert status == ("facts_only" if order and not declared else "covered")
    if connector == "高于":
        assert result["unbound_paragraphs"] == [1]
    if order and not declared:
        assert result["comparison_repairs"] == [
            dict(input_refs=["total", "second_total"], relation="lt")
        ]
    preview = deliver(peers(), draft, order=order, preview=True)["preview_text"]
    assert "高于" not in preview and "低于" not in preview and "超过" not in preview


@pytest.mark.parametrize("connector", ["，", "，而", "低于", "高于"])
@pytest.mark.parametrize("in_note", [True, False])
@pytest.mark.parametrize("reverse_pair", [True, False])
def test_order_conflict_requires_an_actual_opposite_relation(connector, in_note, reverse_pair):
    draft = "甲机构余额{{total}}" + connector + "乙机构余额{{second_total}}。"
    claim = (
        observation(draft, "second_total", "total", relation="gt") if reverse_pair
        else observation(draft, "total", "second_total", relation="lt")
    )
    if not in_note:
        claim.pop("text")
    result = deliver(peers(), BALANCES if in_note else draft, [claim])
    body = result["report"]["summary"]
    assert body.count("低于") + body.count("高于") == 1
    assert not result.get("missing_comparison_count")
    assert result["report"]["requirement_coverage"][0]["status"] == "covered"
    assert result["partial_analysis"] == (connector == "高于")
    assert bool(result.get("unbound_paragraphs")) == (not in_note and connector == "高于")
    assert bool(result.get("invalid_interpretations")) == (in_note and connector == "高于")


@pytest.mark.parametrize("recovery", [False, True])
@pytest.mark.parametrize("draft", [
    "相差54万元。", "已占第5名。", "核对{{other}}。", "甲行余额{{total}}的变化为{{personal}}。",
])
@pytest.mark.parametrize("relation", ["lt", "gt"])
def test_comparison_operands_are_independent_of_an_unusable_attachment(recovery, draft, relation):
    note = observation(draft, "total", "second_total", relation=relation)
    sources, service, _ = setup_report_sources(1, "final")
    sources["run-1"] = peers()
    result = compose_analysis_report(service, object(), AnalysisReportRequest(
        run_refs=["run-1"], summary=BALANCES, explicit_comparison_values=True,
        required_observations=[dict(metric_code="total", org_codes=["O1", "O2"],
                                    dates=["2026-08-27"], relation="order")],
        interpretations=[note], fallback=recovery, preserve_valid_conclusions=recovery,
        focus_refs=["total", "second_total"] if recovery else [],
    ))
    assert result["partial_analysis"]
    assert result["invalid_interpretations"] == [1]
    assert not result.get("unbound_paragraphs")
    assert ("低于" in result["report"]["summary"]) == (relation == "lt")
    assert "高于" not in result["report"]["summary"]
    assert not any(word in result["public_answer"] for word in ["54万元", "第5名", "other", "甲行"])
    assert bool(result.get("missing_comparison_count")) == (relation == "gt")
    assert result["report"]["requirement_coverage"][0]["status"] == (
        "covered" if relation == "lt" else "facts_only"
    )


@pytest.mark.parametrize("history,recovery", [(False, False), (True, False), (False, True)])
def test_same_investigation_does_not_duplicate_after_omitting_unsupported_text(history, recovery):
    source, semantics = issued_drill("parent")
    ref = source["evidence_items"][0]["ref"]
    sources, service, _ = setup_report_sources(1, "final")
    sources["run-1"] = source
    service.semantics = lambda *_args, **_kwargs: semantics
    selection = dict(purpose="follow_up", evidence_refs=[ref], followup_codes=["left"])
    notes = [dict(selection, text="甲行位居全省第一。"), selection,
             dict(selection, text="涉及45万元。"), dict(selection, followup_codes=["right"])]
    result = compose_analysis_report(service, object(), AnalysisReportRequest(
        run_refs=["run-1"], summary="{{" + ref + "}}。", interpretations=notes,
        focus_refs=[ref] if history or recovery else [], fallback=recovery,
        context_run_refs=["run-1"] if history else [], preserve_valid_conclusions=recovery,
        explicit_comparison_values=True,
    ))
    text = result["report"]["summary"]
    assert text.count(semantics.items["left"].name) == 1
    assert text.count(semantics.items["right"].name) == 1
    assert "第一" not in text and "45万元" not in text
    assert result["invalid_interpretations"] == [1, 3]
    indices = [p.get("interpretation_index") for p in result["report"]["body_evidence"]]
    assert indices == [None, 2, 4]


@pytest.mark.parametrize("history,recovery", [(False, False), (True, False), (False, True)])
@pytest.mark.parametrize("proposal", ["fields", "navigation"])
@pytest.mark.parametrize("variant", ["ok", "wrong_org", "rank", "number", "unknown"])
def test_investigation_can_keep_a_verified_authored_premise(history, recovery, proposal, variant):
    source, semantics = issued_drill("parent")
    ref = source["evidence_items"][0]["ref"]
    sources, service, _ = setup_report_sources(1, "final")
    sources["run-1"] = source
    service.semantics = lambda *_args, **_kwargs: semantics
    fields = [semantics.binding(semantics.descriptor(c), "") for c in ["left", "right"]]
    plan = (
        dict(investigation=dict(inspect=fields[:1], contrast=fields[1:]))
        if proposal == "fields" else dict(followup_codes=["left"])
    )
    name = semantics.items["parent"].name
    original = "甲行" + name + "为**{{" + ref + "}}**。"
    extra = {
        "ok": original, "wrong_org": original.replace("甲行", "乙行"),
        "rank": original + "处于全省首位。", "number": original.replace("为", "为54万元"),
        "unknown": original.replace(ref, "unknown"),
    }[variant]
    result = compose_analysis_report(service, object(), AnalysisReportRequest(
        run_refs=["run-1"], summary="{{" + ref + "}}。", explicit_comparison_values=True,
        interpretations=[dict(purpose="follow_up", evidence_refs=[ref], text=extra, **plan)],
        focus_refs=[ref] if history or recovery else [], preserve_valid_conclusions=recovery,
        context_run_refs=["run-1"] if history else [], fallback=recovery,
    ))
    body = result["report"]["summary"]
    assert semantics.items["left"].name in body
    rejected = ["首位", "乙行", "54万元", "unknown"]
    assert not any(word in result["public_answer"] for word in rejected)
    assert ("甲行" + name + "为**-1万元**。" in body) == (variant == "ok")
    assert not result.get("unbound_paragraphs")
    assert bool(result.get("interpretation_issues")) == (variant != "ok")
    assert result["report"]["body_evidence"][1]["displayed_refs"] == []


@pytest.mark.parametrize("recovery,history", [(False, False), (True, False), (False, True)])
@pytest.mark.parametrize("reverse", [True, False])
@pytest.mark.parametrize("income", [False, True])
def test_questions_do_not_supply_facts_or_change_the_confirmed_answer(income, reverse,
                                                                      recovery, history):
    options, name, token = single_value_case(income)
    body, ref = name + token + "。", token[2:-2]
    ideas = [
        dict(question="期限是否集中在短期", approach="分存期和客户类型核对分布。"),
        dict(question="续期前后的期限是否错配", approach="对照续期日与到账记录。"),
    ]
    if reverse:
        ideas.reverse()
    plan = dict(purpose="hypothesis", evidence_refs=[ref])
    notes = [dict(plan, investigation=item) for item in [*ideas, ideas[0]]]
    plain = point_with_notes(options, body, [], recovery=recovery, history=history)
    result = point_with_notes(options, body, notes, recovery=recovery, history=history)
    assert result["public_answer"] == plain["public_answer"]
    assert result["report"]["body_evidence"] == plain["report"]["body_evidence"]
    assert result["partial_analysis"] == plain["partial_analysis"]
    assert result["report"]["requirement_coverage"] == plain["report"]["requirement_coverage"]
    assert result["evidence_items"] == plain["evidence_items"]
    drafts = result["report"]["investigations"]
    assert [(d["question"], d["approach"]) for d in drafts] == [
        (i["question"], i["approach"]) for i in ideas
    ]
    assert all(d["status"] == "unverified" and d["evidence_refs"] == [ref] for d in drafts)


@pytest.mark.parametrize("recovery,history", [(False, False), (True, False), (False, True)])
@pytest.mark.parametrize("field", ["question", "approach"])
@pytest.mark.parametrize("statement", [
    "全省第一的原因", "甲机构落后于乙机构", "已经证实是产品集中到期造成。",
    "转出35万元的原因", "核实{{foreign}}的依据",
])
def test_unproven_premises_never_enter_the_verified_report(statement, field, recovery, history):
    options, name, token = single_value_case()
    draft = dict(question="如何核对资金来源", approach="按账户类型对照。")
    note = dict(purpose="follow_up", evidence_refs=["total"], investigation=draft)
    bad = dict(note, investigation={**draft, field: statement})
    result = point_with_notes(options, name + token + "。", [note, bad],
                              recovery=recovery, history=history)
    assert statement not in result["public_answer"] and statement not in result["report"]["summary"]
    assert not result.get("unbound_paragraphs")
    assert result["report"]["requirement_coverage"][0]["status"] == "covered"
    ideas = result["report"]["investigations"]
    assert ideas[0]["question"] == draft["question"]
    if statement in {"转出35万元的原因", "核实{{foreign}}的依据"}:
        assert len(ideas) == 1
        assert result["interpretation_issues"] == {"2": "investigation." + field}


@pytest.mark.parametrize("recovery,history", [(False, False), (True, False), (False, True)])
@pytest.mark.parametrize("kind", ["follow_up", "hypothesis"])
def test_text_cannot_be_auto_converted_into_a_question(kind, recovery, history):
    options, name, token = single_value_case()
    first = dict(evidence_refs=["total"], purpose=kind, text="已确认全部由客户流失所致。")
    second = dict(evidence_refs=["total"], purpose=kind, investigation={
        "question": "期限分布是否集中", "approach": "核对明细与到期日。",
    })
    for notes in [[first], [first, second], [second, first]]:
        result = point_with_notes(options, name + token + "。", notes,
                                  recovery=recovery, history=history)
        assert result["invalid_interpretations"] == [notes.index(first) + 1]
        assert first["text"] not in result["public_answer"]
        assert first["text"] not in str(result["report"])
        pending = result["report"].get("investigations", [])
        assert [p["question"] for p in pending] == (["期限分布是否集中"] if second in notes else [])
        assert result["report"]["requirement_coverage"][0]["status"] == "covered"


@pytest.mark.parametrize("recovery,history", [(False, False), (True, False), (False, True)])
@pytest.mark.parametrize("code,mode", [("parent-a", "change"), ("parent-a", "signed"),
                                      ("parent", "change"), ("parent-a", "cite")])
def test_repeated_change_uses_the_same_basis_as_the_displayed_fact(recovery, history, code, mode):
    source, semantics = issued_drill(code)
    ref = source["evidence_items"][0]["ref"]
    sources, service, _ = setup_report_sources(1, "final")
    sources["run-1"] = source
    service.semantics = lambda *_args, **_kwargs: semantics
    note = dict(evidence_refs=[ref], purpose="follow_up", investigation={
        "question": "期限是否集中", "approach": "按期限分组核对。",
    }, text="{{" + ref + "|" + mode + "}}。")
    result = compose_analysis_report(service, object(), AnalysisReportRequest(
        run_refs=["run-1"], summary="{{" + ref + ("|change" if code == "parent-a" else "") + "}}。",
        explicit_comparison_values=True, interpretations=[note], fallback=recovery,
        focus_refs=[ref] if history or recovery else [], preserve_valid_conclusions=recovery,
        context_run_refs=["run-1"] if history else [],
        required_observations=[dict(metric_code=code, org_codes=["A"])],
    ))
    assert result["report"]["investigations"][0]["question"] == "期限是否集中"
    assert result["report"]["requirement_coverage"][0]["status"] == "covered"
    assert "1万元" in result["public_answer"] and not result.get("unbound_paragraphs")
    expected = {} if code == "parent-a" and mode != "cite" else {"1": "attachment"}
    assert result.get("interpretation_issues", {}) == expected


@pytest.mark.parametrize("history,recovery", [(False, False), (True, False), (False, True)])
@pytest.mark.parametrize("navigation", ["fields", "codes", "prose", "body", "observation"])
@pytest.mark.parametrize("prefix", ["上升，", "同比**上升**、", "持平，", "减少", "**下降**"])
def test_visible_change_cannot_gain_a_direction_from_stripped_punctuation(
    navigation, history, recovery, prefix,
):
    source, semantics = issued_drill()
    ref = source["evidence_items"][0]["ref"]
    sources, service, _ = setup_report_sources(1, "final")
    sources["run-1"] = source
    service.semantics = lambda *_args, **_kwargs: semantics
    left, right = [semantics.binding(semantics.descriptor(c), "") for c in ["left-a", "right"]]
    fields = dict(inspect=[left], contrast=[right])
    proposal = dict(question="到期结构是否集中", approach="按存期核对。")
    token = "{{" + ref + "|change}}。"
    note = dict(purpose="follow_up", evidence_refs=[ref], text=prefix + token)
    if navigation == "observation":
        note.update(purpose="observation")
    elif navigation == "codes":
        note.update(followup_codes=["left-a"])
    else:
        note.update(investigation={**proposal, **(fields if navigation == "fields" else {})})
    result = compose_analysis_report(service, object(), AnalysisReportRequest(
        run_refs=["run-1"], summary=prefix + token if navigation == "body" else token,
        interpretations=[] if navigation == "body" else [note],
        fallback=recovery, preserve_valid_conclusions=recovery, explicit_comparison_values=True,
        focus_refs=[ref] if history or recovery else [],
        context_run_refs=["run-1"] if history else [],
        required_observations=[dict(metric_code="parent-a", org_codes=["A"])],
    ))
    answer = result["public_answer"]
    assert "上升" not in answer and "持平" not in answer
    assert "1万元" in answer and result["report"]["requirement_coverage"][0]["status"] == "covered"
    if navigation in {"fields", "codes"}:
        assert semantics.items["left-a"].name in answer
    if navigation in {"fields", "prose"}:
        assert result["report"]["investigations"][0]["question"] == proposal["question"]
    if navigation != "body":
        assert not result.get("unbound_paragraphs")
        assert bool(result.get("invalid_interpretations")) == (prefix not in {"减少", "**下降**"})


@pytest.mark.parametrize("reverse", [False, True])
@pytest.mark.parametrize("attached", ["equivalent", "opposite", "number", "none"])
def test_identical_delivered_order_is_not_a_second_conclusion(reverse, attached):
    body = BALANCES.replace("，", "低于")
    left, right = ("second_total", "total") if reverse else ("total", "second_total")
    note = observation(body, left, right, relation="gt" if reverse else "lt")
    if attached == "opposite":
        note["text"] = body.replace("低于", "高于")
    elif attached == "number":
        note["text"] = "另有99万元。"
    elif attached == "none":
        note.pop("text")
    result = deliver(peers(), body, [note])
    summary = result["report"]["summary"]
    assert summary.count("低于") == 1 and "高于" not in summary and "99万元" not in summary
    assert summary.count("100万元") == summary.count("300万元") == 1
    assert not result.get("missing_comparison_count")
    assert bool(result.get("invalid_interpretations")) == (attached in {"opposite", "number"})
    assert result["report"]["requirement_coverage"][0]["status"] == "covered"


@pytest.mark.parametrize("swap", [False, True])
@pytest.mark.parametrize("where", ["body", "note"])
def test_conflict_feedback_reuses_only_the_proven_order(swap, where):
    left, right = "甲机构余额{{total}}", "乙机构余额{{second_total}}"
    if swap:
        left, right = right, left
    text = left + ("低于" if swap else "高于") + right + "。"
    refs = ["second_total", "total"] if swap else ["total", "second_total"]
    actual = "gt" if swap else "lt"
    note = observation(text, *refs, relation=actual)
    if where == "body":
        note.pop("text")
    result = deliver(peers(), text if where == "body" else BALANCES, [note])
    assert result["partial_analysis"] and not result.get("missing_comparison_count")
    if where == "body":
        assert result["paragraph_feedback"]["1"] == [
            {"reason": "order", "input_refs": refs, "relation": actual},
        ]
    else:
        assert result["interpretation_issues"] == {"1": "expression"}
        assert result["comparison_feedback"] == {"1": {"1": [actual]}}


@pytest.mark.parametrize("where", ["body", "before", "after", "plain"])
@pytest.mark.parametrize("swapped", [False, True])
@pytest.mark.parametrize("wrong", [False, True])
def test_direct_observation_supplements_but_does_not_repeat_an_order(where, swapped, wrong):
    body = BALANCES.replace("，", "低于")
    text = "乙机构余额{{second_total}}高于甲机构余额{{total}}。" if swapped else body
    if wrong:
        text = text.replace("高于", "低于") if swapped else text.replace("低于", "高于")
    normal = observation(text, "total", "second_total")
    signed = observation(body, "total", "second_total", relation="lt")
    if where == "plain":
        signed = observation(body, "total", "second_total")
    notes = [normal] if where == "body" else (
        [signed, normal] if where == "before" else [normal, signed]
    )
    result = deliver(peers(), body if where == "body" else BALANCES, notes)
    summary = result["report"]["summary"]
    assert summary.count("低于") + summary.count("高于") == 1
    assert summary.count("100万元") == summary.count("300万元") == (1 if where == "body" else 2)
    assert bool(result.get("invalid_interpretations")) == wrong
    assert len(result["report"]["body_evidence"]) == (1 if where == "body" else 2)
    assert not result.get("missing_comparison_count")


@pytest.mark.parametrize("together", [False, True])
@pytest.mark.parametrize("reverse", [False, True])
def test_signed_delta_order_is_one_relation_separate_from_sign_and_magnitude(together, reverse):
    from test_report_comparison_delivery import peer_changes

    source, body = peer_changes()
    refs = ["total_mom", "second_total_mom"]
    checks = [
        dict(input_refs=refs, measure="value", relation="lt"),
        dict(input_refs=refs[::-1], measure="change", relation="gt"),
        dict(input_refs=refs, measure="magnitude", relation="gt"),
        dict(input_refs=refs, measure="change", relation="same"),
    ]
    if reverse:
        checks.reverse()
    notes = [dict(evidence_refs=refs, comparisons=row)
             for row in ([checks] if together else [[c] for c in checks])]
    result = report(body, source=source, explicit_comparison_values=True, interpretations=notes)
    assert not result.get("invalid_interpretations")
    text = result["report"]["summary"]
    assert text.count("同号") == 1 and text.count("绝对值") == 2
    assert text.count("高于") + text.count("低于") == 2


def percentage_pair(published):
    source = peers()
    metric = next(m for m in source["metric_descriptors"] if m["code"] == "total")
    metric.pop("source_amount_base_code")
    metric.update(
        base_name="业务量" if published else "业务占比",
        name="业务量较同期增幅" if published else "业务占比",
        value_basis="较同期增幅" if published else "当日数",
        unit="%", quantity_kind="ratio", value_encoding="ratio",
    )
    for fact in source["evidence_items"]:
        if fact.get("metric_code") == "total":
            value = "-0.03" if fact["ref"] == "total" else "-0.02"
            fact.update(
                metric_name=metric["name"], unit="%", value_encoding="ratio",
                value=value, display=value,
            )
    return source


def compare_percentages(published, reverse, measure, linked):
    refs = ["total", "second_total"]
    if reverse:
        refs.reverse()
    note = dict(
        evidence_refs=refs if linked else refs[:1],
        comparisons=[dict(input_refs=refs, measure=measure, relation="gt" if reverse else "lt")],
    )
    body = "甲机构{{total|signed}}，乙机构{{second_total|signed}}。"
    return deliver(percentage_pair(published), body, [note])


@pytest.mark.parametrize("published", [True, False])
@pytest.mark.parametrize("reverse", [True, False])
def test_percentage_comparison_repair_uses_issued_basis(published, reverse):
    correct, wrong = ("rate", "value") if published else ("value", "rate")
    for measure, linked in ((wrong, True), (wrong, False), (correct, False)):
        partial = compare_percentages(published, reverse, measure, linked)
        assert partial["report"]["requirement_coverage"][0]["status"] == "facts_only"
        repair, = partial["comparison_repairs"]
        assert repair["input_refs"] == ["total", "second_total"] and repair["relation"] == "lt"
        assert repair.get("measure", "value") == correct
    complete = compare_percentages(published, reverse, correct, True)
    assert complete["report"]["requirement_coverage"][0]["status"] == "covered"
    assert ("高于" if reverse else "低于") in complete["public_answer"]
    assert "comparison_repairs" not in complete



@pytest.mark.parametrize("missing", ["comparison", "comparison_role", "both"])
@pytest.mark.parametrize("reverse", [False, True])
def test_comparison_never_borrows_the_other_organizations_basis(missing, reverse):
    from ask_metric.application.verified_findings import comparison_groups

    source = percentage_pair(True)
    metric = next(m for m in source["metric_descriptors"] if m["code"] == "total")
    metric.pop("value_basis")
    points = [f for f in source["evidence_items"] if f["metric_code"] == "total"]
    for fact in points:
        fact.update(comparison="yoy", comparison_role="rate")
    incomplete = points[int(reverse)]
    for field in ("comparison", "comparison_role"):
        if missing in {field, "both"}:
            incomplete.pop(field)

    def pairs():
        return [set(p["input_refs"]) for p in comparison_groups(source)
                if p["metric_code"] == "total"]

    assert not pairs()
    result = deliver(source, "甲机构{{total|signed}}，乙机构{{second_total|signed}}。")
    assert result["missing_comparison_count"] == 1 and not result["comparison_repairs"]
    assert result["report"]["requirement_coverage"][0]["status"] == "facts_only"

    # 同批第三家已明确声明口径。缺少依据的坐标不参与，也不撤回其他完整的比较。
    other = points[int(not reverse)]
    source["org_codes"].append("O3")
    source["org_names"].append("丙机构")
    source["evidence_items"].append(dict(other, ref="third", org_code="O3", org_name="丙机构"))
    assert pairs() == [{other["ref"], "third"}]
    metric.update(analysis_hint={"comparison": "yoy", "comparison_role": "rate"})
    assert len(pairs()) == 3


@pytest.mark.parametrize("measure", ["rate", "change", "value"])
@pytest.mark.parametrize("reverse", [False, True])
@pytest.mark.parametrize("error", [None, "opposite", "base", "unit"])
def test_qualified_formal_comparison_retains_only_the_checked_wording(measure, reverse, error):
    from test_report_comparison_delivery import peer_changes

    rate = measure == "rate"
    source = percentage_pair(True) if rate else peer_changes()[0]
    code = "total" if rate else "total_mom"
    refs = [code, "second_" + code]
    metric = next(m for m in source["metric_descriptors"] if m["code"] == code)
    values = ["-3%", "-2%"] if rate else ["-7万元", "-3万元"]
    names = [metric["name"], metric["name"]]
    if error == "base":
        names[0] = metric["base_name"]
    parts = [
        org + name + "{{" + ref + "|signed}}"
        for org, name, ref in zip(["甲机构", "乙机构"], names, refs, strict=True)
    ]
    if error == "unit":
        parts[0] += "万元" if rate else "%"
    if reverse:
        parts.reverse()
    connective = "，高于" if reverse != (error == "opposite") else "，低于"
    text = connective.join(parts) + "。"
    note = dict(
        text=text, evidence_refs=refs,
        comparisons=[dict(input_refs=refs, measure=measure, relation="lt")],
    )
    body = "甲机构{{" + code + "|signed}}，乙机构{{second_" + code + "|signed}}。"
    result = report(body, source=source, interpretations=[note], explicit_comparison_values=True)
    rendered = text
    for ref, value in zip(refs, values, strict=True):
        rendered = rendered.replace("{{" + ref + "|signed}}", value)
    answer = result["report"]["summary"]
    assert (rendered in answer) == (error is None)
    assert answer.count("低于") + answer.count("高于") == 1
    assert not result.get("missing_comparison_count")
    if error:
        assert result["interpretation_issues"] == {"1": "expression"}
        assert result["comparison_feedback"] == {"1": {"1": ["lt"]}}
        assert result["partial_analysis"]
    else:
        assert not result["partial_analysis"]


@pytest.mark.parametrize("other", ["same", "magnitude", "rate"])
@pytest.mark.parametrize("first", [True, False])
@pytest.mark.parametrize("wrong", [False, True])
@pytest.mark.parametrize("recovery", [False, True])
def test_signed_order_wording_only_speaks_for_the_matching_axis(other, first, wrong, recovery):
    from test_report_comparison_delivery import peer_changes

    rate = other == "rate"
    source = percentage_pair(True) if rate else peer_changes()[0]
    code = "total" if rate else "total_mom"
    refs = [code, "second_" + code]
    name = next(m["name"] for m in source["metric_descriptors"] if m["code"] == code)
    measure = "rate" if rate else "change"
    signed = dict(input_refs=refs, measure=measure, relation="lt")
    extra = (dict(input_refs=refs, measure="magnitude", relation="gt")
             if other == "magnitude" else dict(input_refs=refs, measure=measure, relation="same"))
    text = ("，高于" if wrong else "，低于").join(
        org + name + "{{" + ref + "|signed}}"
        for org, ref in zip(["甲机构", "乙机构"], refs, strict=True)
    ) + "。"
    note = dict(text=text, evidence_refs=refs, comparisons=(
        [signed, extra] if first else [extra, signed]
    ))
    body = "甲机构{{" + code + "|signed}}，乙机构{{second_" + code + "|signed}}。"
    sources, service, _ = setup_report_sources(1, "final")
    sources["run-1"] = source
    result = compose_analysis_report(service, object(), AnalysisReportRequest(
        run_refs=["run-1"], summary=body, explicit_comparison_values=True, interpretations=[note],
        fallback=recovery, preserve_valid_conclusions=recovery,
    ))
    answer = result["report"]["summary"]
    assert answer.count("低于") == 1
    assert answer.count("高于") == int(other == "magnitude")
    marker = "绝对值" if other == "magnitude" else "同号"
    assert answer.count(marker) == (2 if other == "magnitude" else 1)
    assert (answer.index("低于") < answer.index(marker)) == first
    assert ("，低于" in answer) == (not wrong) and "，高于" not in answer
    assert result["partial_analysis"] == wrong
    assert result["narrative_repaired"] == wrong
    if wrong:
        assert result["interpretation_issues"] == {"1": "expression"}
        assert result["comparison_feedback"] == {"1": {"1" if first else "2": ["lt"]}}


@pytest.mark.parametrize("other,relation", [
    ("change", "same"), ("magnitude", "lt"), ("change", "gt"),
])
@pytest.mark.parametrize("first", [True, False])
@pytest.mark.parametrize("wrong", [True, False])
@pytest.mark.parametrize("recovery", [True, False])
def test_comparison_text_can_display_just_one_of_two_declared_metrics(
    other, relation, first, wrong, recovery,
):
    from test_report_comparison_delivery import peer_changes

    source = peer_changes()[0]
    groups = [["total_mom", "second_total_mom"], ["personal_mom", "second_personal_mom"]]
    names = {d["code"]: d["name"] for d in source["metric_descriptors"]}
    lines = [[
        org + names[left] + "{{" + ref + "|signed}}"
        for org, ref in zip(["甲机构", "乙机构"], [left, right], strict=True)
    ] for left, right in groups]
    text = ("，高于" if wrong else "，低于").join(lines[0]) + "。"
    order = dict(input_refs=groups[0], measure="change", relation="lt")
    extra = dict(input_refs=groups[1], measure=other, relation=relation)
    note = dict(
        text=text, evidence_refs=groups[0] + groups[1],
        comparisons=[order, extra] if first else [extra, order],
    )
    sources, service, _ = setup_report_sources(1, "final")
    sources["run-1"] = source
    result = compose_analysis_report(service, object(), AnalysisReportRequest(
        run_refs=["run-1"], summary="。".join("，".join(pair) for pair in lines) + "。",
        explicit_comparison_values=True, interpretations=[note], fallback=recovery,
        preserve_valid_conclusions=recovery,
        required_observations=[dict(metric_code="total_mom", org_codes=["O1", "O2"],
                                    dates=["2026-08-27"], relation="order")],
    ))
    answer = result["report"]["summary"]
    assert result["report"]["requirement_coverage"][0]["status"] == "covered"
    assert answer.count("低于") == (2 if other == "magnitude" else 1)
    assert answer.count("高于") == int(relation == "gt")
    assert answer.count("同号") == int(relation == "same")
    assert answer.count("绝对值") == (2 if other == "magnitude" else 0)
    assert result["partial_analysis"] == wrong
    assert ("，低于" in answer) == (not wrong) and "，高于" not in answer
    if wrong:
        assert result["comparison_feedback"] == {"1": {"1" if first else "2": ["lt"]}}


@pytest.mark.parametrize("separator", ["，", "。", "；", "\n"])
@pytest.mark.parametrize("reverse", [True, False])
@pytest.mark.parametrize("wrong", [None, 0, 1])
def test_independent_pairs_own_their_text_and_feedback(separator, reverse, wrong):
    from test_report_comparison_delivery import peer_changes

    source = peer_changes()[0]
    names = {m["code"]: m["name"] for m in source["metric_descriptors"]}
    checks = []
    sentences = []
    listing = []
    refs = []
    for index, code in enumerate(["total_mom", "personal_mom"]):
        pair = [code, "second_" + code]
        refs.extend(pair)
        checks.append(dict(input_refs=pair, measure="change", relation="gt" if index else "lt"))
        parts = [
            org + names[code] + "{{" + ref + "|signed}}"
            for org, ref in zip(["甲机构", "乙机构"], pair, strict=True)
        ]
        listing.append("，".join(parts))
        sentences.append(("，高于" if bool(index) != (index == wrong) else "，低于").join(parts))
    note = dict(text=separator.join(sentences) + "。", evidence_refs=refs,
                comparisons=checks[::-1] if reverse else checks)
    result = report("。".join(listing) + "。", source=source,
                    explicit_comparison_values=True, interpretations=[note])
    answer = result["report"]["summary"]
    assert answer.count("低于") == answer.count("高于") == 1
    assert ("，低于" in answer) == (wrong != 0)
    assert ("，高于" in answer) == (wrong != 1)
    assert result["partial_analysis"] == (wrong is not None)
    if wrong is not None:
        pos = 2 - wrong if reverse else wrong + 1
        assert result["comparison_feedback"] == {"1": {str(pos): [checks[wrong]["relation"]]}}
    else:
        assert not result["narrative_repaired"]


@pytest.mark.parametrize(
    "connector", ["，而", "；同时，", "。另外，", " / ", "；原因已确认，", "。全辖居首，"],
)
@pytest.mark.parametrize("wrong", [None, 0, 1])
def test_layout_is_not_an_additional_claim_or_a_missing_relation(connector, wrong):
    from test_report_comparison_delivery import peer_changes

    source = peer_changes()[0]
    names = {m["code"]: m["name"] for m in source["metric_descriptors"]}
    checks = []
    sentences = []
    listing = []
    for index, code in enumerate(["total_mom", "personal_mom"]):
        pair = [code, "second_" + code]
        checks.append(dict(input_refs=pair, measure="change", relation="gt" if index else "lt"))
        parts = [
            org + names[code] + "{{" + ref + "|signed}}"
            for org, ref in zip(["甲机构", "乙机构"], pair, strict=True)
        ]
        listing.append("，".join(parts))
        sentences.append(("，高于" if bool(index) != (index == wrong) else "，低于").join(parts))
    note = dict(text=connector.join(sentences) + "。", comparisons=checks,
                evidence_refs=[r for c in checks for r in c["input_refs"]])
    result = report("。".join(listing) + "。", source=source, explicit_comparison_values=True,
                    interpretations=[note], required_observations=[
                        dict(metric_code=code, org_codes=["O1", "O2"], relation="order")
                        for code in ["total_mom", "personal_mom"]
                    ])
    answer = result["report"]["summary"]
    assert answer.count("低于") == answer.count("高于") == 1
    assert "居首" not in answer and "原因已确认" not in answer
    assert not result.get("missing_comparison_count")
    assert result["report"]["requirement_coverage"][0]["status"] == "covered"
    assert result["partial_analysis"] == (wrong is not None)
    if wrong is None:
        assert not result.get("invalid_interpretations") and result["narrative_repaired"]
    else:
        assert result["comparison_feedback"] == {"1": {str(wrong + 1): [checks[wrong]["relation"]]}}


@pytest.mark.parametrize("position", [0, 1, 2, 3])
@pytest.mark.parametrize("error", ["reference", "unit", "number", "org"])
@pytest.mark.parametrize("recovery", [False, True])
def test_two_orders_with_a_faulty_endpoint(position, error, recovery):
    from test_report_comparison_delivery import peer_changes

    source = peer_changes()[0]
    names = {m["code"]: m["name"] for m in source["metric_descriptors"]}
    orgs = ["甲机构", "乙机构"]
    refs = ["total_mom", "second_total_mom", "personal_mom", "second_personal_mom"]
    fields = [
        orgs[i % 2] + names[refs[i // 2 * 2]] + "{{" + ref + "|signed}}"
        for i, ref in enumerate(refs)
    ]
    body = "。".join(["，".join(fields[:2]), "，".join(fields[2:])]) + "。"
    faulty = fields[position]
    fields[position] = {
        "reference": faulty.replace(refs[position], refs[(position + 2) % 4]),
        "unit": faulty + "%",
        "number": faulty + "另增23万元",
        "org": faulty.replace(orgs[position % 2], orgs[1 - position % 2]),
    }[error]
    text = "，低于".join(fields[:2]) + "，另一个口径下，" + "，高于".join(fields[2:]) + "。"
    checks = [
        dict(input_refs=refs[:2], measure="change", relation="lt"),
        dict(input_refs=refs[2:], measure="change", relation="gt"),
    ]
    sources, service, _ = setup_report_sources(1, "final")
    sources["run-1"] = source
    result = compose_analysis_report(service, object(), AnalysisReportRequest(
        run_refs=["run-1"], summary=body, explicit_comparison_values=True,
        interpretations=[dict(text=text, evidence_refs=refs, comparisons=checks)],
        fallback=recovery, preserve_valid_conclusions=recovery,
    ))
    bad = position // 2
    assert result["comparison_feedback"] == {"1": {str(bad + 1): [checks[bad]["relation"]]}}
    answer = result["report"]["summary"]
    assert answer.count("低于") == answer.count("高于") == 1
    assert ("，低于" if bad else "，高于") in answer
    assert "23万元" not in answer and "%" not in answer
    assert result["partial_analysis"] and result["invalid_interpretations"] == [1]


@pytest.mark.parametrize("recovery,history", [(False, False), (True, False), (False, True)])
@pytest.mark.parametrize("reverse", [False, True])
def test_both_invalid_fields_identified_in_one_pass(recovery, history, reverse):
    options, name, token = single_value_case()
    good = dict(purpose="hypothesis", evidence_refs=["total"], investigation=dict(
        question="到期与续作期限是否错配", approach="按产品匹配两次合同期限。",
    ))
    bad = dict(good, investigation=dict(question="是否存在{{unknown}}", approach="核对20万元。"))
    result = point_with_notes(options, name + token + "。", [bad, good] if reverse else [good, bad],
                              recovery=recovery, history=history)
    assert result["interpretation_issues"] == {
        "1" if reverse else "2": "investigation.question+approach"
    }
    assert not result.get("unbound_paragraphs")
    assert result["report"]["requirement_coverage"][0]["status"] == "covered"
    plan, = result["report"]["investigations"]
    assert plan["question"] == good["investigation"]["question"]
    assert plan["approach"] == good["investigation"]["approach"]
    assert "unknown" not in str(result["report"]) and "20万元" not in str(plan)


@pytest.mark.parametrize("mode,layout", [
    (mode, layout) for mode in ["preview", "final", "recover", "history"]
    for layout in ["", "\n", "\n\n", "observation"]
    if mode != "preview" or layout != "observation"
])
@pytest.mark.parametrize("cited", [False, True])
@pytest.mark.parametrize("variant", ["current", "snapshot", "assertion"])
def test_current_catalog_scope_in_prose(mode, cited, layout, variant):
    source, semantics = issued_drill("parent")
    ref = source["evidence_items"][0]["ref"]
    metric = source["metric_descriptors"][0]
    descriptor = semantics.resolve(metric["binding_ref"])
    limit = descriptor["limitations"][0]
    false = "本项已居全辖首位。"
    note = {"current": limit, "snapshot": false, "assertion": limit + false}[variant]
    if variant == "snapshot":
        metric["limitations"] = source["limitations"] = [false]
    cite = "{{" + ref + "|cite}}" if cited else ""
    note += cite
    if variant == "current" and layout != "observation":
        note += layout + descriptor["limitations"][1] + cite
    sources, service, _ = setup_report_sources(1, "final")
    sources["run-1"] = source
    service.semantics = lambda *_args, **_kwargs: semantics
    body = descriptor["name"] + "{{" + ref + "}}。"
    observation = layout == "observation"
    result = compose_analysis_report(service, object(), AnalysisReportRequest(
        run_refs=["run-1"], summary=body if observation else body + layout + note,
        explicit_comparison_values=True, preview=mode == "preview",
        interpretations=[dict(text=note, evidence_refs=[ref])] if observation else [],
        required_observations=[dict(metric_code="parent", org_codes=["A"], dates=["2026-10-26"])],
        focus_refs=[ref] if mode in {"recover", "history"} else [],
        context_run_refs=["run-1"] if mode == "history" else [],
        fallback=mode == "recover", preserve_valid_conclusions=mode == "recover",
    ))
    text = result["preview_text"] if mode == "preview" else result["report"]["summary"]
    assert false not in text
    if variant != "current":
        return
    assert text.count(limit) == 1 and text.startswith(descriptor["name"])
    if not observation:
        assert text.count(descriptor["limitations"][1]) == 1
    assert not result.get("requires_full_summary")
    if mode != "preview":
        assert not result["partial_analysis"]
        assert result["report"]["requirement_coverage"][0]["status"] == "covered"
        assert not result.get("invalid_interpretations") and not result.get("unbound_paragraphs")
        if observation:
            item = result["report"]["body_evidence"][-1]
            assert item["evidence_refs"] == [ref] and item["displayed_refs"] == []


@pytest.mark.parametrize("history,recovery", [(True, False), (False, False), (False, True)])
@pytest.mark.parametrize("position", ["before", "after"])
@pytest.mark.parametrize("statement,possible", [
    ("环比{{total_mom|change}}。", True), ("{{total_mom|signed}}。", True),
    ("同比{{total_mom|change}}。", False), ("减少{{total_mom|change}}。", False),
    ("乙机构{{total_mom|change}}。", False), ("{{total_mom|cite}}。", False),
])
@pytest.mark.parametrize("extra", ["另有20万元。", "全辖排名居首。"])
def test_change_coverage_uses_independent_display_only(
    history, recovery, position, statement, possible, extra,
):
    options, name, token = single_value_case(extra="total_mom")
    options["required_observations"].append(dict(
        options["required_observations"][0], comparisons=["mom"],
        comparison_basis="published", comparison_role="difference",
    ))
    plan = dict(purpose="follow_up", evidence_refs=["total"], investigation={
        "question": "到期是否集中", "approach": "按月份核实到期分布。",
    })
    notes = [plan, observation(
        extra + statement if position == "before" else statement + extra, "total_mom",
    )]
    result = point_with_notes(options, name + token + "。", notes,
                              history=history, recovery=recovery)
    text = result["public_answer"]
    assert result["partial_analysis"] and result["invalid_interpretations"] == [2]
    assert "100万元" in text and extra not in text and "乙机构" not in text
    assert "减少" not in text and "同比" not in text
    # 同一段若没有独立交付要求，错误原文不能把额外的金额带入答案。
    if not possible:
        ordinary = dict(options, required_observations=options["required_observations"][:1])
        other = point_with_notes(ordinary, name + token + "。", notes, recovery=recovery)
        assert "3万元" not in other["public_answer"]
        assert "100万元" in other["public_answer"] and other["invalid_interpretations"] == [2]
    shown = "|cite" not in statement
    assert ("3万元" in text) == shown
    if shown:
        assert name + "较上月" in text and "测试机构" in text
    assert result["report"]["investigations"][0]["question"] == plan["investigation"]["question"]
    linked = {ref for entry in result["report"]["body_evidence"] for ref in entry["evidence_refs"]}
    assert ("total_mom" in linked) == shown
    if not history:
        status = result["report"]["requirement_coverage"][0]["status"]
        assert status == ("covered" if shown else "facts_only")


@pytest.mark.parametrize("gap", ["。", "，", "\n", ", ", " ", "；"])
@pytest.mark.parametrize("first", [False, True])
@pytest.mark.parametrize("extra", ["全辖排名居首", "另有20万元"])
def test_formal_value_identity_survives_layout_changes(first, gap, extra):
    options, name, token = single_value_case(extra="total_mom")
    options["required_observations"].append(dict(
        options["required_observations"][0], comparisons=["mom"],
        comparison_basis="published", comparison_role="difference",
    ))
    fact = "环比{{total_mom|change}}"
    statement = gap.join([fact, extra] if first else [extra, fact])
    result = point_with_notes(options, name + token + "。", [observation(statement, "total_mom")])
    assert result["report"]["requirement_coverage"][0]["status"] == "covered"
    assert result["partial_analysis"] and "3万元" in result["public_answer"]
    assert extra not in result["public_answer"]
    assert result["interpretation_issues"] == {
        "1": "number" if extra == "另有20万元" else "unverified"
    }


@pytest.mark.parametrize("history,recovery", [(True, False), (False, False), (False, True)])
@pytest.mark.parametrize("amount", ["-30000", "30000"])
@pytest.mark.parametrize("label", ["base", "official", "period", "wrong_period", "wrong_direction"])
@pytest.mark.parametrize("mode", ["", "|change", "|signed"])
def test_change_amount_is_never_the_balance(history, recovery, amount, label, mode):
    options, name, token = single_value_case(extra="total_mom")
    options["required_observations"].append(dict(
        options["required_observations"][0], comparisons=["mom"],
        comparison_basis="published", comparison_role="difference",
    ))
    source = options["source"]
    metric = source["metric_descriptors"][1]
    source["evidence_items"][1].update(
        value=amount, display=("-" if amount.startswith("-") else "") + "3万元",
    )
    leading = {
        "base": name + "为", "official": metric["name"] + "为", "period": "环比",
        "wrong_period": "同比\n",
        "wrong_direction": ("增加" if amount.startswith("-") else "减少") + "\n",
    }[label]
    note = observation(leading + "{{total_mom" + mode + "}}。", "total_mom")
    result = point_with_notes(options, name + token + "。", [note],
                              history=history, recovery=recovery)
    text = result["report"]["summary"]
    assert "100万元" in text and "同比" not in text
    if label.startswith("wrong_"):
        assert result["invalid_interpretations"] == [1] and result["partial_analysis"]
        issue = "change.coordinate" if label == "wrong_period" else "change.value"
        assert result["interpretation_issues"] == {"1": issue}
        assert ("增加" if amount.startswith("-") else "减少") not in text
        assert name + "较上月" in text
        ordinary = dict(options, required_observations=options["required_observations"][:1])
        rejected = point_with_notes(ordinary, name + token + "。", [note], recovery=recovery)
        assert rejected["invalid_interpretations"] == [1]
        assert "3万元" not in rejected["public_answer"]
    assert "3万元" in text and ("较上月" in text or "环比" in text)
    assert name + "为3万元" not in text and name + "为-3万元" not in text
    if amount.startswith("-"):
        assert "减少" in text or "-3万元" in text
    if label in {"official", "period"}:
        assert not result["partial_analysis"]
    if not history:
        assert result["report"]["requirement_coverage"][0]["status"] == "covered"


@pytest.mark.parametrize("history,recovery", [(True, False), (False, False), (False, True)])
@pytest.mark.parametrize("links", [("total_mom",), ("total", "total_mom"), ("total_mom", "total")])
@pytest.mark.parametrize("prefix", [
    "{name}环比", "{org}的{name}环比", "{name}，环比", "{org}为", "2026-08-27，", ": ",
    "环比：", "{org}的{name}，较上月：", "{name}较上月",
    "同比", "同比，", "减少", "减少，",
])
def test_issued_change_owns_its_scope_and_is_not_the_draft(history, recovery, links, prefix):
    options, name, token = single_value_case(extra="total_mom")
    options["required_observations"].append(dict(
        options["required_observations"][0], comparisons=["mom"],
        comparison_basis="published", comparison_role="difference",
    ))
    label = prefix.format(name=name, org="测试机构")
    note = observation(label + "{{total_mom|change}}。", *links)
    body = name + token + "。"
    result = point_with_notes(options, body, [note], history=history, recovery=recovery)
    text = result["report"]["summary"]
    assert "100万元" in text and "3万元" in text
    assert "同比" not in text and "减少" not in text
    assert name + "较上月" in text or name + "环比" in text
    if prefix in {"同比", "同比，", "减少", "减少，"}:
        assert result["invalid_interpretations"] == [1] and result["partial_analysis"]
    else:
        assert not result["partial_analysis"] and not result.get("interpretation_issues")
    if not history:
        assert result["report"]["requirement_coverage"][0]["status"] == "covered"


@pytest.mark.parametrize("citation", ["total_mom", "total", "unknown"])
@pytest.mark.parametrize("mode", ["change", "signed", "direction", "cite"])
def test_issued_change_annotations_are_not_extra_values(mode, citation):
    options, name, token = single_value_case(extra="total_mom")
    options["required_observations"].append(dict(
        options["required_observations"][0], comparisons=["mom"],
        comparison_basis="published", comparison_role="difference",
    ))
    note = observation(
        "环比{{total_mom|" + mode + "}}。{{" + citation + "|cite}}", "total_mom",
    )
    result = point_with_notes(options, name + token + "。", [note])
    text = result["report"]["summary"]
    assert "100万元" in text and "unknown" not in text
    expected = citation != "unknown" and mode in {"signed", "change"}
    assert (result["report"]["requirement_coverage"][0]["status"] == "covered") == expected
    assert text.count("3万元") == int(expected)
    if expected:
        assert name + "较上月" in text and not result["partial_analysis"]


@pytest.mark.parametrize("mode", ["final", "history", "recover"])
@pytest.mark.parametrize("citation", [False, True])
@pytest.mark.parametrize("variant", ["both", "prior", "following", "wrong_number", "unknown"])
@pytest.mark.parametrize("separator", ["", "\n", "\n\n"])
def test_verified_catalog_explanation_is_independent_within_observation(
    mode, citation, variant, separator,
):
    source, semantics = issued_drill("parent")
    ref = source["evidence_items"][0]["ref"]
    metric = source["metric_descriptors"][0]
    descriptor = semantics.resolve(metric["binding_ref"])
    first, second = descriptor["limitations"][:2]
    bad, unissued = "本项全辖居首。", "另有20万元。"
    cite = "{{" + ref + "|cite}}" if citation else ""
    pair = separator.join([first + cite, second + cite])
    text = {"both": pair, "prior": bad + pair, "following": pair + bad,
            "wrong_number": separator.join([first + cite, unissued, second + cite]),
            "unknown": first + "{{wrong|cite}}"}[variant]
    sources, service, _ = setup_report_sources(1, "final")
    sources["run-1"] = source
    service.semantics = lambda *_args, **_kwargs: semantics
    result = compose_analysis_report(service, object(), AnalysisReportRequest(
        run_refs=["run-1"], summary=descriptor["name"] + "{{" + ref + "}}。",
        explicit_comparison_values=True, interpretations=[dict(text=text, evidence_refs=[ref])],
        required_observations=[dict(metric_code="parent", org_codes=["A"], dates=["2026-10-26"])],
        focus_refs=[ref] if mode in {"recover", "history"} else [],
        context_run_refs=["run-1"] if mode == "history" else [],
        fallback=mode == "recover", preserve_valid_conclusions=mode == "recover",
    ))
    summary = result["report"]["summary"]
    assert not any(p in summary for p in [bad, unissued, "wrong"])
    assert result["report"]["requirement_coverage"][0]["status"] == "covered"
    if variant == "unknown":
        assert first not in summary
        return
    assert summary.count(first) == summary.count(second) == 1
    assert result["partial_analysis"] == (variant != "both")
    record = result["report"]["body_evidence"][-1]
    assert record["evidence_refs"] == [ref] and record["displayed_refs"] == []
    if variant == "wrong_number":
        assert result["interpretation_issues"] == {"1": "number"}


@pytest.mark.parametrize("purpose", ["follow_up", "hypothesis"])
@pytest.mark.parametrize("reverse", [False, True])
@pytest.mark.parametrize("mode", ["final", "history", "recover"])
@pytest.mark.parametrize("variant", [
    "plain", "misplaced", "misplaced_assertion", "wrapped", "amount", "token", "broken_token",
])
def test_problem_with_a_plan_does_not_change_the_other_proposal(purpose, reverse, mode, variant):
    options, name, token = single_value_case(income=reverse)
    ref = token[2:-2]
    intro = dict(purpose=purpose, evidence_refs=[ref], investigation={
        "question": "分布是否有季节差异", "approach": "按月份核实变化。",
    })
    proposal = dict(purpose=purpose, evidence_refs=[ref])
    question = "到期日\n有无集中"
    approach = "核查期限，\r\n再按客户分组。"
    if variant.startswith("misplaced") or variant == "plain":
        proposal["text"] = "已经证实全部由流失导致。" if variant == "misplaced_assertion" else (
            question + "？" + approach
        )
        if variant == "plain":
            proposal["purpose"] = "observation"
    else:
        proposal["investigation"] = {
            "question": "有无20\n万元" if variant == "amount" else question,
            "approach": {"token": "查{{missing}}", "broken_token": "查{{miss\ning}}"}.get(
                variant, approach
            ),
        }
    notes = [intro, proposal] if not reverse else [proposal, intro]
    result = point_with_notes(options, name + token + "。", notes,
                              history=mode == "history", recovery=mode == "recover")
    report = result["report"]
    assert report["requirement_coverage"][0]["status"] == "covered"
    assert not result.get("unbound_paragraphs") and not result.get("comparison_repairs")
    assert all(s not in str(report) for s in ["全部由流失", "missing", "20\n万元"])
    positions = [i["question"] for i in report["investigations"]]
    if variant == "wrapped":
        assert positions == [n["investigation"]["question"] for n in notes]
        assert report["investigations"][notes.index(proposal)]["approach"] == approach
        assert not result["partial_analysis"]
    else:
        assert positions == [intro["investigation"]["question"]]
        issue = {
            "misplaced": "unverified", "misplaced_assertion": "unverified",
            "plain": "unverified", "amount": "investigation.question",
        }.get(variant, "investigation.approach")
        assert result["interpretation_issues"] == {str(notes.index(proposal) + 1): issue}
        assert result["partial_analysis"]


@pytest.mark.parametrize("mode", ["final", "history", "recover"])
@pytest.mark.parametrize("separator", ["", "\n", "\n\n", "\r\n"])
@pytest.mark.parametrize("reverse", [False, True])
@pytest.mark.parametrize("error", [
    "本项居首。{{unknown|cite}}", "另有20万元。{{unknown|cite}}",
    "{{unknown|cite}}", "本项居首{{unknown}}。", "另有{{unknown|signed}}。",
])
def test_an_unissued_annotation_does_not_disown_neighbouring_limits(
    mode, separator, reverse, error,
):
    source, semantics = issued_drill("parent")
    ref = source["evidence_items"][0]["ref"]
    descriptor = semantics.resolve(source["metric_descriptors"][0]["binding_ref"])
    limits = descriptor["limitations"][:2]
    first, second = reversed(limits) if reverse else limits
    cite = "{{" + ref + "|cite}}"
    sources, service, _ = setup_report_sources(1, "final")
    sources["run-1"] = source
    service.semantics = lambda *_args, **_kwargs: semantics
    text = separator.join([first + cite, error, second + cite])
    reply = compose_analysis_report(service, object(), AnalysisReportRequest(
        run_refs=["run-1"], summary=descriptor["name"] + "{{" + ref + "}}。",
        explicit_comparison_values=True, interpretations=[dict(text=text, evidence_refs=[ref])],
        required_observations=[dict(metric_code="parent", org_codes=["A"], dates=["2026-10-26"])],
        focus_refs=[ref] if mode in {"recover", "history"} else [],
        context_run_refs=["run-1"] if mode == "history" else [],
        fallback=mode == "recover", preserve_valid_conclusions=mode == "recover",
    ))
    report = reply["report"]
    assert report["requirement_coverage"][0]["status"] == "covered"
    assert reply["partial_analysis"] and reply["invalid_interpretations"] == [1]
    assert not any(x in str(report) for x in ["unknown", "居首", "20万元"])
    assert 0 < report["summary"].index(first) < report["summary"].index(second)
    entry = report["body_evidence"][-1]
    assert entry["displayed_refs"] == [] and entry["evidence_refs"] == [ref]


@pytest.mark.parametrize("mode", ["retry", "recover", "history"])
@pytest.mark.parametrize("other,direction", [
    ("3000000", "低于"), ("1000000", "相等"), ("999999.99", "高于"),
])
@pytest.mark.parametrize("join", ["不及", "少于", "，", "。", "，而", " / "])
@pytest.mark.parametrize("ordered", [True, False])
def test_final_answer_can_publish_only_a_required_and_proven_order(
    mode, other, direction, join, ordered,
):
    sources, service, _ = setup_report_sources(1, "final")
    sources["run-1"] = peers(other)
    refs = ["total", "second_total"]
    goal = dict(metric_code="total", org_codes=["O1", "O2"], dates=["2026-08-27"])
    if ordered:
        goal["relation"] = "order"
    reply = compose_analysis_report(service, object(), AnalysisReportRequest(
        run_refs=["run-1"], explicit_comparison_values=True,
        summary="**甲机构余额{{total}}**" + join + "**乙机构余额{{second_total}}**。",
        focus_refs=refs if mode != "retry" else [],
        context_run_refs=["run-1"] if mode == "history" else [],
        required_observations=[goal], preserve_valid_conclusions=True, fallback=mode == "recover",
    ))
    body = reply["report"]["summary"]
    assert not reply.get("missing_comparison_count") and not reply.get("comparison_repairs")
    assert reply["report"]["requirement_coverage"][0]["status"] == "covered"
    assert not reply["partial_analysis"]
    assert "**甲机构余额100万元**" in body and "**乙机构余额" in body
    assert body.count(direction) == int(ordered)
    assert sum(body.count(word) for word in ["低于", "相等", "高于"]) == int(ordered)
    if ordered:
        assert set(reply["report"]["body_evidence"][-1]["evidence_refs"]) == set(refs)
        assert direction in reply["public_answer"]
        if other == "999999.99":
            assert other in body.replace(",", "")


@pytest.mark.parametrize("variant", ["wrong_basis", "wrong_day", "one_value", "declared"])
def test_finishing_an_order_does_not_assume_missing_evidence_or_repeat_the_relation(variant):
    source = peers()
    if variant == "wrong_basis":
        other = next(f for f in source["evidence_items"] if f["ref"] == "second_total")
        other["unit"] = "户"
    sources, service, _ = setup_report_sources(1, "final")
    sources["run-1"] = source
    day = "2026-08-26" if variant == "wrong_day" else "2026-08-27"
    goal = dict(metric_code="total", org_codes=["O1", "O2"], dates=[day], relation="order")
    claim = observation("比较", "total", "second_total", relation="lt")
    claim.pop("text")
    request = AnalysisReportRequest(
        run_refs=["run-1"], explicit_comparison_values=True,
        summary="甲机构余额{{total}}。" if variant == "one_value" else BALANCES,
        required_observations=[goal], preserve_valid_conclusions=True,
        interpretations=[claim] if variant == "declared" else [],
    )
    if variant == "wrong_basis":
        with pytest.raises(ApplicationError) as error:
            compose_analysis_report(service, object(), request)
        assert error.value.code == "ANALYSIS_REPORT_REFERENCE"
        return
    reply = compose_analysis_report(service, object(), request)
    body = reply["report"]["summary"].split("**需要留意**")[0]
    assert body.count("低于") == int(variant == "declared")
    assert bool(reply.get("missing_comparison_count")) == (variant != "declared")


@pytest.mark.parametrize("emphasis", [("", ""), ("**", "__"), ("__", "**"), ("", "**")])
@pytest.mark.parametrize("other,direction", [("3000000", "低于"), ("500000", "高于")])
@pytest.mark.parametrize("wrong", [False, True])
def test_emphasis_does_not_hide_a_conflict_or_change_which_item_needs_repair(
    emphasis, other, direction, wrong,
):
    first, second = emphasis
    left = first + "甲机构余额{{total}}" + first
    right = second + "乙机构余额{{second_total}}" + second
    opposite = "高于" if direction == "低于" else "低于"
    draft = left + (opposite if wrong else direction) + right + "。"
    source = peers(other)
    initial = deliver(source, draft)
    assert bool(initial.get("unbound_paragraphs")) == wrong
    assert opposite not in initial["report"]["summary"]
    assert bool(initial.get("missing_comparison_count")) == wrong
    note = observation(
        draft, "total", "second_total", relation="lt" if direction == "低于" else "gt",
    )
    reply = deliver(source, BALANCES, [note])
    assert not reply.get("missing_comparison_count")
    assert reply["partial_analysis"] == wrong
    assert reply.get("interpretation_issues", {}) == ({"1": "expression"} if wrong else {})
    assert reply["report"]["requirement_coverage"][0]["status"] == "covered"
    text = reply["report"]["summary"]
    assert opposite not in text
    shown = "300万元" if other == "3000000" else "50万元"
    assert left.replace("{{total}}", "100万元") + direction + right.replace(
        "{{second_total}}", shown
    ) in text


@pytest.mark.parametrize("mode", ["final", "recover", "history"])
@pytest.mark.parametrize("reverse", [True, False])
@pytest.mark.parametrize("variant", ["both", "bad_middle", "missing", "ambiguous", "unseen"])
def test_catalog_notes_share_a_paragraph_but_not_each_others_metric(mode, reverse, variant):
    from datetime import date

    from test_inquiry_analysis import request, setup_service

    service, semantics, actor = setup_service()
    codes = ["m1", "m2"]
    payload = request(semantics)
    bindings = [semantics.binding(semantics.descriptor(code), "") for code in codes]
    payload.plan.steps[0].metric_refs = bindings
    facts = [
        dict(fact_id=code, binding_ref=binding, metric_code=code, role="current", unit="元",
             org_code="A", org_name="甲行", date="2026-10-26", value="10000")
        for code, binding in zip(codes, bindings, strict=True)
    ]
    step = dict(step_id="s1", answers=["q1"], facts=facts, calculations=[],
                observations=[], tasks=[], gaps=[])
    source = service._finish(dict(
        state=dict(query_count=1, completed_steps={"s1": step}), payload=payload,
        bindings={r: semantics.resolve(r) for r in bindings}, org_codes=["A"],
        org_names={"A": "甲行"}, today=date(2026, 10, 26), semantics=semantics,
        run_id="analysis:both",
    ))
    service.authorized_evidence.return_value = source
    refs = [f["ref"] for f in source["evidence_items"]]
    names = [d["name"] for d in source["metric_descriptors"]]
    limits = [semantics.resolve(r)["limitations"][i] for i, r in enumerate(bindings)]
    shown = refs[:1] if variant == "unseen" else refs
    body = "".join(names[i] + "{{" + r + "}}。" for i, r in enumerate(shown))
    cited = refs[:1] + ["unknown"] if variant == "missing" else refs
    parts = [
        limits[i] + ("" if variant == "ambiguous" else "{{" + r + "|cite}}")
        for i, r in enumerate(cited)
    ]
    if reverse:
        parts.reverse()
    note = ("另有50万元。{{wrong|cite}}" if variant == "bad_middle" else "").join(parts)
    result = compose_analysis_report(service, actor, AnalysisReportRequest(
        run_refs=["analysis:both"], explicit_comparison_values=True, summary=body,
        interpretations=[dict(evidence_refs=refs, text=note)],
        focus_refs=shown if mode != "final" else [], fallback=mode == "recover",
        preserve_valid_conclusions=mode == "recover",
        context_run_refs=["analysis:both"] if mode == "history" else [],
    ))
    text = result["report"]["summary"]
    assert "50万元" not in text and "unknown" not in text and "wrong" not in text
    if variant in {"ambiguous", "unseen"}:
        assert not any(limit in text for limit in limits)
        assert result["invalid_interpretations"] == [1]
        return
    entry = result["report"]["body_evidence"][-1]
    assert entry.get("displayed_refs") == []
    kept = refs[:1] if variant == "missing" else refs
    assert set(entry["evidence_refs"]) == set(kept)
    explanation = text.split("\n\n")[entry["paragraph"] - 1]
    for i, name in enumerate(names):
        assert (limits[i] in explanation) == (refs[i] in kept)
        if refs[i] in kept:
            assert any(name in row and limits[i] in row for row in explanation.splitlines())
    assert bool(result.get("invalid_interpretations")) == (variant != "both")


@pytest.mark.parametrize("view", ["preview", "final", "recover", "history"])
@pytest.mark.parametrize("code,mode", [
    ("total", "cite"), ("total", "cited_amount"), ("total_mom", "cite"),
    ("total_mom", "direction"), ("total_mom", "change"),
])
def test_table_marks_only_visible_facts_as_investigation_anchors(code, mode, view):
    sources, service, _ = setup_report_sources(1, "final")
    sources["run-1"] = peers()
    other = "second_" + code
    heading, first = ("余额", "") if code == "total" else ("环比", "|change")
    second = "300万元{{second_total|cite}}" if mode == "cited_amount" else (
        "{{" + other + "|" + mode + "}}"
    )
    body = ("|机构|" + heading + "|\n|---|---|\n|甲机构|{{" + code + first
            + "}}|\n|乙机构|" + second + "|")
    request = AnalysisReportRequest(
        run_refs=["run-1"], summary=body, explicit_comparison_values=True,
        preview=view == "preview", fallback=view == "recover",
        preserve_valid_conclusions=view == "recover",
        focus_refs=[code, other] if view in {"history", "recover"} else [],
        context_run_refs=["run-1"] if view == "history" else [],
        required_observations=[dict(metric_code=code, org_codes=["O1", "O2"])],
        interpretations=[] if view == "preview" else [
            dict(purpose="follow_up", evidence_refs=[r], investigation={
                "question": "期限分布是否一致", "approach": "按客户核对续作记录。",
            }) for r in (code, other)
        ],
    )
    reply = compose_analysis_report(service, object(), request)
    report = reply if view == "preview" else reply["report"]
    entry = report["body_evidence"][0]
    assert set(entry["evidence_refs"]) == {code, other}
    shown = set(entry.get("displayed_refs", entry["evidence_refs"]))
    assert shown == ({code} if mode == "cite" else {code, other})
    if mode in {"cite", "direction"}:
        assert entry["chart_refs"] == [code]
    if view != "preview":
        assert {p["evidence_refs"][0] for p in report["investigations"]} == shown


@pytest.mark.parametrize("timeout", [True, False])
@pytest.mark.parametrize("variant", ["order", "order_reversed", "list", "dates", "unavailable"])
def test_interruption_prefers_the_accepted_coordinates_over_unrelated_values(timeout, variant):
    from test_report_comparison_delivery import trend

    series = variant == "dates"
    source = trend() if series else peers()
    source.update(execution_turn_id="turn", scope_id="turn")
    if variant == "order_reversed":
        source["evidence_items"].reverse()
    goal = dict(metric_code="total", org_codes=["O1", "O2"], dates=["2026-08-27"])
    expected = {"total", "second_total"}
    if series:
        goal.update(org_codes=["O1"], dates=["2026-06-30", "2026-08-27"])
        expected = {"jun", "aug"}
    if variant == "unavailable":
        source["evidence_items"] = [
            f for f in source["evidence_items"] if f["ref"] != "second_total"
        ]
        expected = {"total"}
    if variant != "list":
        goal["relation"] = "order"
    result = report(
        "", source=source, fallback=True, fallback_summary=timeout, concise_incomplete=True,
        required_observations=[goal],
    )
    assert result["partial_analysis"]
    body = result["report"]["summary"]
    records = result["report"]["body_evidence"]
    assert {r for item in records for r in item["evidence_refs"]} == expected
    assert ("模型响应超时" in body) == timeout
    if variant == "unavailable":
        assert result["missing_comparison_count"] == 1
        assert "低于" not in body and "高于" not in body
        return
    assert not result.get("missing_comparison_count")
    assert result["report"]["requirement_coverage"][0]["status"] == "covered"
    if variant == "list":
        assert "低于" not in body and "高于" not in body
    else:
        proof, = [item for item in records if item.get("chart_refs") == []]
        assert set(proof["evidence_refs"]) == expected
        displayed = body.split("\n\n")[proof["paragraph"] - 1]
        assert any(w in displayed for w in ["低于", "高于", "相等"])
        if not series:
            assert "低于" in displayed


@pytest.mark.parametrize("case", ["failed", "truncated", "primary", "unknown", "empty", "ok"])
def test_interrupted_comparison_reauthorizes_and_checks_the_affected_query(ledger, case):
    from test_delivery_receipts import DAY, issue

    if case in {"failed", "truncated"}:
        getattr(ledger, case).add("part")
    elif case == "primary":
        ledger.truncated.add("total")
    elif case == "unknown":
        ledger.service.extensions_unavailable = True
    receipt = issue(ledger, batch=case == "empty")
    goal = dict(metric_code="total", org_codes=["A", "B"], dates=[DAY], relation="order")
    request = AnalysisReportRequest(
        run_refs=[receipt["run_ref"]], required_observations=[goal],
        fallback=True, fallback_summary=True, concise_incomplete=True,
    )
    result = compose_analysis_report(ledger.service, ledger.actor, request)
    assert result["partial_analysis"] and "模型响应超时" in result["public_answer"]
    supported = case not in {"primary", "unknown"}
    assert bool(receipt.get("comparison_groups")) == supported
    assert ("低于" in result["public_answer"]) == supported
    assert bool(result.get("missing_comparison_count")) != supported
    ledger.allowed.remove("B")
    with pytest.raises(ApplicationError) as error:
        compose_analysis_report(ledger.service, ledger.actor, request)
    assert error.value.code == "ANALYSIS_FORBIDDEN"


@pytest.mark.parametrize("reverse", [True, False])
@pytest.mark.parametrize("metrics", [("total", "personal"), ("total_mom", "total")])
def test_interrupted_summary_does_not_split_independent_comparisons(reverse, metrics):
    source = peers()
    source.update(execution_turn_id="turn", scope_id="turn")
    if reverse:
        source["evidence_items"].reverse()
    goals = [dict(metric_code=code, org_codes=["O1", "O2"], dates=["2026-08-27"],
                  relation="order") for code in metrics]
    reply = report(
        "", source=source, fallback=True, fallback_summary=True,
        concise_incomplete=True, required_observations=goals,
    )
    assert reply["partial_analysis"] and not reply.get("missing_comparison_count")
    report_data = reply["report"]
    assert report_data["requirement_coverage"][0]["status"] == "covered"
    expected = {frozenset([code, "second_" + code]) for code in metrics}
    delivered = [
        frozenset(item["evidence_refs"]) for item in report_data["body_evidence"]
        if item.get("chart_refs") == [] and item["evidence_refs"]
    ]
    assert len(delivered) == 2 and set(delivered) == expected


def _issue_turn_batch(ledger, key, orgs, code="total", method="observe", *, auxiliary=None):
    from test_delivery_receipts import DAY, ORGS

    from ask_metric.application.analysis_execution import AnalysisRequest

    service, actor = ledger.service, ledger.actor
    binding = service.semantics(actor).search(code)["items"][0]["binding_ref"]
    question = "比较两行余额，补充核实个人存款"
    options = {"compare": {"comparisons": ["mom"]}, "ranking": {"top_n": 1, "position": "top"}}
    payload = AnalysisRequest.model_validate(dict(
        execution_mode="inquiry", conversation_id="c1", org_codes=list(orgs),
        calculation_context={"scope_id": "turn", "user_question": question},
        date_selection="exact", start=DAY, end=DAY,
        plan=dict(
            objective=question, scope_notice="、".join(ORGS[org] for org in orgs),
            requirements=[{"id": "q1", "question": question}],
            steps=[dict(id="s1", method=method, metric_refs=[binding], answers=["q1"],
                        rationale="读取同日数据", **options.get(method, {}))],
        ),
    ))
    if auxiliary is not None:
        step = payload.plan.steps[0]
        other = service.semantics(actor).search("part")["items"][0]["binding_ref"]
        steps = [step, step.model_copy(update={
            "id": "s2", "method": "ranking", "metric_refs": [other], "top_n": 1, "position": "top",
        })]
        payload = AnalysisRequest.model_validate({
            **payload.model_dump(), "plan": {**payload.plan.model_dump(),
                                             "steps": steps[::-1] if auxiliary else steps},
        })
    return service.execute(payload, actor, key)


@pytest.mark.parametrize("reverse", [False, True])
@pytest.mark.parametrize("other", [
    "A", "B", "AB", "truncated", "split", "ranking", "compare", "ranking_only", "conflict",
])
def test_interrupted_scope_uses_an_intact_authorized_pair(ledger, reverse, other):
    from test_delivery_receipts import DAY

    if other in {"ranking", "compare", "ranking_only"}:
        extra = _issue_turn_batch(ledger, "extra", "AB", "part" if other != "ranking_only"
                                  else "total", other.split("_")[0])
    else:
        if other == "truncated":
            ledger.truncated.add("total")
        extra = _issue_turn_batch(ledger, "extra", {
            "truncated": "AB", "split": "B", "conflict": "A",
        }.get(other, other))
        ledger.truncated.clear()
    if other == "conflict":
        execute = ledger.service.execution.execute

        def changed_result(command):
            result = execute(command)
            for fact in result.facts:
                if fact["org_code"] == "A":
                    fact["value"] = "301"
            return result

        ledger.service.execution.execute = changed_result
    main = _issue_turn_batch(ledger, "main", "A" if other in {"split", "ranking_only"} else "AB")
    batches = [main, extra] if reverse else [extra, main]
    request = AnalysisReportRequest(
        run_refs=[r["run_ref"] for r in batches], fallback=True, fallback_summary=True,
        concise_incomplete=True, required_observations=[
            dict(metric_code="total", org_codes=["A", "B"], dates=[DAY], relation="order")
        ],
    )
    if other == "conflict":
        with pytest.raises(ApplicationError) as error:
            compose_analysis_report(ledger.service, ledger.actor, request)
        assert error.value.code == "ANALYSIS_REPORT_REFERENCE"
        return
    result = compose_analysis_report(ledger.service, ledger.actor, request)
    assert result["partial_analysis"] and "模型响应超时" in result["public_answer"]
    body = result["report"]["body_evidence"]
    shown = {ref for item in body for ref in item["evidence_refs"]}
    authorized = [{f["ref"] for f in run["evidence_items"] if f["type"] == "fact"}
                  for run in batches if run.get("comparison_groups")]
    if other in {"split", "ranking_only"}:
        assert result["missing_comparison_count"] == 1 and "低于" not in result["public_answer"]
        assert len(shown) == (2 if other == "split" else 1)
    else:
        assert not result.get("missing_comparison_count") and shown in authorized
        assert result["public_answer"].count("低于") == 1
        proof, = [item for item in body if item.get("chart_refs") == [] and item["evidence_refs"]]
        assert set(proof["evidence_refs"]) == shown
    ledger.allowed.remove("B")
    with pytest.raises(ApplicationError) as error:
        compose_analysis_report(ledger.service, ledger.actor, request)
    assert error.value.code == "ANALYSIS_FORBIDDEN"


@pytest.mark.parametrize("first", [True, False])
def test_interrupted_scope_uses_only_observation_steps(ledger, first):
    from test_delivery_receipts import DAY

    batch = _issue_turn_batch(ledger, "combined", "AB", auxiliary=first)
    assert batch["comparison_groups"]
    request = AnalysisReportRequest(
        run_refs=[batch["run_ref"]], fallback=True, concise_incomplete=True,
        required_observations=[
            dict(metric_code="total", org_codes=["A", "B"], dates=[DAY], relation="order"),
            dict(metric_code="part", org_codes=["A"], dates=[DAY]),
        ],
    )
    result = compose_analysis_report(ledger.service, ledger.actor, request)
    shown = {ref for item in result["report"]["body_evidence"] for ref in item["evidence_refs"]}
    assert shown == {f["ref"] for f in batch["evidence_items"] if f.get("metric_code") == "total"}
    assert result["public_answer"].count("低于") == 1
    assert not result.get("missing_comparison_count") and result["partial_analysis"]


@pytest.mark.parametrize("timeout", [True, False])
@pytest.mark.parametrize("reverse", [True, False])
@pytest.mark.parametrize("relation_count", [0, 1, 2])
def test_interrupted_summary_keeps_requested_values_independently_of_order(
    relation_count, reverse, timeout,
):
    source = peers()
    source.update(execution_turn_id="turn", scope_id="turn")
    if reverse:
        source["evidence_items"].reverse()
    source["rows"] = [dict(
        metric_code=f["metric_code"], metric_name=f["metric_name"], org_code=f["org_code"],
        org_name=f["org_name"], stat_date=f["date"], metric_value=f["display"],
        value_role="分析时点",
    ) for f in source["evidence_items"]]
    source["row_count"] = len(source["rows"])
    dates = {f["metric_code"]: f["date"] for f in source["evidence_items"]}
    goals = [dict(metric_code=code, org_codes=["O1", "O2"], dates=[dates[code]],
                  **({"relation": "order"} if i < relation_count else {}))
             for i, code in enumerate(["total", "personal", "corporate"])]
    result = report("", source=source, fallback=True, fallback_summary=timeout,
                    concise_incomplete=True, required_observations=goals)
    data = result["report"]
    values = {r for item in data["body_evidence"]
              for r in item.get("displayed_refs", item["evidence_refs"])}
    assert values == {f["ref"] for f in source["evidence_items"]
                      if f["metric_code"] in {"total", "personal", "corporate"}}
    assert len(result["rows"]) == len(source["rows"]) and result["partial_analysis"]
    assert data["requirement_coverage"][0]["status"] == "covered"
    assert sum(1 for row in data["body_evidence"]
               if row.get("chart_refs") == [] and row["evidence_refs"]) == relation_count
    assert "尚未覆盖" not in data["summary"]
    assert ("模型响应超时" in data["summary"]) == timeout


@pytest.mark.parametrize("reverse", [False, True])
@pytest.mark.parametrize("second", ["AC", "ABC", "C"])
@pytest.mark.parametrize("mode", ["interrupt", "preserve", "hidden", "both"])
def test_shared_coordinate_preserves_each_comparison_proof(ledger, second, reverse, mode):
    from test_delivery_receipts import DAY, ORGS

    service, actor = ledger.service, ledger.actor
    execute = service.execution.execute

    def three_orgs(command):
        result = execute(command)
        if "C" in service.tasks.get_task(command.task_id, actor=actor).org_codes:
            result.facts.append(dict(fact_id="totalC", org_code="C", org_name=ORGS["C"],
                                     metric_code="total", metric_name="存款余额", unit="元",
                                     date=DAY.isoformat(), value="90"))
        return result

    service.execution.execute = three_orgs
    batches = [_issue_turn_batch(ledger, key, orgs)
               for key, orgs in [("one", "AB"), ("two", second)]]
    if reverse:
        batches.reverse()
    request = AnalysisReportRequest(
        run_refs=[r["run_ref"] for r in batches], fallback=True, concise_incomplete=True,
        required_observations=[dict(metric_code="total", org_codes=list(orgs),
                                    dates=[DAY], relation="order") for orgs in ["AB", "AC"]],
    )
    if mode != "interrupt":
        by_org = {}
        for batch in batches:
            for f in batch["evidence_items"]:
                if f["type"] == "fact":
                    by_org.setdefault(f["org_code"], []).append(f["ref"])
        request.fallback = request.concise_incomplete = False
        request.preserve_valid_conclusions = request.explicit_comparison_values = True
        request.summary = "。".join(
            ORGS[org] + "存款余额为{{" + ref + "}}"
            for org in ("AB" if mode == "hidden" else "ABC")
            for ref in (by_org[org] if mode == "both" else by_org[org][:1])
        ) + "。"
    result = compose_analysis_report(service, actor, request)
    missing = second == "C" or mode == "hidden"
    if mode == "interrupt" or missing:
        assert result["partial_analysis"]
    assert result["public_answer"].count("低于") == 1
    assert result["public_answer"].count("高于") == int(not missing)
    assert result.get("missing_comparison_count", 0) == int(missing)
    body = result["report"]["body_evidence"]
    if mode == "interrupt":
        assert len(body[0]["evidence_refs"]) == 3
    if mode == "hidden":
        assert all(f["ref"] not in item["evidence_refs"] for item in body for batch in batches
                   for f in batch["evidence_items"] if f.get("org_code") == "C")
    authorized = [{f["ref"] for f in batch["evidence_items"]} for batch in batches]
    for item in body:
        if item.get("chart_refs") == [] and item["evidence_refs"]:
            assert any(set(item["evidence_refs"]) <= original for original in authorized)


@pytest.mark.parametrize("view", ["final", "recovery", "history"])
@pytest.mark.parametrize("case", [
    "ok", "unbound", "combined", "missing_subject", "changed", "revoked", "duplicate",
])
def test_investigation_correction_covers_each_independent_field(view, case):
    source, semantics = issued_drill("parent")
    anchor = source["evidence_items"][0]["ref"]
    sources, service, _ = setup_report_sources(1, "final")
    sources["run-1"] = source
    service.semantics = lambda *_args, **_kwargs: semantics
    inspect, compare = [semantics.binding(semantics.descriptor(c), "") for c in ["left", "right"]]
    plan = dict(question="续期结构有无季节差异", approach="对照各月到期分布。",
                inspect=[inspect], contrast=[compare])
    issues = []
    if case == "combined":
        plan.update(approach="核对30万元。", group_by=[None], contrast=[None, None])
        issues = ["approach", "group_by.1", "contrast.1", "contrast.2"]
    elif case == "missing_subject":
        plan.update(inspect=[None])
        issues = ["inspect.1"]
    elif case != "ok":
        issues = ["contrast.1"]
        if case == "revoked":
            del semantics.items["right"]
        elif case == "changed":
            semantics.items["right"] = semantics.items["right"].model_copy(
                update={"name": "新口径"},
            )
        else:
            plan.update(contrast=[inspect if case == "duplicate" else None])
    other = dict(question="客群结构是否稳定", approach="分客户类型核实。")
    request = AnalysisReportRequest(
        run_refs=["run-1"], summary="{{" + anchor + "}}。", explicit_comparison_values=True,
        interpretations=[dict(purpose="follow_up", evidence_refs=[anchor], investigation=p)
                         for p in (other, plan)],
        fallback=view == "recovery", preserve_valid_conclusions=view == "recovery",
        context_run_refs=["run-1"] if view == "history" else [],
        focus_refs=[anchor] if view != "final" else [],
        required_observations=[dict(metric_code="parent", org_codes=["A"])],
    )
    result = compose_analysis_report(service, object(), request)
    report_data = result["report"]
    assert report_data["requirement_coverage"][0]["status"] == "covered"
    assert result["partial_analysis"] == bool(issues)
    assert result.get("invalid_interpretations", []) == ([2] if issues else [])
    if issues:
        assert result["interpretation_issues"] == {"2": "investigation." + "+".join(issues)}
    valid = case in {"unbound", "duplicate", "ok"}
    proposals = report_data["investigations"]
    assert [(p["question"], p["approach"]) for p in proposals] == [
        (p["question"], p["approach"]) for p in ([other, plan] if valid else [other])
    ]
    assert ("长期到期规模" in result["public_answer"]) == (case == "ok")
    assert all(x not in str(proposals) + result["public_answer"]
               for x in ("30万元", "新口径", inspect, compare))
