"""隔离查询与存储边界，验证结果比较、原始计算回执及报告引用的衔接。"""

from copy import deepcopy
from decimal import Decimal
from types import SimpleNamespace

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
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
    # 正式比较回执已经包含两个操作数，正文无需重新在每一段手写这两个数值。
    change = result["evidence_items"][0]["ref"]
    claim = "可以围绕这笔差额进一步核对两家机构的业务构成。"
    answer = compose_analysis_report(service, actor, AnalysisReportRequest(
        run_refs=request.run_refs, summary="两家余额的差额为{{" + change + "}}。",
        calculation_refs=[CalculationReference(**result["calculation_ref"])],
        interpretations=[{"text": claim, "evidence_refs": [change]}],
        explicit_comparison_values=True,
    ))
    assert answer["report"]["summary"].startswith(claim)
    assert "invalid_interpretations" not in answer
    assert answer["report"]["body_evidence"][0]["evidence_refs"] == [change]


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
    assert atom["display"] == "-3.00元"
    assert Decimal(atom["value"]) == -3
    assert report["report"]["summary"] == "较前期减少小于0.01万元。"
    assert atom["ref"] in report["report"]["body_evidence"][0]["evidence_refs"]

    note = "对比期内变动很小，建议按原单位复核。"
    with_note = compose_analysis_report(
        service,
        actor,
        AnalysisReportRequest(
            run_refs=request.run_refs,
            summary=body,
            explicit_comparison_values=True,
            calculation_refs=[CalculationReference(**result["calculation_ref"])],
            interpretations=[
                {"text": note, "evidence_refs": [atom["ref"]]},
                {
                    "text": "未选中的增幅不应进入解读。",
                    "evidence_refs": [result["evidence_items"][1]["ref"]],
                },
            ],
        ),
    )
    assert with_note["report"]["summary"].startswith(note)
    assert "未选中" not in with_note["report"]["summary"]
    assert with_note["invalid_interpretations"] == [2]


def amount_inputs(current="120.001"):
    service, actor, request, source, saved = setup_comparison(
        unit="元",
        encoding=None,
        current=current,
        base="100",
    )
    with service.execution.uow_factory() as uow:
        task = uow.tasks.get_owned_for_update("test-task", actor.user_id)
        facts = task.state_json["result_artifact"]["result"]["facts"]
    atoms = source["evidence_items"]
    atoms.append(
        {
            **atoms[1],
            "ref": "check.f3",
            "value": "20",
            "display": "20.00元",
            "fact_id": "fact:test-task:2:metric_value",
        }
    )
    facts.append({**facts[1], "value": "20", "fact_id": atoms[-1]["fact_id"]})
    for i in (1, 2):
        metric = {
            **source["metric_descriptors"][0],
            "code": f"M{i + 1}",
            "name": f"金额{i + 1}",
            "binding_ref": f"b{i + 1}",
        }
        source["metric_descriptors"].append(metric)
        source["plan"]["steps"][0]["metric_refs"].append(metric["binding_ref"])
        for fact in (atoms[i], facts[i]):
            fact.update(
                metric_code=metric["code"], metric_name=metric["name"], date=atoms[0]["date"]
            )
    catalog = {m["binding_ref"]: m for m in source["metric_descriptors"]}
    service.semantics = lambda actor, **_: SimpleNamespace(
        resolve=catalog.__getitem__,
        items={m["code"]: SimpleNamespace(name=m["name"]) for m in catalog.values()},
    )
    service.execution._authorize_query = lambda **_: (
        SimpleNamespace(orgs=["A"]),
        [SimpleNamespace(code=m["code"], unit="元") for m in catalog.values()],
        [],
    )
    return service, actor, request, source, saved


@pytest.mark.parametrize(
    "operation,expected",
    [
        ("amount_difference", "20.001"),
        ("amount_ratio", "1.20001"),
        ("reconcile", "0.001"),
    ],
)
def test_cross_metric_amount_uses_authorized_inputs_and_unrounded_decimal(operation, expected):
    service, actor, request, source, saved = amount_inputs()
    request.operation = operation
    if operation == "reconcile":
        request.check_ref = "check.f3"
    receipt = calculate_analysis_results(service, actor, request, "first")
    (atom,) = receipt["evidence_items"]
    assert Decimal(atom["value"]) == Decimal(expected)
    assert atom["name"] == operation and atom["value_policy"] == "derived_v1"
    assert len(atom["input_refs"]) == (3 if request.check_ref else 2)
    assert not atom.get("metric_code")
    reference = CalculationReference(**receipt["calculation_ref"])
    report = compose_analysis_report(
        service,
        actor,
        AnalysisReportRequest(
            run_refs=request.run_refs,
            calculation_refs=[reference],
            explicit_comparison_values=True,
            summary="测算结果为{{" + atom["ref"] + "}}。",
        ),
    )
    assert set(atom["input_refs"]) <= set(report["report"]["body_evidence"][0]["evidence_refs"])
    assert len(saved) == 1
    source["evidence_items"][len(atom["input_refs"]) - 1]["value"] = "99"
    with pytest.raises(ApplicationError, match="不一致"):
        attach_calculation_sources(service, actor, [source], [reference])


@pytest.mark.parametrize("problem", ["day", "unit", "basis", "zero", "missing", "duplicate", "raw"])
def test_incompatible_amounts_rejected_before_persistence(problem):
    service, actor, request, source, saved = amount_inputs()
    request.operation = "amount_ratio"
    other = source["evidence_items"][1]
    metric = source["metric_descriptors"][1]
    if problem == "day":
        other["date"] = "2026-07-31"
    elif problem == "unit":
        other["unit"] = metric["unit"] = "万元"
    elif problem == "basis":
        metric["value_basis"] = "较同期"
    elif problem == "raw":
        other["value_policy"] = metric["value_policy"] = "source_raw_v1"
    elif problem == "zero":
        other["value"] = "0"
    elif problem == "duplicate":
        request.current_ref = request.base_ref
    else:
        request.operation = "reconcile"
    with pytest.raises(ApplicationError):
        calculate_analysis_results(service, actor, request, "bad")
    assert not saved


@pytest.mark.parametrize("negative", [True, False])
def test_signed_reconciliation_is_delivered_even_when_draft_only_mentions_inputs(negative):
    service, actor, request, source, saved = amount_inputs("119.999" if negative else "120.001")
    request.operation = "reconcile"
    request.check_ref = "check.f3"
    receipt = calculate_analysis_results(service, actor, request, "first")
    atom, = receipt["evidence_items"]
    summary = "、".join("{{" + ref + "}}" for ref in atom["input_refs"])
    answer = compose_analysis_report(service, actor, AnalysisReportRequest(
        run_refs=request.run_refs,
        calculation_refs=[CalculationReference(**receipt["calculation_ref"])],
        explicit_comparison_values=True, summary=summary,
        interpretations=[{
            "text": "仍有差额，建议复核统计口径。", "evidence_refs": [atom["ref"]],
        }],
    ))
    assert answer["report"]["summary"].startswith("仍有差额，建议复核统计口径。")
    assert len(saved) == 1
    assert "原值差额" in answer["public_answer"] and "非零" in answer["public_answer"]
    assert ("负值" in answer["public_answer"]) == negative
    assert atom["ref"] in answer["report"]["body_evidence"][-1]["evidence_refs"]


def test_reconciled_amount_is_not_returned_when_authorized_snapshot_disagrees():
    service, actor, request, source, _ = amount_inputs()
    request.operation = "reconcile"
    request.check_ref = "check.f3"
    source["evidence_items"][2]["value"] = "21"
    with pytest.raises(ApplicationError, match="不一致"):
        calculate_analysis_results(service, actor, request, "changed")


def test_reporting_keeps_latest_for_each_scope_beyond_preview_limit():
    from ask_metric.application.analysis_report import _latest_observations

    _, _, _, source, _ = setup_comparison()
    current, older = source["evidence_items"]
    source["evidence_items"] = [
        {**fact, "org_code": org, "org_name": org, "ref": f"{org}.{fact['ref']}"}
        for org in ("A", "B", "C", "D")
        for fact in (current, older)
    ]
    metrics = {metric["code"]: metric for metric in source["metric_descriptors"]}
    selected = _latest_observations([source], metrics, set(), {})
    assert {item["org_code"] for item in selected} == {"A", "B", "C", "D"}
    assert [item["date"] for item in selected] == [current["date"]] * 4


@pytest.mark.parametrize("operation,expected", [
    ("compare", "20.00元"), ("amount_difference", "20.00元"), ("reconcile", "小于0.01元"),
])
def test_confirmed_amount_calculations_accept_explicit_units_without_changing_receipts(
    operation, expected,
):
    if operation == "compare":
        service, actor, request, source, _ = setup_comparison(
            unit="元", encoding=None, current="120.001", base="100",
        )
    else:
        service, actor, request, source, _ = amount_inputs()
        request.operation = operation
        if operation == "reconcile":
            request.check_ref = "check.f3"
    source["execution_mode"] = "inquiry"
    receipt = calculate_analysis_results(service, actor, request, "explicit")
    atom = receipt["evidence_items"][0]
    for preview in (True, False):
        result = compose_analysis_report(service, actor, AnalysisReportRequest(
            run_refs=request.run_refs,
            calculation_refs=[CalculationReference(**receipt["calculation_ref"])],
            preview=preview, explicit_comparison_values=True,
            value_formats=[{"ref": atom["ref"], "kind": "money", "unit": "元"}],
            summary="差额为{{" + atom["ref"] + "}}。",
        ))
        text = result["preview_text"] if preview else result["report"]["summary"]
        assert text == "差额为" + expected + "。"
        amount = result["value_presentations"][atom["ref"]]["value"]
        assert Decimal(amount) == Decimal(atom["value"])
        if not preview:
            assert atom in result["evidence_items"]
            refs = result["report"]["body_evidence"][0]["evidence_refs"]
            assert set(atom["input_refs"]) <= set(refs)


def test_amount_report_uses_exact_difference_before_display_scaling():
    service, actor, request, source, _ = amount_inputs()
    source["execution_mode"] = "inquiry"
    request.operation = "amount_difference"
    with service.execution.uow_factory() as uow:
        task = uow.tasks.get_owned_for_update("test-task", actor.user_id)
        facts = task.state_json["result_artifact"]["result"]["facts"]
        facts[0]["value"] = source["evidence_items"][0]["value"] = "123456889.50"
    receipt = calculate_analysis_results(service, actor, request, "large")
    (atom,) = receipt["evidence_items"]
    assert atom["display"] == "12,345.68万元"
    for preview in (True, False):
        report = compose_analysis_report(
            service,
            actor,
            AnalysisReportRequest(
                run_refs=request.run_refs,
                calculation_refs=[CalculationReference(**receipt["calculation_ref"])],
                explicit_comparison_values=True,
                preview=preview,
                summary="两项金额相差{{" + atom["ref"] + "}}。",
            ),
        )
        text = report["preview_text"] if preview else report["report"]["summary"]
        assert "12,345.68万元" in text


@pytest.mark.parametrize("operation", ["reconcile", "amount_ratio"])
@pytest.mark.parametrize("with_input", [False, True])
def test_calculation_citation_cannot_change_operation_or_hide_nonzero_gap(operation, with_input):
    service, actor, request, _, _ = amount_inputs()
    request.operation = operation
    if operation == "reconcile":
        request.check_ref = "check.f3"
    receipt = calculate_analysis_results(service, actor, request, "first")
    atom, = receipt["evidence_items"]
    ref = "{{" + atom["ref"] + "}}"
    draft = (
        "对账差额为" + ref + "，原值完全对平。" if operation == "reconcile"
        else "经营增幅为" + ref + "，明显下降。"
    )
    if with_input:
        draft = "原值{{" + atom["input_refs"][0] + "}}，" + draft
    note = "可以进一步复核来源。"
    answer = compose_analysis_report(service, actor, AnalysisReportRequest(
        run_refs=request.run_refs,
        calculation_refs=[CalculationReference(**receipt["calculation_ref"])],
        explicit_comparison_values=True, summary=draft,
        interpretations=[{"text": note, "evidence_refs": [atom["ref"]]}],
    ))
    text = answer["report"]["summary"]
    assert note in text and "完全对平" not in text and "增幅" not in text and "明显下降" not in text
    assert ("原值差额非零" if operation == "reconcile" else "÷") in text
    if with_input:
        assert "0.01万元" in text
        assert atom["input_refs"][0] in answer["report"]["body_evidence"][-1]["evidence_refs"]


@pytest.mark.parametrize("sep", ["。", "；", "。\n\n"])
@pytest.mark.parametrize("op", ["amount_ratio", "reconcile"])
def test_calculation_semantics_survive_a_sentence_boundary(sep, op):
    service, actor, req, _, _ = amount_inputs()
    req.operation = op
    if op == "reconcile":
        req.check_ref = "check.f3"
    receipt = calculate_analysis_results(service, actor, req, "first")
    atom, = receipt["evidence_items"]
    ref = "{{" + atom["ref"] + "}}"
    label, false_claim = (("差额为", "原值完全对平") if op == "reconcile"
                          else ("比值为", "由此可见，同比增幅明显"))
    answer = compose_analysis_report(service, actor, AnalysisReportRequest(
        run_refs=req.run_refs,
        calculation_refs=[CalculationReference(**receipt["calculation_ref"])],
        explicit_comparison_values=True,
        summary=label + ref + sep + false_claim + "。",
        interpretations=[{"text": "可先核查客户结构。", "evidence_refs": [atom["ref"]]}],
    ))
    text = answer["report"]["summary"]
    assert false_claim not in text and "可先核查客户结构" in text
    assert ("非零" if op == "reconcile" else "÷") in text
    assert answer["narrative_repaired"]


@pytest.mark.parametrize("current, status", [("120", "为零"), ("119.999", "非零")])
def test_reconciliation_comment_stops_at_an_independent_cited_statement(current, status):
    service, actor, request, _, _ = amount_inputs(current)
    request.operation, request.check_ref = "reconcile", "check.f3"
    receipt = calculate_analysis_results(service, actor, request, "first")
    atom, = receipt["evidence_items"]
    result = "{{" + atom["ref"] + "}}"
    original = "{{" + atom["input_refs"][0] + "}}"
    draft = (
        "差额为" + result + "。\n\n由此断定存在人为操作。"
        "\n\n另取原值" + original + "。"
    )
    report_request = AnalysisReportRequest(
        run_refs=request.run_refs,
        calculation_refs=[CalculationReference(**receipt["calculation_ref"])],
        explicit_comparison_values=True, summary=draft,
        interpretations=[{"text": note, "evidence_refs": [atom["ref"]]}
                         for note in ("核对原始报表。", "复核业务明细。")],
    )
    answer = compose_analysis_report(service, actor, report_request)
    text = answer["report"]["summary"]
    assert "原值差额" + status in text and "人为操作" not in text
    assert "核对原始报表。" in text and "复核业务明细。" in text
    assert "另取原值" in text
    assert atom["input_refs"][0] in answer["report"]["body_evidence"][-1]["evidence_refs"]
    preview = compose_analysis_report(
        service, actor, report_request.model_copy(update={"preview": True})
    )
    assert preview["requires_full_summary"]
    assert text.endswith(preview["preview_text"]) and "人为操作" not in preview["preview_text"]


@pytest.mark.parametrize("citation", ["input", "result"])
def test_reusing_a_calculation_citation_cannot_change_its_result(citation):
    service, actor, request, _, _ = amount_inputs()
    request.operation, request.check_ref = "reconcile", "check.f3"
    receipt = calculate_analysis_results(service, actor, request, "first")
    atom, = receipt["evidence_items"]
    ref = atom["ref"] if citation == "result" else atom["input_refs"][0]
    draft = "差额为{{" + atom["ref"] + "}}。两边已完全对平{{" + ref + "|cite}}。"
    answer = compose_analysis_report(service, actor, AnalysisReportRequest(
        run_refs=request.run_refs,
        calculation_refs=[CalculationReference(**receipt["calculation_ref"])],
        explicit_comparison_values=True, summary=draft,
        interpretations=[{"text": "核对原始报表。", "evidence_refs": [atom["ref"]]}],
    ))
    text = answer["report"]["summary"]
    assert text.count("原值差额非零") == 1 and "完全对平" not in text
    assert "核对原始报表。" in text


def test_reconciliation_keeps_independent_detailed_review_and_question():
    service, actor, req, _, _ = amount_inputs()
    req.operation, req.check_ref = "reconcile", "check.f3"
    receipt = calculate_analysis_results(service, actor, req, "calculation")
    atom, = receipt["evidence_items"]
    review = "建议核对到期客户明细。请核查贷款发放记录。差异集中在哪些业务条线？"
    answer = compose_analysis_report(service, actor, AnalysisReportRequest(
        run_refs=req.run_refs,
        calculation_refs=[CalculationReference(**receipt["calculation_ref"])],
        explicit_comparison_values=True,
        summary="差额为{{" + atom["ref"] + "}}。原值完全对平。",
        interpretations=[{"text": review, "evidence_refs": [atom["ref"]]}],
    ))
    assert review in answer["report"]["summary"]
    assert "完全对平" not in answer["report"]["summary"]


def test_model_explanation_may_reference_a_reverified_reconciliation_but_not_add_values():
    service, actor, req, _, _ = amount_inputs()
    req.operation, req.check_ref = "reconcile", "check.f3"
    receipt = calculate_analysis_results(service, actor, req, "calculation")
    atom, = receipt["evidence_items"]
    review = "先核查统计范围是否一致，再检查各来源的入账时点。"
    request = AnalysisReportRequest(
        run_refs=req.run_refs,
        calculation_refs=[CalculationReference(**receipt["calculation_ref"])],
        presentation={"profile": "diagnostic"}, explicit_comparison_values=True,
        summary="核对差额为{{" + atom["ref"] + "}}。",
        interpretations=[
            {"text": review, "evidence_refs": [atom["ref"]]},
            {"text": "误差是100万。", "evidence_refs": [atom["ref"]]},
        ],
    )
    text = compose_analysis_report(service, actor, request)["report"]["summary"]
    assert review in text and "100万" not in text and "非零" in text

@pytest.mark.parametrize("complete", [True, False])
def test_comparison_in_note_reuses_only_the_original_values_visible_in_the_table(complete):
    service, actor, request, source, _ = setup_comparison(
        unit="元", encoding=None, current="120", base="100",
    )
    receipt = calculate_analysis_results(service, actor, request, "table-difference")
    delta = next(item for item in receipt["evidence_items"] if item["name"] == "difference")
    refs = delta["input_refs"]
    body = "|期末|期初|\n|---|---|\n|{{" + refs[0] + "}}|{{" + refs[1] + "}}|"
    result = compose_analysis_report(service, actor, AnalysisReportRequest(
        run_refs=request.run_refs,
        calculation_refs=[CalculationReference(**receipt["calculation_ref"])],
        explicit_comparison_values=True,
        summary=body if complete else "期末{{" + refs[0] + "}}。",
        interpretations=[{
            "text": "两期相差{{" + delta["ref"] + "}}。", "evidence_refs": [delta["ref"]],
        }],
    ))
    if complete:
        # 两个原值在问数表格中都显示为 0.01 万元，不能按已舍入的值判为相等。
        assert result["report"]["summary"].startswith("两期相差小于0.01万元。")
        assert result["report"]["body_evidence"][0]["evidence_refs"] == [delta["ref"]]
    else:
        assert "两期相差" not in result["report"]["summary"]
        assert result["interpretation_issues"] == {"1": "reference"}
