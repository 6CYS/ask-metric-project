"""归因图采用正式差额，只在金额及完整组成均对账后给出净变动贡献。"""

import pytest

from ask_metric.application.analysis_lineage import build_report_lineage
from ask_metric.application.metric_semantics import MetricSemantics
from ask_metric.domain.semantics import MetricCatalogItem


def evidence(kind="composition", *, raw=False, status="approved"):
    codes = ("total", "retail", "company")
    catalog = [
        MetricCatalogItem(
            code=code if basis == "当日数" else code + "-mom",
            name=name + basis, base_name=name, source_metric_code=code, value_basis=basis,
            unit=None if raw else "元",
            value_policy="source_raw_v1" if raw else "catalog_units_v1",
        )
        for code, name in zip(codes, ("各项存款余额", "个人存款余额", "对公存款余额"), strict=True)
        for basis in ("当日数", "较上月")
    ]
    relations = [{"id": "split", "kind": kind, "status": status, "parent": "total",
                  "children": ["retail", "company"], "source": "测试组成"}]
    semantics = MetricSemantics(
        catalog, actor_id="user", secret="unit-test-secret", topics={},
        extensions_document={"relations": relations},
    )
    def fact(code, day, value):
        return {"ref": f"{code}:{day}", "type": "fact", "metric_code": code,
                "org_name": "测试机构", "org_code": "O1", "date": day, "value": value,
                "unit": None if raw else "元"}
    end, prior = "2026-08-31", "2026-07-31"
    facts = [fact(code, day, value) for code, values in zip(codes, [
        ("1100", "1000", "-100"), ("300", "350", "50"), ("800", "650", "-150"),
    ], strict=True) for code, day, value in (
        (code, prior, values[0]), (code, end, values[1]), (code + "-mom", end, values[2]),
    )]
    source = {"metric_descriptors": [semantics.descriptor(metric.code) for metric in catalog],
              "evidence_items": facts}
    return semantics, source, f"total-mom:{end}"


def render(semantics, source, parent_ref):
    return build_report_lineage(semantics, [source], parent_ref)


def test_approved_reconciled_decline_has_signed_offsetting_contributions():
    graph = render(*evidence())
    assert graph["comparison"] == "较上月"
    assert graph["parent"]["metric_code"] == "total"
    assert graph["parent"]["change_raw"] == "-100"
    assert [node["metric_code"] for node in graph["children"]] == ["retail", "company"]
    assert [node["contribution_pct"] for node in graph["children"]] == ["-50.00", "150.00"]


@pytest.mark.parametrize("change", [
    "classification", "unknown_unit", "missing_prior", "wrong_period", "other_org",
    "missing_component", "period_residual", "change_residual", "zero_total", "rate",
])
def test_percent_requires_complete_approved_monetary_proof(change):
    semantics, source, ref = evidence("classification" if change == "classification"
                                      else "composition", raw=change == "unknown_unit")
    facts = source["evidence_items"]
    if change in {"missing_prior", "wrong_period", "other_org", "period_residual"}:
        retail_prior = next(atom for atom in facts if atom["ref"] == "retail:2026-07-31")
        if change == "missing_prior":
            facts.remove(retail_prior)
        elif change == "wrong_period":
            retail_prior["date"] = "2026-07-30"
        elif change == "other_org":
            retail_prior["org_code"] = "O2"
        else:
            retail_prior["value"] = "301"
    elif change in {"change_residual", "zero_total"}:
        next(atom for atom in facts if atom["ref"] == ref)["value"] = (
            "0" if change == "zero_total" else "-99"
        )
    elif change == "missing_component":
        facts[:] = [atom for atom in facts if atom["metric_code"] != "company-mom"]
    elif change == "rate":
        ref = "total:2026-08-31"
    graph = render(semantics, source, ref)
    if change == "rate":
        assert graph is None
    else:
        assert graph and all("contribution_pct" not in node for node in graph["children"])
        if change == "unknown_unit":
            assert "元" not in graph["parent"]["change_display"]
        if change == "missing_component":
            assert [node["metric_code"] for node in graph["children"]] == ["retail"]


def test_no_graph_with_other_institution_or_other_date_child_changes():
    semantics, source, ref = evidence()
    for atom in source["evidence_items"]:
        if atom["metric_code"] == "retail-mom":
            atom["org_code"] = "other-org"
        if atom["metric_code"] == "company-mom":
            atom["date"] = "2025-08-31"
    assert render(semantics, source, ref) is None


def report_source(kind="composition"):
    from contextlib import nullcontext
    from types import SimpleNamespace

    from test_analysis_report_claims import evidence as report_envelope

    from ask_metric.application.analysis_report import AnalysisReportRequest, PresentationRequest

    semantics, data, ref = evidence(kind)
    descriptors = [{**item, "binding_ref": semantics.binding(item, item["code"])}
                   for item in data["metric_descriptors"]]
    by_code = {metric["code"]: metric for metric in descriptors}
    facts = [{**item, "metric_name": by_code[item["metric_code"]]["name"],
              "display": item["value"] + "元"} for item in data["evidence_items"]]
    source = {**report_envelope(), "metric_descriptors": descriptors, "evidence_items": facts,
              "actual_dates": ["2026-07-31", "2026-08-31"], "analysis_date": "2026-08-31",
              "requested_start": "2026-07-31", "requested_end": "2026-08-31",
              "execution_mode": "inquiry"}
    source.pop("verified_findings", None)
    source["plan"]["steps"][0]["metric_refs"] = [m["binding_ref"] for m in descriptors]
    service = SimpleNamespace(
        authorized_evidence=lambda actor, source_ref: source,
        semantics=lambda actor, **_: semantics,
        tasks=SimpleNamespace(uow_factory=lambda: nullcontext(SimpleNamespace(
            organization_catalog=SimpleNamespace(list_enabled=lambda: []),
        ))),
    )
    request = AnalysisReportRequest(
        run_refs=[source["run_ref"]], lineage_ref=ref,
        summary="各项存款余额较上月变化为{{" + ref + "|signed}}。",
        presentation=PresentationRequest(profile="diagnostic"),
    )
    return source, service, request


@pytest.mark.parametrize("kind", ["classification", "composition"])
@pytest.mark.parametrize("compare_balances", [False, True])
def test_diagnosis_keeps_the_draft_and_only_supplements_verified_contributions(
    kind, compare_balances,
):
    from ask_metric.application.analysis_report import compose_analysis_report

    source, service, request = report_source(kind)
    request.explicit_comparison_values = True
    request.attribution_refs = [request.lineage_ref]
    request.summary = (
        "存款环比{{total-mom:2026-08-31|change}}。"
        "个人存款{{retail-mom:2026-08-31|change}}，"
        "对公存款{{company-mom:2026-08-31|change}}，建议核查大额到期情况。"
    )
    if compare_balances:
        # 两期余额来自比较步骤，正式差额来自独立取值步骤。
        step = source["plan"]["steps"][0]
        balances = [
            m["binding_ref"]
            for m in source["metric_descriptors"]
            if m["value_basis"] == "当日数"
        ]
        step["metric_refs"] = [ref for ref in step["metric_refs"] if ref not in balances]
        source["plan"]["steps"].append(
            {**step, "id": "s2", "method": "compare", "metric_refs": balances}
        )
        request.summary = "本期余额为{{total:2026-08-31}}。\n\n" + request.summary
    preview = compose_analysis_report(service, object(), request.model_copy(update={
        "preview": True, "attribution_refs": [], "lineage_ref": None,
    }))["preview_text"]
    report = compose_analysis_report(service, object(), request)["report"]
    assert report["summary"].startswith(preview)
    assert "建议核查大额到期情况。" in preview
    if compare_balances:
        assert preview.startswith("本期余额为")
        assert report["body_evidence"][0]["evidence_refs"] == ["total:2026-08-31"]
    assert report["lineage"]["parent"]["metric_code"] == "total"
    assert any(
        b.get("attribution_parent_ref") == request.lineage_ref for b in report["body_evidence"]
    )
    if kind == "classification":
        assert report["summary"] == preview
    else:
        assert "-50.00%" in report["summary"] and "150.00%" in report["summary"]


def test_diagnosis_links_separate_paragraphs_to_their_parent_without_repeating_values():
    from ask_metric.application.analysis_report import compose_analysis_report

    _, service, request = report_source("classification")
    request.explicit_comparison_values = True
    request.attribution_refs = [request.lineage_ref]
    request.summary = (
        "存款环比{{total-mom:2026-08-31|change}}。\n\n"
        "个人存款{{retail-mom:2026-08-31|change}}，对公存款{{company-mom:2026-08-31|change}}。"
    )
    report = compose_analysis_report(service, object(), request)["report"]
    parent, = [
        b for b in report["body_evidence"] if b.get("attribution_parent_ref") == request.lineage_ref
    ]
    assert set(parent["evidence_refs"]) == {
        request.lineage_ref, "retail-mom:2026-08-31", "company-mom:2026-08-31",
    }
    assert len(report["presentation"]["changes"]) == 3


@pytest.mark.parametrize("case", ["valid", "uncited", "absent", "snapshot"])
def test_report_delivers_only_cited_diagnostic_lineage(case):
    from ask_metric.application.analysis_report import compose_analysis_report

    _, service, request = report_source()
    if case == "uncited":
        request.lineage_ref = "company-mom:2026-08-31"
    elif case == "absent":
        request.lineage_ref = None
    elif case == "snapshot":
        request.presentation.profile = "snapshot"
    result = compose_analysis_report(service, object(), request)
    assert ("lineage" in result["report"]) == (case == "valid")
    if case == "valid":
        assert result["report"]["lineage"]["children"][1]["contribution_pct"] == "150.00"


def test_conflicting_parent_facts_rejected_before_graph_assembly():
    from ask_metric.application.analysis_report import compose_analysis_report
    from ask_metric.core.errors import ApplicationError

    source, service, request = report_source()
    duplicate = {**next(atom for atom in source["evidence_items"]
                        if atom["ref"] == request.lineage_ref),
                 "value": "-120", "ref": "duplicate-parent-fact"}
    source["evidence_items"].append(duplicate)
    with pytest.raises(ApplicationError) as caught:
        compose_analysis_report(service, object(), request)
    assert caught.value.code == "ANALYSIS_REPORT_REFERENCE"


def test_graph_reuses_report_amount_format_without_promoting_unit_for_calculation():
    from ask_metric.domain.value_formatting import value_presentations

    semantics, data, ref = evidence(raw=True)
    presentations = value_presentations([data], [], user_display=True)
    graph = build_report_lineage(semantics, [data], ref, presentations=presentations)
    assert presentations[ref]["display"] == "-100（单位未维护）"
    assert graph["parent"]["change_display"] == presentations[ref]["display"]
    assert graph["parent"]["change_raw"] == "-100"
    assert all("contribution_pct" not in child for child in graph["children"])


@pytest.mark.parametrize("metadata", [
    {"value_encoding": "ratio"}, {"quantity_kind": "ranking"}, {"quantity_kind": "ratio"},
])
def test_raw_difference_of_percentage_or_ranking_base_is_not_a_monetary_component(metadata):
    semantics, source, ref = evidence(raw=True)
    semantics.extensions["metrics"]["retail"] = {
        "status": "approved", "source": "测试目录", **metadata,
    }
    source["metric_descriptors"] = [semantics.descriptor(code) for code in semantics.items]
    graph = render(semantics, source, ref)
    assert [child["metric_code"] for child in graph["children"]] == ["company"]
    assert "contribution_pct" not in graph["children"][0]


def test_formal_raw_changes_without_monetary_proof_show_only_source_values():
    semantics, source, ref = evidence(raw=True)
    catalog = [item.model_copy(update={"base_name": item.base_name + "原值"})
               for item in semantics.items.values()]
    semantics = MetricSemantics(catalog, actor_id="user", secret="unit-test-secret", topics={},
                                extensions_document=semantics.extensions)
    source["metric_descriptors"] = [semantics.descriptor(item.code) for item in catalog]
    assert semantics.bind_comparisons(["total"]) == []
    graph = render(semantics, source, ref)
    assert graph["parent"]["change_raw"] == "-100"
    assert "元" not in graph["parent"]["change_display"]
    assert all("contribution_pct" not in child for child in graph["children"])


@pytest.mark.parametrize("hint", [{"comparison_role": "rate"}, {"comparison": "yoy"}])
def test_declared_rate_or_other_period_is_not_formal_change(hint):
    semantics, source, ref = evidence(raw=True)
    semantics.topic_attributes["retail-mom"] = {"analysis_hint": hint}
    source["metric_descriptors"] = [semantics.descriptor(code) for code in semantics.items]
    assert [node["metric_code"] for node in render(semantics, source, ref)["children"]] == ["company"]


@pytest.mark.parametrize("case", ["correct", "wrong_day", "wrong_org", "history_anchor"])
def test_reference_run_supplies_only_target_baseline_balances(case):
    from copy import deepcopy

    from ask_metric.application.analysis_report import compose_analysis_report

    current, service, request = report_source()
    history = deepcopy(current)
    history.update(run_ref="baseline-run", scope_id="reference-scope")
    history["evidence_items"] = [a for a in history["evidence_items"] if a["date"] == "2026-07-31"]
    current["evidence_items"] = [a for a in current["evidence_items"] if a["date"] == "2026-08-31"]
    if case == "wrong_day":
        for atom in history["evidence_items"]:
            atom["date"] = "2026-07-30"
    if case == "wrong_org":
        history["org_codes"] = ["O2"]
        for atom in history["evidence_items"]:
            atom["org_code"] = "O2"
    # 背景原子只有重新鉴权后才可作为基期；当前差值不能以背景运行里的复制品为锚。
    if case == "history_anchor":
        history["evidence_items"].append({**next(a for a in current["evidence_items"]
                                                 if a["ref"] == request.lineage_ref),
                                          "ref": "history-mom"})
        request.lineage_ref = "history-mom"
        request.summary = "各项存款余额较上月变化为{{history-mom|signed}}。"
    for source in (current, history):
        source["actual_dates"] = sorted({atom["date"] for atom in source["evidence_items"]})
        source["analysis_date"] = source["actual_dates"][-1]
    by_ref = {s["run_ref"]: s for s in (current, history)}
    request.run_refs = list(by_ref)
    request.context_run_refs = [history["run_ref"]]
    service.authorized_evidence = lambda actor, ref: deepcopy(by_ref[ref])
    result = compose_analysis_report(service, object(), request)["report"]
    if case == "history_anchor":
        assert "lineage" not in result
    else:
        children = result["lineage"]["children"]
        assert all("contribution_pct" in child for child in children) == (case == "correct")


@pytest.mark.parametrize("kind", ["composition", "classification"])
def test_verified_change_shares_use_authorized_balance_facts_from_previous_query(kind):
    from ask_metric.application.analysis_lineage import report_lineage_evidence

    semantics, source, ref = evidence(kind)
    balances = {**source, "evidence_items": [a for a in source["evidence_items"]
                                              if not a["metric_code"].endswith("-mom")]}
    change_source = {**source, "evidence_items": [a for a in source["evidence_items"]
                                                  if a["metric_code"].endswith("-mom")]}
    result = report_lineage_evidence(semantics, [change_source], ref, reference_sources=[balances])
    children = result.graph["children"]
    if kind == "composition":
        assert [node["contribution_pct"] for node in children] == ["-50.00", "150.00"]
        assert "占本期净减少额的150.00%" in result.paragraph()
    else:
        assert all("contribution_pct" not in node for node in children)
    assert "balance_display" not in result.graph["parent"]


def test_reused_source_never_expands_past_selected_facts():
    from ask_metric.application.analysis_report import compose_analysis_report

    source, service, request = report_source()
    request.context_run_refs = [source["run_ref"]]
    request.focus_refs = [request.lineage_ref, "retail-mom:2026-08-31"]
    result = compose_analysis_report(service, object(), request)["report"]["lineage"]
    assert [child["metric_code"] for child in result["children"]] == ["retail"]
    assert "balance_display" not in result["parent"]
    assert "contribution_pct" not in result["children"][0]


def test_registered_money_units_and_small_offsetting_contributions_preserve_scale_and_sign():
    semantics, source, ref = evidence()
    for metric in semantics.items.values():
        if metric.source_metric_code == "retail":
            metric.unit = "万元"
    source["metric_descriptors"] = [semantics.descriptor(code) for code in semantics.items]
    values = {"total": ("1100", "1000", "-100"), "retail": ("0.03", "0.03000001", "0.00000001"),
              "company": ("800", "699.9999", "-100.0001")}
    for atom in source["evidence_items"]:
        descriptor = semantics.items[atom["metric_code"]]
        position = (2 if descriptor.value_basis == "较上月"
                    else 0 if atom["date"] == "2026-07-31" else 1)
        atom["unit"] = descriptor.unit
        atom["value"] = values[descriptor.source_metric_code][position]
    children = render(semantics, source, ref)["children"]
    assert [child["contribution_pct"] for child in children] == ["-0.00010", "100.00"]


@pytest.mark.parametrize("kind", ["composition", "classification"])
def test_observation_summary_distinguishes_business_cause_from_amount_contribution(kind):
    from ask_metric.application.analysis_report import compose_analysis_report

    _, service, request = report_source(kind)
    result = compose_analysis_report(service, object(), request)["report"]
    assert result["summary"].startswith("各项存款余额较上月变化为-")
    assert "\n\n" not in result["summary"] and "原因" not in result["summary"]
    assert result["body_evidence"][0]["evidence_refs"] == [request.lineage_ref]
    assert all("contribution_pct" in c for c in result["lineage"]["children"]) == (
        kind == "composition"
    )


@pytest.mark.parametrize("show_graph", [False, True])
def test_selected_changes_keep_the_draft_without_automatic_classification(show_graph):
    from ask_metric.application.analysis_report import compose_analysis_report

    source, service, request = report_source("classification")
    changes = [a for a in source["evidence_items"] if a["metric_code"].endswith("-mom")]
    source["evidence_items"] = changes
    source["metric_descriptors"] = [
        m for m in source["metric_descriptors"] if m["code"].endswith("-mom")
    ]
    request.lineage_ref = changes[0]["ref"] if show_graph else None
    request.summary = (
        "各项存款余额较上月{{total-mom:2026-08-31|change}}，"
        "个人存款{{retail-mom:2026-08-31|change}}，"
        "对公存款{{company-mom:2026-08-31|change}}，建议分开核查。"
    )
    result = compose_analysis_report(service, object(), request)["report"]
    assert ("lineage" in result) == show_graph
    assert "各项存款余额较上月减少" in result["summary"]
    assert "个人存款增加" in result["summary"] and "对公存款减少" in result["summary"]
    assert result["summary"].endswith("建议分开核查。")
    assert len(result["body_evidence"]) == 1
    assert set(result["body_evidence"][0]["evidence_refs"]) == {a["ref"] for a in changes}
    assert "贡献" not in result["summary"] and "导致" not in result["summary"]


@pytest.mark.parametrize("case", ["other_day", "other_org", "other_period", "ratio", "ratio_metric", "unrelated"])
def test_classification_lineage_requires_a_shared_scope_and_direct_relation(case):
    semantics, source, parent = evidence("ratio" if case == "ratio" else "classification")
    facts = [
        a for a in source["evidence_items"] if a["metric_code"] in {"total-mom", "retail-mom"}
    ]
    if case == "other_day":
        facts[1]["date"] = "2026-07-31"
    elif case == "other_org":
        facts[1]["org_code"] = "O2"
    elif case == "other_period":
        semantics.topic_attributes["retail-mom"] = {"analysis_hint": {"comparison": "yoy"}}
    elif case == "ratio_metric":
        semantics.extensions["metrics"]["total-mom"] = {
            "status": "approved", "source": "测试目录", "quantity_kind": "ratio",
        }
    elif case == "unrelated":
        facts = facts[1:]
    source["metric_descriptors"] = [semantics.descriptor(code) for code in semantics.items]
    source["evidence_items"] = facts
    assert render(semantics, source, parent) is None


def test_legacy_difference_cannot_count_twice_for_two_indistinguishable_children():
    semantics, source, ref = evidence()
    duplicate = semantics.items["retail"].model_copy(update={"code": "retail-copy"})
    relations = [{**semantics.extensions["relations"][0],
                  "children": ["retail", "retail-copy", "company"]}]
    semantics = MetricSemantics(
        [*semantics.items.values(), duplicate], actor_id="user", secret="unit-test-secret",
        topics={}, extensions_document={"relations": relations},
    )
    source["metric_descriptors"] = [semantics.descriptor(code) for code in semantics.items]
    graph = render(semantics, source, ref)
    assert [child["metric_code"] for child in graph["children"]] == ["company"]
    assert "contribution_pct" not in graph["children"][0]


def two_period_attribution():
    source, service, request = report_source("classification")
    semantics = service.semantics(None)
    more = [
        item.model_copy(update={"code": item.code.replace("-mom", "-yoy"),
                                "value_basis": "较同期", "name": item.base_name + "较同期"})
        for item in semantics.items.values() if item.code.endswith("-mom")
    ]
    semantics = MetricSemantics(
        [*semantics.items.values(), *more], actor_id="user", secret="unit-test-secret",
        topics={}, extensions_document=semantics.extensions,
    )
    service.semantics = lambda actor: semantics
    for item in more:
        descriptor = semantics.descriptor(item.code)
        source["metric_descriptors"].append({
            **descriptor, "binding_ref": semantics.binding(descriptor, item.code),
        })
        mom_code = item.code.replace("yoy", "mom")
        original = next(a for a in source["evidence_items"] if a["metric_code"] == mom_code)
        value = {"total": "132", "retail": "110", "company": "22"}[item.source_metric_code]
        source["evidence_items"].append({
            **original, "ref": original["ref"].replace("mom", "yoy"), "metric_code": item.code,
            "metric_name": item.name, "value": value, "display": value + "元",
        })
    source["plan"]["steps"][0]["metric_refs"] = [
        m["binding_ref"] for m in source["metric_descriptors"]
    ]
    yoy = "total-yoy:2026-08-31"
    request.attribution_refs = [request.lineage_ref, yoy]
    request.summary = "对公存款余额为{{company-mom:2026-08-31|signed}}。"
    return source, service, request


@pytest.mark.parametrize(("retail_month", "company_month", "monthly_leader"), [
    (100, 10, "个人存款余额"),
    (10, 100, "对公存款余额"),
    (55, 55, None),
    (-100, -10, "个人存款余额"),
])
def test_explicit_attribution_compares_observed_children_for_each_period(
    retail_month, company_month, monthly_leader,
):
    from ask_metric.application.analysis_report import compose_analysis_report

    source, service, request = two_period_attribution()
    request.lineage_ref = None
    amounts = {
        "total-mom": retail_month + company_month, "retail-mom": retail_month, "company-mom": company_month,
        "total-yoy": 132, "retail-yoy": 110, "company-yoy": 22,
    }
    changes = [fact for fact in source["evidence_items"] if fact["metric_code"] in amounts]
    for fact in changes:
        value = str(amounts[fact["metric_code"]])
        fact.update(value=value, display=value + "元")
    source["evidence_items"] = changes
    request.summary = (
        "按基期分别看，存款较上月{{total-mom:2026-08-31|change}}，"
        "较同期{{total-yoy:2026-08-31|change}}。"
    )
    report = compose_analysis_report(service, object(), request)["report"]
    paragraphs = report["summary"].split("\n\n")
    assert paragraphs[0].startswith("按基期分别看")
    parents = {
        item["attribution_parent_ref"]: item
        for item in report["body_evidence"] if "attribution_parent_ref" in item
    }
    assert set(parents) == set(request.attribution_refs)
    for period, leader in (("mom", monthly_leader), ("yoy", "个人存款余额")):
        entry = parents[f"total-{period}:2026-08-31"]
        assert set(entry["evidence_refs"]) == {
            fact["ref"] for fact in changes if fact["metric_code"].endswith("-" + period)
        }
        conclusion = paragraphs[entry["paragraph"] - 1]
        assert ("较上月" if period == "mom" else "较同期") in conclusion
        decreasing = period == "mom" and retail_month < 0
        assert ("减少" if decreasing else "增加") in conclusion
        if leader:
            assert leader + ("减少金额最大" if decreasing else "增量最大") in conclusion
        else:
            assert "最大" not in conclusion
    assert "原因" not in report["summary"] and "贡献" not in report["summary"]


def test_diagnostic_preview_keeps_partial_references_without_an_inferred_opening():
    from ask_metric.application.analysis_report import compose_analysis_report
    from ask_metric.domain.value_formatting import ValueFormat

    source, service, request = two_period_attribution()
    semantics = service.semantics(None)
    service.semantics = lambda actor, *, metric_codes=None: semantics
    request.attribution_refs = []
    selected = [fact for fact in source["evidence_items"] if fact["date"] == "2026-08-31"]
    labels = {fact["ref"]: fact["metric_name"] for fact in selected}
    for fact in selected:
        if fact["metric_code"].endswith("-mom"):
            value = {"total-mom": "160", "retail-mom": "150", "company-mom": "10"}[fact["metric_code"]]
            fact.update(value=value, display=value + "元")
    def compose(refs, *, preview=False):
        draft = request.model_copy(update={
            "preview": preview, "value_refs": refs, "value_formats": [ValueFormat(ref=ref, kind="money") for ref in refs],
            "summary": "。".join(labels[ref] + "为{{" + ref + "}}" for ref in refs),
        })
        return compose_analysis_report(service, object(), draft)

    monthly = [fact["ref"] for fact in selected if fact["metric_code"].endswith("-mom")]
    total_monthly = next(fact["ref"] for fact in selected if fact["metric_code"] == "total-mom")
    partial = compose([total_monthly], preview=True)
    assert partial["body_evidence"][0]["evidence_refs"] == [total_monthly]
    assert "最大" not in partial["preview_text"]
    month_preview = compose(monthly, preview=True)
    assert month_preview["preview_text"].startswith(partial["preview_text"])
    assert set(month_preview["body_evidence"][0]["evidence_refs"]) == set(monthly)
    assert "较上月" in month_preview["preview_text"]
    assert "较同期" not in month_preview["preview_text"]

    refs = [fact["ref"] for fact in selected]
    preview = compose(refs, preview=True)
    result = compose(refs)["report"]
    assert preview["preview_text"] == result["summary"]
    assert preview["body_evidence"] == result["body_evidence"]
    assert len(result["body_evidence"]) == 1
    assert set(result["body_evidence"][0]["evidence_refs"]) == set(refs)
    assert all(labels[ref] in result["summary"] for ref in refs)
    assert "最大" not in result["summary"]
    assert all("contribution_pct" not in child for child in result["lineage"]["children"])


@pytest.mark.parametrize(("other", "same_classification"), [("company", True), ("term", False)])
def test_diagnosis_compares_normalized_amounts_for_a_requested_classification(
    other, same_classification,
):
    from ask_metric.application.analysis_report import compose_analysis_report

    source, service, request = report_source("classification")
    original = service.semantics(None)
    catalog = [item.model_copy(update={"unit": "万元"}) if item.source_metric_code == "retail" else item
               for item in original.items.values()]
    catalog.extend(item.model_copy(update={
        "code": item.code.replace("company", "term"), "source_metric_code": "term",
        "base_name": "定期存款余额", "name": "定期存款余额" + item.value_basis,
    }) for item in original.items.values() if item.source_metric_code == "company")
    customer_split = original.extensions["relations"][0]
    term_split = {**customer_split, "id": "by-term", "children": ["term"]}
    sem = MetricSemantics(catalog, actor_id="user", secret="unit-test-secret", topics={},
                          extensions_document={"relations": [customer_split, term_split]})
    service.semantics = lambda actor: sem
    descriptors = [sem.descriptor(item.code) for item in catalog]
    source["metric_descriptors"] = [{**d, "binding_ref": sem.binding(d, d["code"])} for d in descriptors]
    source["plan"]["steps"][0]["metric_refs"] = [d["binding_ref"] for d in source["metric_descriptors"]]
    sample = source["evidence_items"][0]
    changes = []
    for code, value in (("total-mom", "18000"), ("retail-mom", "1"), (other + "-mom", "8000")):
        item = sem.items[code]
        changes.append({**sample, "ref": code, "metric_code": code, "metric_name": item.name,
                        "date": "2026-08-31", "value": value, "unit": item.unit, "display": value + item.unit})
    source["evidence_items"] = changes
    request.lineage_ref = None
    request.summary = "各项存款余额较上月{{total-mom|change}}。"
    if same_classification:
        request.attribution_refs = ["total-mom"]
    else:
        request.summary += (
            "个人存款余额{{retail-mom|change}}，定期存款余额{{term-mom|change}}。"
        )
    summary = compose_analysis_report(service, object(), request)["report"]["summary"]
    assert "个人存款余额" in summary and sem.items[other].base_name in summary
    if same_classification:
        assert "个人存款余额增量最大" in summary  # 1 万元大于 8000 元。
    else:
        assert "最大" not in summary


@pytest.mark.parametrize("with_chart", [False, True])
@pytest.mark.parametrize("compare_balance", [False, True])
def test_diagnosis_with_a_gap_explains_only_the_period_with_observed_children(with_chart, compare_balance):
    from ask_metric.application.analysis_report import compose_analysis_report

    source, service, request = two_period_attribution()
    amounts = {"total-mom": "120", "retail-mom": "-15", "company-mom": "-40", "total-yoy": "900"}
    facts = [a for a in source["evidence_items"] if a["metric_code"] in amounts]
    for fact in facts:
        fact["value"] = amounts[fact["metric_code"]]
        fact["display"] = fact["value"] + "元"
    gap = {"ref": "missing-prior", "type": "gap", "display": "上月同日余额未取得。"}
    source["evidence_items"] = facts
    request.attribution_refs = [request.lineage_ref]
    if not with_chart:
        request.lineage_ref = None
    request.summary = (
        "各项存款余额较上月{{total-mom:2026-08-31|change}}，"
        "较同期{{total-yoy:2026-08-31|change}}，请分别核查两个基期。"
    )
    if compare_balance:
        # 同日余额可用、上月同日余额缺失。正式变化额来自另一次 observe 查询。
        balance = {**facts[0], "ref": "balance", "metric_code": "total",
                   "metric_name": "各项存款余额当日数", "value": "1000", "display": "1000元"}
        step = {**source["plan"]["steps"][0], "method": "compare"}
        baseline = {**source, "run_ref": "balance-comparison", "evidence_items": [balance, gap],
                    "plan": {**source["plan"], "steps": [step]}, "gaps": [gap["display"]]}
        runs = {run["run_ref"]: run for run in (baseline, source)}
        service.authorized_evidence = lambda actor, ref: runs[ref]
        request.run_refs = list(runs)
        request.summary += "。余额为{{balance}}。"
    else:
        source["evidence_items"].append(gap)
        request.summary += "。{{missing-prior}}。"

    report = compose_analysis_report(service, object(), request)["report"]
    text = report["summary"]
    monthly_refs = {a["ref"] for a in facts if a.get("metric_code", "").endswith("-mom")}
    paragraphs = text.split("\n\n")
    conclusions = [paragraphs[p["paragraph"] - 1] for p in report["body_evidence"]
                   if set(p["evidence_refs"]) == monthly_refs]
    assert conclusions, text
    conclusion = " ".join(conclusions)
    assert "较上月" in conclusion and "增加" in conclusion and "减少" in conclusion
    assert "无法解释总额为何增加" in conclusion
    assert "个人存款余额" in conclusion and "对公存款余额" in conclusion
    assert "较同期" not in conclusion and "请分别核查两个基期。" in paragraphs[0]
    assert "较同期" in text and "上月同日余额未取得" in text
    assert ("lineage" in report) == with_chart


def test_one_period_without_an_explanation_keeps_another_periods_verified_leader():
    from ask_metric.application.analysis_report import compose_analysis_report

    source, service, request = two_period_attribution()
    for fact in source["evidence_items"]:
        if fact["metric_code"] == "retail-mom":
            fact.update(value="50", display="50元")
        if fact["metric_code"] == "company-mom":
            fact.update(value="40", display="40元")
    report = compose_analysis_report(service, object(), request)["report"]
    paragraphs = report["summary"].split("\n\n")
    monthly, yearly = [paragraphs[p["paragraph"] - 1] for p in report["body_evidence"]
                       if "attribution_parent_ref" in p]
    assert "无法解释总额为何减少" in monthly
    assert "个人存款余额增量最大" in yearly and "无法解释" not in yearly


@pytest.mark.parametrize("with_chart", [True, False])
def test_attribution_uses_each_selected_parent_and_its_actual_period(with_chart):
    from ask_metric.application.analysis_report import compose_analysis_report

    _, service, request = two_period_attribution()
    if not with_chart:
        request.lineage_ref = None
    result = compose_analysis_report(service, object(), request)["report"]
    yoy = request.attribution_refs[-1]
    assert [p["attribution_parent_ref"] for p in result["body_evidence"]
            if "attribution_parent_ref" in p] == ["total-mom:2026-08-31", yoy]
    text = result["summary"]
    assert "各项存款余额较上月" in text and "各项存款余额较同期" in text
    opening, monthly, yearly = text.split("\n\n")
    assert opening.startswith("对公存款余额为")
    assert "较上月" in monthly and "对公存款余额减少金额最大" in monthly
    assert "较同期" in yearly and "个人存款余额增量最大" in yearly
    assert "个人存款余额增加" in text and "对公存款余额减少" in text
    assert "同向变化可作为核查线索" not in text
    assert ("lineage" in result) == with_chart
    if with_chart:
        assert result["lineage"]["comparison"] == "较上月"
        assert result["lineage"]["parent"]["metric_code"] == "total"
        assert all("contribution_pct" not in node for node in result["lineage"]["children"])


def test_multiple_periods_do_not_add_unrequested_multiples_or_contributions():
    from ask_metric.application.analysis_report import compose_analysis_report

    source, service, request = two_period_attribution()
    # 目录也支持按期限下钻，本轮只查询按客户类型分的个人、对公。
    sem = service.semantics(None)
    extra = [item.model_copy(update={
        "code": item.code.replace("retail", "term"), "source_metric_code": "term",
        "base_name": "定期存款余额", "name": "定期存款余额" + item.value_basis,
    }) for item in sem.items.values() if item.source_metric_code == "retail"]
    relation = {**sem.extensions["relations"][0], "id": "term-split", "children": ["term"]}
    sem = MetricSemantics(
        [*sem.items.values(), *extra], actor_id="user", secret="unit-test-secret", topics={},
        extensions_document={"relations": [*sem.extensions["relations"], relation]},
    )
    service.semantics = lambda actor: sem
    for descriptor in source["metric_descriptors"]:
        code = descriptor["code"]
        descriptor["binding_ref"] = sem.binding(sem.descriptor(code), code)
    source["plan"]["steps"][0]["metric_refs"] = [
        descriptor["binding_ref"] for descriptor in source["metric_descriptors"]
    ]
    monthly = {"total-mom": "110", "retail-mom": "100", "company-mom": "10"}
    for atom in source["evidence_items"]:
        if atom["metric_code"] in monthly:
            atom["value"] = monthly[atom["metric_code"]]
            atom["display"] = atom["value"] + "元"
    report = compose_analysis_report(service, object(), request)["report"]
    opening, monthly, yearly = report["summary"].split("\n\n")
    assert opening.startswith("对公存款余额为")
    assert "较上月" in monthly and "较同期" in yearly
    for paragraph in (monthly, yearly):
        assert "个人存款余额增量最大" in paragraph and "对公存款余额" in paragraph
    assert "未取得可比数据" not in report["summary"]
    assert "贡献" not in report["summary"] and "倍" not in report["summary"]
    assert {
        ref for item in report["body_evidence"] if "attribution_parent_ref" in item
        for ref in item["evidence_refs"]
    } == {
        a["ref"] for a in source["evidence_items"] if a["metric_code"].endswith(("-mom", "-yoy"))
    }


@pytest.mark.parametrize("kind", ["classification", "composition"])
def test_explains_signed_contributions_only_after_reconciliation(kind):
    from ask_metric.application.analysis_report import compose_analysis_report

    _, service, request = report_source(kind)
    request.attribution_refs = [request.lineage_ref]
    report = compose_analysis_report(service, object(), request)["report"]
    for pct in ("-50.00%", "150.00%"):
        assert (pct in report["summary"]) == (kind == "composition")
    assert "逆向增加" in report["summary"]


@pytest.mark.parametrize("requested_company", [False, True])
def test_only_a_reported_query_gap_is_shown_without_ranking_the_only_child(requested_company):
    from ask_metric.application.analysis_report import compose_analysis_report

    source, service, request = report_source("classification")
    source["evidence_items"] = [
        a for a in source["evidence_items"] if a["metric_code"] != "company-mom"
    ]
    gap = "对公存款余额较上月在2026-08-31没有可用数据。"
    if requested_company:
        source["complete"] = False
        source["gaps"] = [gap]
    else:
        source["metric_descriptors"] = [d for d in source["metric_descriptors"]
                                        if d["code"] != "company-mom"]
        source["plan"]["steps"][0]["metric_refs"] = [
            d["binding_ref"] for d in source["metric_descriptors"]
        ]
    request.attribution_refs = [request.lineage_ref]
    result = compose_analysis_report(service, object(), request)
    text = result["report"]["summary"]
    assert "个人存款余额" in text and "其他分项未取得可比数据" not in text
    assert text.count(gap) == int(requested_company)
    assert (gap in result["gaps"]) == requested_company
    assert "最大" not in text and "倍" not in text


def test_missing_period_children_is_local_to_the_selected_parent():
    from ask_metric.application.analysis_report import compose_analysis_report

    source, service, request = report_source("classification")
    source["evidence_items"] = [a for a in source["evidence_items"]
                                if a["metric_code"] not in {"company-mom", "retail-mom"}]
    request = request.model_copy(update={"attribution_refs": [request.lineage_ref]})
    report = compose_analysis_report(service, object(), request)["report"]
    assert "各项存款余额较上月减少" in report["summary"]
    assert "当前可用数据不足以按直接下级拆解这项变化" in report["summary"]
    assert "lineage" not in report


def test_ambiguous_magnitude_or_units_do_not_rank_the_classified_children():
    from ask_metric.application.analysis_lineage import report_lineage_evidence

    semantics, source, ref = evidence("classification", raw=True)
    found = report_lineage_evidence(semantics, [source], ref)
    assert found is not None and not found.comparison_note
    semantics, source, ref = evidence("classification")
    for atom in source["evidence_items"]:
        if atom["metric_code"] in {"retail-mom", "company-mom"}:
            atom["value"] = "-67"
    found = report_lineage_evidence(semantics, [source], ref)
    assert found is not None and not found.comparison_note

@pytest.mark.parametrize("signed_amount", [True, False])
def test_only_verified_unrounded_amounts_can_rank_children(signed_amount):
    from ask_metric.application.analysis_lineage import report_lineage_evidence

    semantics, source, ref = evidence("classification", raw=True)
    # 模拟报告已核验的结构化金额。两个分项的万元展示相同，实际精度不同。
    raw_and_wan = {"total-mom": ("-200.0003", "-0.02000003"),
                   "retail-mom": ("-100.0001", "-0.01000001"),
                   "company-mom": ("-100.0002", "-0.01000002")}
    amounts = {}
    for fact in source["evidence_items"]:
        if fact["metric_code"] in raw_and_wan:
            raw, wan = raw_and_wan[fact["metric_code"]]
            fact["value"] = raw
            display = "-0.02万元" if fact["metric_code"] == "total-mom" else "-0.01万元"
            amounts[fact["ref"]] = {"kind": "money", "verified_amount": True,
                                    "value": wan, "unit": "万元", "display": display}
    if not signed_amount:
        amounts["company-mom:2026-08-31"].pop("verified_amount")
    group = report_lineage_evidence(semantics, [source], ref, presentations=amounts)
    assert group is not None
    assert ("对公存款余额减少金额最大" in group.comparison_note) == signed_amount
    assert all("contribution_pct" not in item for item in group.graph["children"])


@pytest.mark.parametrize("case", ["same_operation", "earlier_operation", "other_org", "other_day", "legacy"])
def test_selected_attribution_uses_only_matching_current_supplemental_differences(case):
    from copy import deepcopy

    from ask_metric.application.analysis_report import compose_analysis_report

    main, service, request = report_source("classification")
    supplemental = deepcopy(main)
    supplemental["run_ref"] = "separate-child-query"
    supplemental["evidence_items"] = [
        atom for atom in supplemental["evidence_items"] if atom["metric_code"] in {"retail-mom", "company-mom"}
    ]
    main["evidence_items"] = [atom for atom in main["evidence_items"] if atom["ref"] == request.lineage_ref]
    if case == "earlier_operation":
        supplemental["scope_id"] = "earlier-operation"
    elif case == "other_org":
        supplemental["org_codes"] = ["O2"]
        for atom in supplemental["evidence_items"]:
            atom["org_code"] = "O2"
    elif case == "other_day":
        for atom in supplemental["evidence_items"]:
            atom["date"] = "2026-07-31"
    sources = {src["run_ref"]: src for src in (main, supplemental)}
    service.authorized_evidence = lambda actor, ref: deepcopy(sources[ref])
    request.run_refs = list(sources)
    request.context_run_refs = [supplemental["run_ref"]]
    if case != "legacy":
        request.attribution_refs = [request.lineage_ref]
    report = compose_analysis_report(service, object(), request)["report"]
    if case == "same_operation":
        assert [node["metric_code"] for node in report["lineage"]["children"]] == ["retail", "company"]
        assert "对公存款余额减少金额最大" in report["summary"]
    else:
        assert "lineage" not in report
