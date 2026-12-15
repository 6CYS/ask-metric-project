"""隔离存储与查询边界，运行真实分析取值比较、Decimal 计算和证据生成。"""

from contextlib import nullcontext
from datetime import date
from decimal import Decimal, localcontext
from types import SimpleNamespace
from unittest.mock import Mock

import pytest
from test_analysis_report_claims import observation, report

from ask_metric.application.analysis_execution import AnalysisRequest, GeneralAnalysisService
from ask_metric.application.calculation_service import CalculationApplicationService
from ask_metric.core.errors import ApplicationError
from ask_metric.domain.calculation import CalculationRequest
from ask_metric.domain.semantics import MetricCatalogItem


def comparison_fixture(current_value, base_value, *, unit="%", encoding="ratio",
                       policy="catalog_units_v1"):
    actor = SimpleNamespace(user_id="test-owner", subject="test-owner")
    catalog = MetricCatalogItem(code="M1", name="隔离测试指标", unit=unit, value_policy=policy)
    metric = {**catalog.model_dump(), "binding_ref": "test-binding", "value_encoding": encoding,
              "metadata_version": "test-version", "limitations": []}
    facts = [{"fact_id": f"fact:test-task:{index}:metric_value", "task_id": "test-task",
              "field": "metric_value", "value": value, "unit": unit, "value_encoding": encoding, "metric_code": "M1",
              "metric_name": catalog.name, "org_code": "A", "org_name": "甲行",
              "date": day, "role": role, "binding_ref": "test-binding", "value_policy": policy}
             for index, (value, day, role) in enumerate([
                 (current_value, "2026-08-31", "current"), (base_value, "2026-07-31", "base")])]
    task = SimpleNamespace(id="test-task", conversation_id="test-conversation", status="SUCCEEDED",
                           expires_at=None, state_json={
        "channel_context": {"calculation_context": {"scope_id": "test-turn", "user_question": "比较变化"}},
        "result_artifact": {"logical_dsl": {"orgs": ["A"]}, "result": {
            "status": "succeeded", "facts": facts, "truncated": False}},
    })
    saved = {}
    uow = SimpleNamespace(
        conversations=SimpleNamespace(get_owned_for_update=lambda *_: SimpleNamespace(id=task.conversation_id)),
        tasks=SimpleNamespace(get_owned_for_update=lambda *_: task),
        messages=SimpleNamespace(get=lambda key, _: saved.get(key), add=lambda message: saved.update({message.id: message})),
        commit=Mock(),
    )
    execution = SimpleNamespace(uow_factory=lambda: nullcontext(uow),
                                _authorize_query=lambda **_: (SimpleNamespace(orgs=["A"]), [catalog], []))
    calculator = CalculationApplicationService(execution)
    service = GeneralAnalysisService(None, execution, calculator, secret="isolated")
    payload = AnalysisRequest.model_validate({
        "conversation_id": task.conversation_id, "execution_mode": "inquiry", "org_codes": ["A"],
        "calculation_context": {"scope_id": "test-turn", "user_question": "比较变化"},
        "plan": {"objective": "比较变化", "scope_notice": "甲行",
                 "requirements": [{"id": "q1", "question": "比较变化"}],
                 "steps": [{"id": "s1", "method": "compare", "metric_refs": ["test-binding"],
                            "answers": ["q1"], "comparisons": ["mom"], "rationale": "核对取值差额"}]},
    })
    context = {"payload": payload, "actor": actor, "run_id": "analysis:test-run",
               "bindings": {"test-binding": metric}, "org_codes": ["A"], "org_names": {"A": "甲行"},
               "today": date(2026, 10, 26), "semantics": SimpleNamespace(comparison_candidates=lambda _: []),
               "state": {"query_count": 1, "completed_steps": {}}}
    return service, context, metric, facts, saved


@pytest.mark.parametrize("encoding,current,base,expected,display", [
    ("ratio", "0.035", "0.01", "0.025", "2.50个百分点"),
    ("percent", "3.5", "1", "2.5", "2.50个百分点"),
    ("ratio", "-0.01", "0.01", "-0.02", "-2.00个百分点"),
    ("percent", "0", "0", "0", "0.00个百分点"),
    ("ratio", "0.1234567890123456789012345678901234567890", "0.1",
     "0.0234567890123456789012345678901234567890", "2.35个百分点"),
])
def test_percentage_difference_uses_real_calculator_and_keeps_catalog_precision(
    encoding, current, base, expected, display,
):
    service, context, metric, facts, saved = comparison_fixture(current, base, encoding=encoding)
    result = service._calculate(context, metric, facts[0], facts[1], "mom")
    context["state"]["completed_steps"]["s1"] = {
        "step_id": "s1", "answers": ["q1"], "facts": facts, "calculations": [result],
        "observations": [], "tasks": [{"task_id": "test-task"}], "gaps": [],
    }
    evidence = service._finish(context)
    atom = next(item for item in evidence["evidence_items"] if item["type"] == "calculation")
    assert Decimal(atom["value"]) == Decimal(expected)
    assert atom["display"] == display
    assert atom["unit"] == "%"
    assert atom["input_fact_refs"] == [fact["fact_id"] for fact in facts]
    receipt = next(iter(saved.values())).payload["result"]
    assert receipt["results"][0]["expression"] == "current-base"
    # 计算回执保留计算器归一值，证据展示按目录的原单位还原，不能修改存储的原始事实。
    with localcontext() as precision:
        precision.prec = 60
        assert Decimal(receipt["results"][0]["value"]) * (100 if encoding == "percent" else 1) == Decimal(expected)
    assert receipt["inputs"]["current"]["value"] == current
    answer = report("两期取值差额为{{" + atom["ref"] + "}}。", source=evidence)
    assert answer["status"] == "succeeded"
    assert answer["report"]["summary"] == f"两期取值差额为{display}。"


def test_unapproved_percentage_encoding_still_has_no_computable_result():
    service, context, metric, facts, saved = comparison_fixture("0.035", "0.01", encoding=None)
    assert service._calculate(context, metric, facts[0], facts[1], "mom") is None
    assert not saved


def test_model_cannot_inline_conversion_or_business_constants():
    service, context, _, facts, _ = comparison_fixture("3.5", "1", encoding="percent")
    request = CalculationRequest(
        conversation_id=context["payload"].conversation_id, scope_id="test-turn", scope_policy="cross_date",
        expressions=[{"name": "forged", "label": "未绑定常量", "expression": "(current-base)*100"}],
        bindings={"current": {"fact_id": facts[0]["fact_id"]}, "base": {"fact_id": facts[1]["fact_id"]}},
    )
    with pytest.raises(ApplicationError) as error:
        service.calculation.calculate(request, context["actor"], "untrusted")
    assert error.value.code == "CALCULATION_INVALID"
    assert "业务数值须使用数据引用" in error.value.message


@pytest.mark.parametrize("current,base,difference,rate", [
    ("120", "100", "20", "0.2"), ("80", "100", "-20", "-0.2"),
    ("0", "0", "0", None), ("10", "-10", "20", None),
])
def test_money_comparison_retains_difference_and_positive_base_rate(current, base, difference, rate):
    service, context, metric, facts, _ = comparison_fixture(current, base, unit="元", encoding=None)
    result = service._calculate(context, metric, facts[0], facts[1], "mom")
    assert Decimal(result["difference_value"]) == Decimal(difference)
    rates = [item for item in result["results"] if item["name"] == "change_rate"]
    if rate is None:
        assert not rates
    else:
        assert len(rates) == 1
        assert Decimal(rates[0]["value"]) == Decimal(rate)


@pytest.mark.parametrize(("unit", "policy", "source_encoding", "current", "base", "percent"), [
    ("元", "catalog_units_v1", None, "120", "100", "20%"),
    (None, "source_raw_v1", None, "80", "100", "-20%"),
    (None, "source_raw_v1", "ratio", "0.03", "0.02", "50%"),
    (None, "source_raw_v1", "percent", "3", "2", "50%"),
])
def test_compare_rate_uses_the_calculator_encoding_in_report(
    unit, policy, source_encoding, current, base, percent
):
    service, context, metric, facts, _ = comparison_fixture(
        current, base, unit=unit, encoding=None, policy=policy,
    )
    metric["source_value_encoding"] = source_encoding
    calculation = service._calculate(context, metric, facts[0], facts[1], "mom")
    context["state"]["completed_steps"]["s1"] = {
        "step_id": "s1", "answers": ["q1"], "facts": facts, "calculations": [calculation],
        "observations": [], "tasks": [{"task_id": "test-task"}], "gaps": [],
    }
    evidence = service._finish(context)
    rate = next(a for a in evidence["evidence_items"] if a.get("name") == "change_rate")
    assert Decimal(rate["value"]) * 100 == Decimal(percent[:-1])
    answer = report("取值变化率为{{" + rate["ref"] + "}}。", source=evidence,
                    value_formats=[{"ref": rate["ref"], "kind": "ratio"}])
    assert answer["report"]["summary"] == f"取值变化率为{percent}。"


@pytest.mark.parametrize(("changes", "old_encoding", "expected_encoding"), [
    ({}, None, "ratio"),
    ({"name": "share"}, None, None),
    ({"value": "20"}, None, None),
    ({"display": "number"}, None, None),
    ({"display_value": None}, None, None),
    ({}, "percent", "percent"),
])
def test_history_uses_only_the_original_calculator_receipt(
    changes, old_encoding, expected_encoding,
):
    service, context, *_ = comparison_fixture("120", "100", unit="元", encoding=None)
    atom = {"ref": "c", "type": "calculation", "calculation_id": "calc1", "name": "change_rate",
            "value": "0.2", "unit": "%", "display": "20.00%"}
    if old_encoding:
        atom["value_encoding"] = old_encoding
    item = {"name": "change_rate", "value": "0.2", "unit": "%", "display": "percent",
            "display_value": "20.00", **changes}
    if item.get("display_value") is None:
        item.pop("display_value")
    state = {"status": "completed", "completed_steps": {"s": {"calculations": [
        {"calculation_id": "calc1", "results": [item]},
    ]}}, "result": {"tasks": [], "metric_descriptors": [], "evidence_items": [atom]}}
    service._read_run = Mock(return_value=state)
    service.semantics = Mock(return_value=context["semantics"])
    recovered = service.authorized_evidence(context["actor"], "run")
    assert recovered["evidence_items"][0].get("value_encoding") == expected_encoding
    assert atom.get("value_encoding") == old_encoding


def test_saved_calculation_replay_keeps_original_receipt_and_precision():
    service, context, metric, facts, saved = comparison_fixture("0.035", "0.01")
    first = service._calculate(context, metric, facts[0], facts[1], "mom")
    second = service._calculate(context, metric, facts[0], facts[1], "mom")
    assert first == second
    assert len(saved) == 1


def test_compare_step_and_report_atoms_use_the_same_percentage_difference():
    service, context, _, facts, _ = comparison_fixture("0.035", "0.01")
    context["deadline"] = float("inf")
    context["payload"].date_selection = "exact"
    context["payload"].start = context["payload"].end = date(2026, 8, 31)
    service.execution.planner = SimpleNamespace(max_limit=100)
    service._query = Mock(return_value={"facts": facts, "tasks": [{"task_id": "test-task"}], "gaps": []})
    step = service._execute_step(context, context["payload"].plan.steps[0])
    observation = next(item for item in step["observations"] if item["type"] == "comparison")
    assert observation["direction"] == "增加"
    assert "差额2.50个百分点" in observation["text"]
    assert not step["gaps"]
    assert service._query.call_count == 1
    context["state"]["completed_steps"]["s1"] = step
    evidence = service._finish(context)
    atom = next(item for item in evidence["evidence_items"] if item["type"] == "calculation")
    assert atom["display"] == "2.50个百分点"


@pytest.mark.parametrize("historical", [False, True])
def test_latest_baseline_and_calculation_operands_cannot_cover_current(historical):
    service, context, _, facts, _ = comparison_fixture(
        "1500000", "1000000", unit="元", encoding=None
    )
    context["deadline"] = float("inf")
    context["payload"].date_selection = "latest_snapshot"
    service.execution.planner = SimpleNamespace(max_limit=100)
    service._coverage = Mock(return_value="2026-08-31")
    service._query = Mock(
        return_value={
            "facts": facts,
            "tasks": [{"task_id": "test-task", "status": "succeeded", "truncated": False}],
            "gaps": [],
        }
    )
    step = service._execute_step(context, context["payload"].plan.steps[0])
    context["state"]["completed_steps"]["s1"] = step
    evidence = service._finish(context)
    atoms = evidence["evidence_items"]
    roles = {a["role"]: a["ref"] for a in atoms if a["type"] == "fact"}
    change = next(a["ref"] for a in atoms if a.get("name") == "difference")
    if historical:
        for atom in atoms:
            atom.pop("role", None)
    required = {"metric_code": "M1", "org_codes": ["A"]}
    opts = dict(source=evidence, explicit_comparison_values=True,
                required_observations=[required, {**required, "comparisons": ["mom"]}])
    comparison = "环比变动{{" + change + "}}。"
    assert not report("余额{{" + roles["current"] + "}}。" + comparison, **opts)["partial_analysis"]
    assert report("余额{{" + roles["base"] + "}}。" + comparison, **opts)["partial_analysis"]
    assert report(comparison, **opts)["partial_analysis"]
    opts.update(
        presentation={"profile": "diagnostic"},
        interpretations=[observation("本期余额还需核对业务明细。", roles["current"])],
    )
    for title in ("", "其他参考{{" + roles["base"] + "}}。"):
        cited = "最新余额{{" + roles["current"] + "|cite}}。" + title + comparison
        result = report(cited, **opts)
        assert result["partial_analysis"]
        assert result["report"]["requirement_coverage"][0]["status"] != "covered"
    shown = "本期余额{{" + roles["current"] + "}}。" + comparison
    assert not report(shown, **opts)["partial_analysis"]



def test_missing_base_only_limits_calculation_between_the_two_observation_dates():
    service, context, _, facts, _ = comparison_fixture("120", "100", unit="元", encoding=None)
    context["deadline"] = float("inf")
    context["payload"].date_selection = "exact"
    context["payload"].start = context["payload"].end = date(2026, 8, 31)
    service.execution.planner = SimpleNamespace(max_limit=100)
    service._query = Mock(return_value={"facts": facts[:1], "tasks": [], "gaps": []})
    plan_step = context["payload"].plan.steps[0]
    plan_step.comparisons = ["yoy"]

    step = service._execute_step(context, plan_step)
    assert not step["calculations"]
    assert step["gaps"] == [
        "隔离测试指标缺少2025-08-31的观测值，无法用两期取值计算2026-08-31与该日的差额。"
    ]


def test_structure_share_does_not_apply_difference_conversion():
    service, context, metric, facts, _ = comparison_fixture("25", "100", unit="元", encoding=None)
    facts[1]["date"] = facts[0]["date"]
    result = service._calculate(context, metric, facts[0], facts[1], "结构", share=True)
    assert result["difference_value"] is None
    assert result["results"][0]["name"] == "share"
    assert Decimal(result["results"][0]["value"]) == Decimal("0.25")
    assert result["results"][0]["display_value"] == "25.00"


@pytest.mark.parametrize(("unit", "encoding", "second_encoding", "comparable"), [
    (None, None, None, False), ("元", None, None, True), ("%", None, None, False),
    ("％", "ratio", "ratio", True), ("%", "ratio", "percent", False),
])
def test_same_day_observations_retain_raw_facts_and_check_comparison_units(unit, encoding, second_encoding, comparable):
    service, _, metric, _, _ = comparison_fixture("0.03", "0.01", unit=unit, encoding=encoding)
    service.execution.planner = SimpleNamespace(max_limit=10)
    day = "2026-07-31"
    facts = [{"metric_code": "M1", "org_code": org, "org_name": org, "date": day,
              "fact_id": org, "value": value, "unit": unit, "value_encoding": encoding}
             for org, value in [("A", "0.03"), ("B", "0.01")]]
    facts[1]["value_encoding"] = second_encoding
    service._query = lambda *args, **kwargs: {"facts": facts, "tasks": [
        {"task_id": "t", "status": "succeeded", "truncated": False}], "gaps": []}
    context = {"payload": SimpleNamespace(end=day, anchor_date=day, start=None), "today": day,
               "bindings": {"m": metric}, "org_codes": ["A", "B"], "org_names": {"A": "A", "B": "B"}}
    result = {"tasks": [], "facts": [], "observations": [], "fact_conflicts": [], "gaps": [], "inquiry_issues": []}
    service._observe_org_dates(context, SimpleNamespace(metric_refs=["m"]), result, align=True)
    assert [(f["value"], f["date"]) for f in result["facts"]] == [("0.03", day), ("0.01", day)]
    assert bool(result["observations"]) is comparable
