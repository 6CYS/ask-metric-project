"""直接查询只放宽每批取证完整性，签名、范围与历史归属仍由服务端核验。"""

from contextlib import nullcontext
from copy import deepcopy
from datetime import date
from types import SimpleNamespace
from unittest.mock import Mock

import pytest
from test_analysis_report_claims import evidence as report_evidence

from ask_metric.api.routes import analysis
from ask_metric.application.analysis_execution import AnalysisRequest, GeneralAnalysisService
from ask_metric.application.analysis_report import AnalysisReportRequest, compose_analysis_report
from ask_metric.application.metric_semantics import MetricSemantics
from ask_metric.application.requests import ActorContext
from ask_metric.application.task_service import QueryTaskApplicationService
from ask_metric.core.errors import ApplicationError
from ask_metric.domain.query_execution import QueryExecutionResult
from ask_metric.domain.semantics import MetricCatalogItem


def setup_service():
    actor = ActorContext(subject="u1", user_id="u1", org_id="A", role_code="USER",
                         authentication_method="test", trust_level="authenticated")
    metrics = [MetricCatalogItem(code="m1", name="测试余额"),
               MetricCatalogItem(code="m2", name="测试利润")]
    semantics = MetricSemantics(metrics, secret="test", actor_id="u1")
    uow = SimpleNamespace(organization_catalog=SimpleNamespace(
        list_enabled=lambda: [SimpleNamespace(code="A", name="甲行"),
                              SimpleNamespace(code="B", name="乙行")]))
    permissions = Mock()
    permissions.authorize_logical_dsl.side_effect = lambda **kwargs: {
        "orgs": [code for code in kwargs["logical_dsl"]["orgs"] if code == "A"]}
    service = GeneralAnalysisService(SimpleNamespace(uow_factory=lambda: nullcontext(uow)),
        SimpleNamespace(permission_service=permissions, today_provider=lambda: date(2026, 10, 26)),
        None, secret="test")
    service.semantics = Mock(return_value=semantics)
    service._claim = Mock(return_value=("run-1", None, {}))
    service.authorized_evidence = Mock(return_value={"kind": "analysis_evidence"})
    return service, semantics, actor


def request(semantics, code="m1", **overrides):
    reference = semantics.search(code)["items"][0]["binding_ref"]
    return AnalysisRequest.model_validate({
        "execution_mode": "inquiry", "conversation_id": "c1", "org_codes": ["A"],
        "calculation_context": {"scope_id": "turn", "user_question": "测试余额和测试利润各是多少"},
        "plan": {"objective": "读取本批指标", "scope_notice": "甲行",
                 "requirements": [{"id": "q1", "question": "测试余额和测试利润各是多少"}],
                 "steps": [{"id": "s1", "method": "observe", "metric_refs": [reference],
                            "answers": ["q1"], "rationale": "分别取证"}]}, **overrides})


def test_inquiry_can_execute_two_batches_without_rewriting_the_original_question():
    service, semantics, actor = setup_service()
    for code in ("m1", "m2"):
        payload = request(semantics, code)
        assert service.execute(payload, actor, code) == {"kind": "analysis_evidence"}
        assert payload.calculation_context.user_question == "测试余额和测试利润各是多少"
    assert service._claim.call_count == 2


def test_planned_default_still_requires_all_explicit_metrics():
    service, semantics, actor = setup_service()
    payload = request(semantics).model_dump()
    del payload["execution_mode"]
    with pytest.raises(ApplicationError) as error:
        service.execute(AnalysisRequest.model_validate(payload), actor, "one")
    assert error.value.code == "ANALYSIS_EXPLICIT_METRIC_MISSING"
    service._claim.assert_not_called()


@pytest.mark.parametrize("mode", ["inquiry", "planned"])
def test_supplementary_metric_alias_inside_explicit_name(mode):
    service, _, actor = setup_service()
    metrics = [
        MetricCatalogItem(code="m1", name="个人存款余额"),
        MetricCatalogItem(code="m2", name="各项存款余额", aliases=["存款余额"]),
    ]
    semantics = MetricSemantics(metrics, secret="test", actor_id=actor.user_id)
    service.semantics.return_value = semantics
    uow = Mock()
    uow.conversations.get.return_value = None
    uow.tasks.find_by_idempotency_key.return_value = None
    uow.organization_catalog.list_enabled.return_value = [SimpleNamespace(code="A", name="甲行")]
    uow.metric_catalog.list_enabled.return_value = metrics
    service.tasks = QueryTaskApplicationService(lambda: nullcontext(uow))
    service._claim.return_value = ("analysis:alias", "lease", {
        "completed_steps": {}, "query_results": {}, "query_count": 0,
    })
    service._save = Mock()
    service.execution.planner = SimpleNamespace(max_limit=100)
    service.execution.execute = Mock(side_effect=lambda command: QueryExecutionResult(
        task_id=command.task_id, status="succeeded", query_shape="basic_query",
    ))
    question = "个人存款余额是多少，占总量多少？"
    payload = request(
        semantics, execution_mode=mode, date_selection="exact",
        start="2026-07-31", end="2026-07-31",
        calculation_context={"scope_id": "turn", "user_question": question},
    )
    payload.plan.requirements[0].question = question
    payload.plan.steps[0].metric_refs.append(semantics.search("m2")["items"][0]["binding_ref"])

    if mode == "planned":
        with pytest.raises(ApplicationError) as error:
            service.execute(payload, actor, "alias")
        assert error.value.code == "QUERY_METRIC_REFERENCE_CONFLICT"
        return
    evidence = service.execute(payload, actor, "alias")
    assert [task["request"]["metric_codes"] for task in evidence["tasks"]] == [["m1"], ["m2"]]
    questions = [call.args[0].original_question for call in uow.tasks.add.call_args_list]
    assert questions == [question, question]
    uow.metric_catalog.list_enabled.assert_not_called()


def alias_report(
    primary=None, *, fallback=False, question="个人存款余额是多少？", short_name=False,
):
    service, _, actor = setup_service()
    catalog = [
        MetricCatalogItem(code="personal", name="个人存款余额", unit="元"),
        MetricCatalogItem(
            code="total", name="存款余额" if short_name else "各项存款余额",
            aliases=[] if short_name else ["存款余额"], unit="元",
        ),
    ]
    semantics = MetricSemantics(catalog, secret="test", actor_id=actor.user_id)
    service.semantics.return_value = semantics
    sources = {}
    for code in ["total", "personal"] if primary else ["total"]:
        source = report_evidence()
        metric = semantics.search(code)["items"][0]
        fact = next(a for a in source["evidence_items"] if a.get("metric_code") == code)
        fact.update(metric_name=metric["name"], unit="元")
        source.update(
            execution_mode="inquiry", run_ref=code, evidence_items=[fact],
            metric_descriptors=[metric],
        )
        source["plan"]["requirements"][0]["question"] = question
        source["plan"]["steps"][0]["metric_refs"] = [metric["binding_ref"]]
        sources[code] = source
    draft = catalog[1].name + "为{{total}}。"
    if primary:
        if primary == "empty":
            source.update(evidence_items=[], complete=False, gaps=["个人存款余额没有可用数据。"])
            source["tasks"] = [{
                "task_id": "empty", "status": "succeeded",
                "request": {"org_codes": ["O1"], "metric_codes": ["personal"]},
                "data_availability": {"status": "no_values"},
            }]
        elif primary == "failed":
            source.update(evidence_items=[], complete=False, tasks=[{
                "task_id": "failed", "status": "failed", "data_availability": None,
            }])
        else:
            draft += "个人存款余额为{{personal}}。"
        if primary == "other_org":
            source.update(org_codes=["O2"], org_names=["乙行"])
            fact.update(org_code="O2", org_name="乙行")
    service.report_evidence = lambda _, ref: deepcopy(sources[ref])
    request = AnalysisReportRequest(
        summary=draft, run_refs=list(sources), fallback=fallback, concise_incomplete=fallback,
        context_run_refs=["personal"] if primary == "history" else [],
    )
    return compose_analysis_report(service, actor, request)


@pytest.mark.parametrize("primary", [None, "other_org", "failed"])
def test_short_alias_cannot_cover_explicit_metric_at_delivery(primary):
    with pytest.raises(ApplicationError, match="个人存款余额") as error:
        alias_report(primary)
    assert error.value.code == "ANALYSIS_REPORT_PROSE_COVERAGE"


def test_short_formal_name_cannot_cover_normalized_full_name():
    with pytest.raises(ApplicationError, match="个人存款余额") as error:
        alias_report(question="个人 存款 余额是多少？", short_name=True)
    assert error.value.code == "ANALYSIS_REPORT_PROSE_COVERAGE"


@pytest.mark.parametrize("primary", ["split", "history", "empty"])
def test_short_alias_accepts_verified_primary_or_known_gap(primary):
    result = alias_report(primary, question="个人存款余额是多少，占总量多少？")
    assert "100元" in result["public_answer"]
    assert ("没有可用数据" if primary == "empty" else "60元") in result["public_answer"]


def test_short_alias_does_not_block_a_followup_request_for_the_total():
    result = alias_report(question="再看各项存款余额呢？")
    assert "100元" in result["public_answer"]


def test_alias_only_recovery_identifies_the_missing_primary():
    result = alias_report(fallback=True)
    assert result["partial_analysis"]
    assert "个人存款余额" in result["public_answer"]
    assert "没有可用数据" not in result["public_answer"]


@pytest.mark.parametrize("change", ["unknown", "different_actor", "organization"])
def test_inquiry_cannot_bypass_metric_identity_or_organization_permission(change):
    service, semantics, actor = setup_service()
    payload = request(semantics)
    if change == "unknown":
        payload.plan.steps[0].metric_refs = ["made-up"]
    elif change == "different_actor":
        other = MetricSemantics(list(semantics.items.values()), secret="test", actor_id="other")
        payload.plan.steps[0].metric_refs = [other.search("m1")["items"][0]["binding_ref"]]
    else:
        payload.org_codes = ["B"]
    with pytest.raises(ApplicationError) as error:
        service.execute(payload, actor, "one")
    assert error.value.code == ("ANALYSIS_FORBIDDEN" if change == "organization"
                                else "ANALYSIS_BINDING_INVALID")
    service._claim.assert_not_called()


def test_evidence_read_requires_current_authorization_and_conversation_ownership():
    service = SimpleNamespace(authorized_evidence=Mock(return_value={
        "run_ref": "run-1", "conversation_id": "c1"}))
    actor = object()
    assert analysis.read_analysis_evidence("run-1", "c1", actor, service)["run_ref"] == "run-1"
    service.authorized_evidence.assert_called_with(actor, "run-1")
    with pytest.raises(ApplicationError) as error:
        analysis.read_analysis_evidence("run-1", "other-conversation", actor, service)
    assert error.value.code == "ANALYSIS_RUN_NOT_FOUND"
    service.authorized_evidence.side_effect = ApplicationError(
        "ANALYSIS_FORBIDDEN", "无权", status_code=403)
    with pytest.raises(ApplicationError, match="无权"):
        analysis.read_analysis_evidence("run-1", "c1", actor, service)


@pytest.mark.parametrize("days, expected_period", [
    ([date(2026, 7, 31)], "2026-07-31"),
    ([date(2026, 8, 27), date(2026, 7, 31), date(2026, 7, 31)], "2026-07-31、2026-08-27"),
])
def test_empty_exact_query_formats_actual_date_objects_and_reuses_result(days, expected_period):
    service, semantics, actor = setup_service()
    service.tasks.submit_question = Mock(return_value=SimpleNamespace(task_id="task-1", version=1))
    service.execution.execute = Mock(return_value=QueryExecutionResult(
        task_id="task-1", status="succeeded", query_shape="basic_query", facts=[]))
    service._save = Mock()
    context = {"org_codes": ["A"], "state": {"query_results": {}, "query_count": 0},
               "run_id": "run-1", "lease": "lease-1", "deadline": float("inf"),
               "payload": request(semantics), "actor": actor}
    metric = {"code": "m1", "name": "测试余额"}

    result = service._query(context, metric, days)

    assert result["facts"] == []
    assert result["gaps"] == [f"测试余额在{expected_period}没有可用数据。"]
    assert len(result["tasks"]) == 1
    assert result["tasks"][0]["task_id"] == "task-1"
    assert result["tasks"][0]["status"] == "succeeded"
    assert service._query(context, metric, days) == result
    service.execution.execute.assert_called_once()
