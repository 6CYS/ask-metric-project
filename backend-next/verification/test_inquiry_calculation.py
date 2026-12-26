"""隔离查询与存储边界，验证结果比较、原始计算回执及报告引用的衔接。"""

from copy import deepcopy
from decimal import Decimal
from types import SimpleNamespace

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from pydantic import ValidationError
from test_analysis_comparison_calculation import comparison_fixture

from ask_metric.api.dependencies import require_actor
from ask_metric.api.routes.analysis import get_analysis_service, router
from ask_metric.application.analysis_calculation import (
    AnalysisCalculationRequest,
    CalculationReference,
    attach_calculation_sources,
    calculate_analysis_results,
)
from ask_metric.application.analysis_report import AnalysisReportRequest, compose_analysis_report
from ask_metric.application.analysis_report_view import fact_narrative
from ask_metric.core.errors import ApplicationError


def setup_comparison(*, unit="%", encoding="ratio", current="0.035", base="0.01"):
    service, context, metric, facts, saved = comparison_fixture(current, base, unit=unit, encoding=encoding)
    context["state"]["completed_steps"]["s1"] = {
        "step_id": "s1", "answers": ["q1"], "facts": facts, "calculations": [],
        "observations": [], "tasks": [{"task_id": "test-task"}], "gaps": [],
    }
    source = service._finish(context)
    service.tasks = SimpleNamespace(uow_factory=service.execution.uow_factory)
    service.authorized_evidence = lambda actor, ref: deepcopy(source)
    service.semantics = lambda actor, **_scope: SimpleNamespace(
        resolve=lambda ref: metric, items={metric["code"]: SimpleNamespace(name=metric["name"])},
    )
    request = AnalysisCalculationRequest(
        conversation_id="test-conversation", run_refs=[source["run_ref"]],
        current_ref=source["evidence_items"][0]["ref"], base_ref=source["evidence_items"][1]["ref"],
        calculation_context={"scope_id": "new-turn", "user_question": "这两个时点差多少"},
    )
    return service, context["actor"], request, source, saved


def test_reuses_historical_facts_and_returns_reportable_comparison_without_querying():
    service, actor, request, source, saved = setup_comparison()
    result = calculate_analysis_results(service, actor, request, "compare-key")
    assert result["kind"] == "metric_calculate"
    assert result["status"] == "succeeded"
    assert result["evidence_items"][0]["display"] == "2.50个百分点"
    assert Decimal(result["evidence_items"][0]["value"]) == Decimal("0.025")
    assert result["evidence_items"][0]["input_refs"] == [request.current_ref, request.base_ref]
    receipt = next(iter(saved.values())).payload["result"]
    assert receipt["source_policy"] == "conversation_snapshots"
    assert receipt["scope_id"] == "new-turn"
    assert source["evidence_items"][0]["value"] == "0.035"
    original = deepcopy(source)
    attached = attach_calculation_sources(service, actor, [source], [CalculationReference(**result["calculation_ref"])])
    assert attached[0]["evidence_items"][-1] == result["evidence_items"][0]
    assert source == original


@pytest.mark.parametrize("unit,encoding,current,base,expected", [
    ("元", None, "120", "100", "20.00元"),
    ("%", "ratio", "0.035", "0.01", "2.50个百分点"),
])
def test_historical_comparison_across_runs_retains_both_parents_in_focused_report(
    unit, encoding, current, base, expected,
):
    service, actor, request, source, _ = setup_comparison(
        unit=unit, encoding=encoding, current=current, base=base,
    )
    sources = []
    for index, fact in enumerate(source["evidence_items"][:2]):
        item = deepcopy(source)
        item["run_ref"] = f"analysis:source-{index}"
        item["evidence_items"] = [{**fact, "ref": f"{item['run_ref']}.f1"}]
        item["rows"] = [row for row in item["rows"] if row["stat_date"] == fact["date"]]
        item["actual_dates"] = [fact["date"]]
        item["analysis_date"] = fact["date"]
        sources.append(item)
    original = deepcopy(sources)
    service.authorized_evidence = lambda _actor, ref: deepcopy(next(item for item in sources if item["run_ref"] == ref))
    request.run_refs = [item["run_ref"] for item in sources]
    request.current_ref, request.base_ref = [item["evidence_items"][0]["ref"] for item in sources]
    calculated = calculate_analysis_results(service, actor, request, "split-runs")
    atom = calculated["evidence_items"][0]
    result = compose_analysis_report(service, actor, AnalysisReportRequest(
        run_refs=request.run_refs, context_run_refs=request.run_refs, focus_refs=[atom["ref"]],
        calculation_refs=[CalculationReference(**calculated["calculation_ref"])],
        summary="两期差额为{{" + atom["ref"] + "}}。",
    ))
    assert result["status"] == "succeeded"
    assert result["report"]["summary"] == f"两期差额为{expected}。"
    assert {request.current_ref, request.base_ref, atom["ref"]} <= {
        item["ref"] for item in result["evidence_items"]
    }
    assert sources == original


@pytest.mark.parametrize("change,expected_code", [
    ("conversation", "ANALYSIS_CALCULATION_SOURCE"),
    ("reference", "ANALYSIS_CALCULATION_FACT_REQUIRED"),
    ("derived_fact", "ANALYSIS_CALCULATION_FACT_REQUIRED"),
    ("metric", "ANALYSIS_CALCULATION_METRIC_MISMATCH"),
    ("both_dimensions", "ANALYSIS_CALCULATION_SCOPE_MISMATCH"),
    ("encoding", "ANALYSIS_CALCULATION_UNIT_UNCONFIRMED"),
    ("missing_value", "ANALYSIS_CALCULATION_FACT_REQUIRED"),
])
def test_unrelated_or_incomparable_sources_are_rejected_before_calculation(change, expected_code):
    service, actor, request, source, saved = setup_comparison()
    if change == "conversation":
        request.conversation_id = "another-conversation"
    elif change == "reference":
        request.current_ref = "invented"
    elif change == "derived_fact":
        request.current_ref = "observation-only"
        source["evidence_items"].append({"ref": request.current_ref, "type": "observation"})
    elif change == "metric":
        other_metric = {
            **source["metric_descriptors"][0],
            "code": "another-metric", "name": "另一正式指标", "binding_ref": "another-binding",
        }
        source["metric_descriptors"].append(other_metric)
        source["plan"]["steps"][0]["metric_refs"].append(other_metric["binding_ref"])
        source["evidence_items"][1].update(
            metric_code=other_metric["code"], metric_name=other_metric["name"],
        )
    elif change == "both_dimensions":
        source["org_codes"].append("B")
        source["org_names"].append("乙行")
        source["evidence_items"][1].update(org_code="B", org_name="乙行")
    elif change == "missing_value":
        source["evidence_items"][0]["value"] = None
    else:
        source["metric_descriptors"][0]["value_encoding"] = None
    with pytest.raises(ApplicationError) as error:
        calculate_analysis_results(service, actor, request, "invalid")
    assert error.value.code == expected_code
    assert error.value.status_code == 422
    assert not saved


def test_same_key_same_input_replays_and_changed_input_conflicts():
    service, actor, request, _, saved = setup_comparison(unit="元", encoding=None, current="120", base="100")
    first = calculate_analysis_results(service, actor, request, "idempotent")
    assert calculate_analysis_results(service, actor, request, "idempotent") == first
    request.current_ref, request.base_ref = request.base_ref, request.current_ref
    with pytest.raises(ApplicationError) as error:
        calculate_analysis_results(service, actor, request, "idempotent")
    assert error.value.code == "CALCULATION_CONFLICT"
    assert len(saved) == 1


def test_report_rejects_missing_calculation_or_changed_source_value():
    service, actor, request, source, _ = setup_comparison()
    result = calculate_analysis_results(service, actor, request, "stored")
    reference = CalculationReference(**result["calculation_ref"])
    wrong = reference.model_copy(update={"calculation_id": "missing"})
    with pytest.raises(ApplicationError):
        attach_calculation_sources(service, actor, [source], [wrong])
    source["evidence_items"][0]["value"] = "999"
    with pytest.raises(ApplicationError):
        attach_calculation_sources(service, actor, [source], [reference])


def test_http_calculation_and_historical_report_share_verified_sources():
    service, actor, request, _, _ = setup_comparison(unit="元", encoding=None, current="120", base="100")
    app = FastAPI()
    app.include_router(router)
    app.dependency_overrides[get_analysis_service] = lambda: service
    app.dependency_overrides[require_actor] = lambda: actor
    with TestClient(app) as client:
        response = client.post("/api/v1/analysis/calculations", json=request.model_dump(mode="json"),
                               headers={"Idempotency-Key": "http-compare"})
        assert response.status_code == 200
        calculation = response.json()
        atom = calculation["evidence_items"][0]
        assert Decimal(atom["value"]) == Decimal("20")
        assert atom["display"] == "20.00元"
        rates = [item for item in calculation["evidence_items"] if item["name"] == "change_rate"]
        assert rates[0]["display"] == "20.00%"
        response = client.post("/api/v1/analysis/report", json={
            "run_refs": request.run_refs, "context_run_refs": request.run_refs,
            "focus_refs": [atom["ref"]], "calculation_refs": [calculation["calculation_ref"]],
            "summary": "两期差额为{{" + atom["ref"] + "}}。",
        })
        assert response.status_code == 200
        result = response.json()
        assert result["status"] == "succeeded"
        assert result["report"]["summary"] == f"两期差额为{atom['display']}。"
        assert atom["ref"] in result["report"]["body_evidence"][0]["evidence_refs"]


def test_same_date_cross_organization_comparison_uses_explicit_scope():
    service, actor, request, source, saved = setup_comparison(unit="元", encoding=None, current="120", base="100")
    source["org_codes"].append("B")
    source["org_names"].append("乙行")
    source["evidence_items"][1].update(org_code="B", org_name="乙行", date="2026-08-31")
    with service.execution.uow_factory() as uow:
        task = uow.tasks.get_owned_for_update("test-task", actor.user_id)
        artifact = task.state_json["result_artifact"]
        artifact["logical_dsl"]["orgs"] = ["A", "B"]
        artifact["result"]["facts"][1].update(org_code="B", org_name="乙行", date="2026-08-31")
    service.execution._authorize_query = lambda **_: (
        SimpleNamespace(orgs=["A", "B"]), [SimpleNamespace(code="M1", unit="元")], [],
    )
    result = calculate_analysis_results(service, actor, request, "peer")
    assert Decimal(result["evidence_items"][0]["value"]) == Decimal("20")
    assert next(iter(saved.values())).payload["result"]["scope_policy"] == "cross_org"


def test_revoked_source_permission_is_propagated_without_calculating():
    service, actor, request, _, saved = setup_comparison()
    def forbidden(*_):
        raise ApplicationError("ANALYSIS_FORBIDDEN", "无权", status_code=403)
    service.authorized_evidence = forbidden
    with pytest.raises(ApplicationError) as error:
        calculate_analysis_results(service, actor, request, "forbidden")
    assert error.value.status_code == 403
    assert not saved


def test_report_can_render_a_temporal_change_from_an_authorized_difference():
    service, actor, request, _, _ = setup_comparison(
        unit="元", encoding=None, current="97", base="100",
    )
    result = calculate_analysis_results(service, actor, request, "explicit-difference")
    atom = result["evidence_items"][0]
    body = "较前期{{" + atom["ref"] + "|change}}。"
    report = compose_analysis_report(service, actor, AnalysisReportRequest(
        run_refs=request.run_refs, summary=body, explicit_comparison_values=True,
        calculation_refs=[CalculationReference(**result["calculation_ref"])],
    ))
    assert report["report"]["summary"] == "较前期减少3.00元。"


def amount_fixture(*, denominator="30000", basis="当日数"):
    service, actor, comparison, source, saved = setup_comparison(
        unit="元", encoding=None, current="10000", base=denominator,
    )
    first = source["metric_descriptors"][0]
    first.update(value_basis=basis)
    second = {**first, "code": "M2", "name": "另一指标", "binding_ref": "test-second"}
    source["metric_descriptors"].append(second)
    source["plan"]["steps"][0].update(
        method="observe", comparisons=[], metric_refs=["test-binding", "test-second"],
    )
    source.update(org_codes=["A", "B"], org_names=["甲行", "乙行"])
    # 此处构造不同金额的历史事实，不能沿用模板金额的正文展示。
    template = {k: v for k, v in source["evidence_items"][0].items() if k != "report_display"}
    facts = []
    for index, (value, metric, org, name) in enumerate([
        ("10000", first, "A", "甲行"), (denominator, second, "A", "甲行"),
        ("90000", second, "B", "乙行"), ("40000", first, "B", "乙行"),
    ]):
        facts.append({
            **template, "org_code": org, "org_name": name, "metric_code": metric["code"],
            "metric_name": metric["name"], "value": value, "display": f"{value}.00元",
            "fact_id": f"fact:test-task:{index}:metric_value", "ref": f"test-run.f{index + 1}",
        })
    source["evidence_items"] = facts
    source["rows"] = [
        {**source["rows"][0], **{k: f[k] for k in (
            "metric_code", "metric_name", "org_code", "org_name",
        )}, "metric_value": f["display"]} for f in facts
    ]
    with service.execution.uow_factory() as uow:
        artifact = uow.tasks.get_owned_for_update("test-task", actor.user_id).state_json[
            "result_artifact"
        ]
        artifact["logical_dsl"]["orgs"] = ["A", "B"]
        artifact["result"]["facts"] = [{**f, "task_id": "test-task"} for f in facts]
    catalog = {item["binding_ref"]: item for item in source["metric_descriptors"]}
    items = {item["code"]: SimpleNamespace(**item) for item in catalog.values()}
    service.semantics = lambda actor, **scope: SimpleNamespace(
        resolve=catalog.__getitem__, items=items,
    )
    service.execution._authorize_query = lambda **_: (
        SimpleNamespace(orgs=["A", "B"]), list(items.values()), [],
    )
    data = comparison.model_dump(exclude={"current_ref", "base_ref"})
    data["bindings"] = {key: fact["ref"] for key, fact in zip("abcd", facts, strict=True)}
    data["formulas"] = [
        {"expression": "a/b", "display": "percent"},
        {"expression": "c*a/b"},
        {"expression": "d-c*a/b"},
    ]
    return service, actor, data, source, saved


def test_independent_amount_formulas_keep_separate_bases_on_save_replay_and_attach():
    service, actor, data, source, saved = amount_fixture(basis="较同期")
    source["metric_descriptors"][1]["value_basis"] = "较上月"
    data["formulas"] = [{"expression": "a+d"}, {"expression": "sum(b,c)"}]
    request = AnalysisCalculationRequest.model_validate(data)
    result = calculate_analysis_results(service, actor, request, "separate")
    assert result == calculate_analysis_results(service, actor, request, "separate")
    assert len(saved) == 1
    items = result["evidence_items"]
    assert [(item["display"], item["input_refs"]) for item in items] == [
        ("5万元", ["test-run.f1", "test-run.f4"]),
        ("12万元", ["test-run.f2", "test-run.f3"]),
    ]
    reference = CalculationReference(**result["calculation_ref"])
    attached = attach_calculation_sources(service, actor, [source], [reference])
    assert attached[0]["evidence_items"][-2:] == items


def test_saved_formula_rechecks_current_bases_on_replay_and_attach():
    service, actor, data, source, saved = amount_fixture()
    request = AnalysisCalculationRequest.model_validate(data)
    result = calculate_analysis_results(service, actor, request, "recheck")
    reference = CalculationReference(**result["calculation_ref"])
    source["metric_descriptors"][1]["value_basis"] = "较同期"
    with pytest.raises(ApplicationError):
        attach_calculation_sources(service, actor, [source], [reference])
    with pytest.raises(ApplicationError):
        calculate_analysis_results(service, actor, request, "recheck")
    assert len(saved) == 1


def test_formula_uses_unrounded_amounts_and_attaches_only_relevant_fact_refs():
    service, actor, data, source, saved = amount_fixture()
    source["evidence_items"][0]["report_display"] = "1万元"
    request = AnalysisCalculationRequest.model_validate(data)
    result = calculate_analysis_results(service, actor, request, "amounts")
    assert result["inputs"]["a"]["display"] == "1万元"
    assert result["inputs"]["a"]["value"] == "10000"
    assert result["inputs"]["b"]["display"] == "30000.00元"
    assert result == calculate_analysis_results(service, actor, request, "amounts")
    assert len(saved) == 1
    ratio, estimate, difference = result["evidence_items"]
    assert [item["display"] for item in result["evidence_items"]] == ["33.33%", "3万元", "1万元"]
    assert ratio["input_refs"] == ["test-run.f1", "test-run.f2"]
    assert estimate["input_refs"] == ["test-run.f1", "test-run.f2", "test-run.f3"]
    assert not estimate.get("metric_code") and not estimate.get("org_code")
    assert difference["formula"] == "d-c*a/b"
    assert Decimal(difference["value"]) == 10000
    reference = CalculationReference(**result["calculation_ref"])
    report = compose_analysis_report(service, actor, AnalysisReportRequest(
        run_refs=request.run_refs, context_run_refs=request.run_refs,
        focus_refs=[difference["ref"]], calculation_refs=[reference],
        summary="按甲行比例测算，乙行实际值与测算值的差额为{{" + difference["ref"] + "}}。",
    ))
    assert report["report"]["summary"].endswith("差额为1万元。")
    assert set(data["bindings"].values()) <= {item["ref"] for item in report["evidence_items"]}
    source["evidence_items"][2]["value"] = "90001"
    with pytest.raises(ApplicationError):
        attach_calculation_sources(service, actor, [source], [reference])


@pytest.mark.parametrize(("component", "is_zero"), [("30000", True), ("30000.0001", False)])
def test_formula_distinguishes_exact_balance_from_sub_cent_difference(component, is_zero):
    service, actor, data, _, _ = amount_fixture(denominator=component)
    del data["bindings"]["c"]
    data["formulas"] = [{"expression": "a+b"}, {"expression": "d-(a+b)"}]
    result = calculate_analysis_results(
        service, actor, AnalysisCalculationRequest.model_validate(data), "reconcile",
    )
    subtotal, residual = result["evidence_items"]
    assert subtotal["is_zero"] is False
    assert residual["is_zero"] is is_zero
    if not is_zero:
        assert "负值" in residual["display"] and "小于" in residual["display"]


def test_amount_formula_can_display_absolute_value_without_inventing_a_trend():
    service, actor, data, _, _ = amount_fixture()
    data["formulas"][-1]["expression"] = "c*a/b-d"
    request = AnalysisCalculationRequest.model_validate(data)
    result = calculate_analysis_results(service, actor, request, "negative-estimate")
    ratio, _, difference = result["evidence_items"]
    assert difference["display"] == "-1万元"
    ref = difference["ref"]
    report_request = AnalysisReportRequest(
        run_refs=request.run_refs, explicit_comparison_values=True,
        calculation_refs=[CalculationReference(**result["calculation_ref"])],
        summary="测算差额{{" + ref + "|signed}}，差额绝对值{{" + ref + "|magnitude}}。",
    )
    report = compose_analysis_report(service, actor, report_request)
    assert report["report"]["summary"] == "测算差额-1万元，差额绝对值1万元。"
    assert not report["report"]["presentation"].get("changes")
    for unsupported in (ref + "|change", ref + "|direction", ratio["ref"] + "|magnitude"):
        report_request.summary = "{{" + unsupported + "}}"
        with pytest.raises(ApplicationError):
            compose_analysis_report(service, actor, report_request)


def test_formula_negative_amounts_keep_sign_and_absolute_denominator_is_explicit():
    service, actor, data, _, _ = amount_fixture(denominator="-20000", basis="较上月")
    data["formulas"] = [
        {"expression": "a/abs(b)", "display": "percent"},
        {"expression": "sum(b,d)-c"},
    ]
    result = calculate_analysis_results(
        service, actor, AnalysisCalculationRequest.model_validate(data), "signed",
    )
    assert [item["display"] for item in result["evidence_items"]] == ["50%", "-7万元"]


def test_formula_across_authorized_runs_requires_all_sources_during_report():
    service, actor, data, original, _ = amount_fixture()
    sources = {}
    for code, name in (("A", "甲行"), ("B", "乙行")):
        source = deepcopy(original)
        source.update(run_ref=f"analysis:{code}", org_codes=[code], org_names=[name])
        for field in ("rows", "evidence_items"):
            source[field] = [item for item in source[field] if item["org_code"] == code]
        sources[source["run_ref"]] = source
    service.authorized_evidence = lambda actor, ref: deepcopy(sources[ref])
    data["run_refs"] = list(sources)
    data["formulas"].append({"expression": "d/c", "display": "percent"})
    calculation = calculate_analysis_results(
        service, actor, AnalysisCalculationRequest.model_validate(data), "across-runs",
    )
    ref = CalculationReference(**calculation["calculation_ref"])
    with pytest.raises(ApplicationError):
        attach_calculation_sources(service, actor, [sources["analysis:B"]], [ref])
    ratio = calculation["evidence_items"][-1]
    report = compose_analysis_report(service, actor, AnalysisReportRequest(
        run_refs=list(sources), context_run_refs=list(sources), calculation_refs=[ref],
        focus_refs=[ratio["ref"]], summary="乙行按指定口径测算为{{" + ratio["ref"] + "}}。",
    ))
    assert report["report"]["summary"] == "乙行按指定口径测算为44.44%。"
    assert {
        item["org_code"] for item in report["evidence_items"] if item["type"] == "fact"
    } == {"B"}


def test_formula_fallback_does_not_infer_comparison_direction_from_variable_names():
    service, actor, data, source, _ = amount_fixture()
    data["bindings"] = {"current": "test-run.f4", "base": "test-run.f2"}
    data["formulas"] = [{"expression": "current-base"}]
    result = calculate_analysis_results(
        service, actor, AnalysisCalculationRequest.model_validate(data), "variable-names",
    )
    sources = attach_calculation_sources(
        service, actor, [source], [CalculationReference(**result["calculation_ref"])],
    )
    ref = result["evidence_items"][0]["ref"]
    text = next(
        item["text"] for item in fact_narrative(sources)["paragraphs"]
        if ref in item["evidence_refs"]
    )
    assert "测算" in text and "相对" not in text


@pytest.mark.parametrize("change", [
    "negative", "zero", "constant", "power", "unused", "unit", "raw", "basis",
    "date", "source", "forged", "invalid_result", "display", "derived", "denied",
])
def test_invalid_formulas_do_not_persist_calculations(change):
    service, actor, data, source, saved = amount_fixture(
        denominator={"negative": "-1", "zero": "0"}.get(change, "30000"),
    )
    second = source["metric_descriptors"][1]
    if change == "constant":
        data["formulas"][1]["expression"] = "c*a/b*1"
    elif change == "power":
        data["formulas"][1]["expression"] = "c**a"
    elif change == "unused":
        data["formulas"].pop()
    elif change == "unit":
        second["unit"] = "万元"
        for item in source["evidence_items"][1:3]:
            item["unit"] = "万元"
    elif change == "raw":
        second["value_policy"] = "source_raw_v1"
        for item in source["evidence_items"][1:3]:
            item["value_policy"] = "source_raw_v1"
    elif change == "basis":
        second["value_basis"] = "较同期"
        data["formulas"] = [{"expression": "a+d"}, {"expression": "sum(b,c)-d"}]
    elif change == "date":
        source["actual_dates"].append("2026-07-31")
        source["evidence_items"][1]["date"] = "2026-07-31"
    elif change == "source":
        data["conversation_id"] = "other"
    elif change == "forged":
        data["bindings"]["a"] = "not-a-fact"
    elif change == "invalid_result":
        data["formulas"][1]["expression"] = "c*a"
    elif change == "display":
        data["formulas"][1]["display"] = "percent"
    elif change == "derived":
        source["evidence_items"][1]["type"] = "calculation"
    elif change == "denied":
        service.execution._authorize_query = lambda **_: (SimpleNamespace(orgs=["A"]), [], [])
    request = AnalysisCalculationRequest.model_validate(data)
    with pytest.raises(ApplicationError):
        calculate_analysis_results(service, actor, request, "invalid")
    assert not saved


def test_calculation_payload_requires_one_complete_mode():
    _, _, data, _, _ = amount_fixture()
    for invalid in (
        {**data, "current_ref": "x", "base_ref": "y"},
        {**data, "bindings": {}},
        {**data, "bindings": {"a": "single"}},
        {**data, "bindings": {f"a{n}": str(n) for n in range(21)}},
        {**data, "formulas": []},
        {**data, "formulas": [{"expression": "a" * 513}]},
        {**data, "formulas": [{"expression": "a"}] * 11},
        {k: v for k, v in data.items() if k != "bindings"},
    ):
        with pytest.raises(ValidationError):
            AnalysisCalculationRequest.model_validate(invalid)
