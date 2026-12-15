"""用隔离的查询结果和内存库验证签发、重读和交付，不手填缺口或比较关系。"""

from contextlib import contextmanager
from datetime import date
from types import SimpleNamespace

import pytest
from sqlalchemy import create_engine
from sqlalchemy.orm import Session

from ask_metric.application.analysis_execution import AnalysisRequest, GeneralAnalysisService
from ask_metric.application.analysis_report import AnalysisReportRequest, compose_analysis_report
from ask_metric.application.requests import ActorContext
from ask_metric.core.errors import ApplicationError
from ask_metric.domain.query_execution import QueryExecutionResult
from ask_metric.domain.semantics import MetricCatalogItem, OrganizationCatalogItem
from ask_metric.infrastructure.db.models import ChatConversation, ChatMessage

DAY = date(2026, 8, 27)
ORGS = {"A": "甲行", "B": "乙行", "C": "丙行"}
METRICS = {"total": "存款余额", "part": "个人存款余额"}
CLAIM = "甲行的存款余额低于乙行。"


@pytest.fixture
def ledger():
    engine = create_engine("sqlite+pysqlite:///:memory:")
    ChatConversation.__table__.create(engine)
    ChatMessage.__table__.create(engine)
    actor = ActorContext(
        subject="u1",
        user_id="u1",
        org_id="A",
        role_code="USER",
        authentication_method="test",
        trust_level="authenticated",
    )
    with Session(engine) as session:
        session.add(ChatConversation(id="c1", owner_user_id=actor.user_id, title="同日比较"))
        session.commit()
    metrics = [
        MetricCatalogItem(code=code, name=name, unit="元", value_basis="当日数")
        for code, name in METRICS.items()
    ]
    orgs = [OrganizationCatalogItem(code=code, name=name) for code, name in ORGS.items()]

    @contextmanager
    def uow():
        with Session(engine) as session:
            yield SimpleNamespace(
                session=session,
                commit=session.commit,
                organization_catalog=SimpleNamespace(list_enabled=lambda: orgs),
                metric_catalog=SimpleNamespace(
                    list_enabled=lambda **_: metrics,
                    list_enabled_matching=lambda **_: metrics,
                ),
            )

    allowed = set(ORGS)
    submitted = {}
    truncated = set()
    failed = set()

    def submit(command):
        task_id = command.idempotency_key
        submitted[task_id] = command.basic_query
        return SimpleNamespace(task_id=task_id, version=1)

    def execute(command):
        spec = submitted[command.task_id]
        if failed.intersection(spec.metric_codes):
            return QueryExecutionResult(
                task_id=command.task_id,
                status="failed",
                query_shape="basic_query",
                error_code="QUERY_FAILED",
            )
        values = {("total", "A"): "100", ("total", "B"): "300", ("part", "A"): "70"}
        facts = [
            {
                "fact_id": code + org,
                "metric_code": code,
                "metric_name": METRICS[code],
                "org_code": org,
                "org_name": ORGS[org],
                "date": DAY.isoformat(),
                "unit": "元",
                "value": values[code, org],
            }
            for code in spec.metric_codes
            for org in spec.org_codes
            if (code, org) in values
        ]
        rows = [dict(fact, stat_date=fact["date"], metric_value=fact["value"]) for fact in facts]
        return QueryExecutionResult(
            task_id=command.task_id,
            status="succeeded",
            query_shape="basic_query",
            facts=facts,
            rows=rows,
            row_count=len(rows),
            truncated=bool(truncated.intersection(spec.metric_codes)),
        )

    def authorize(*, actor, logical_dsl):
        return {"orgs": [org for org in logical_dsl["orgs"] if org in allowed]}

    def get_task(task_id, *, actor):
        assert actor.user_id == "u1"
        return submitted[task_id]

    service = GeneralAnalysisService(
        SimpleNamespace(uow_factory=uow, submit_question=submit, get_task=get_task),
        SimpleNamespace(
            planner=SimpleNamespace(max_limit=100),
            execute=execute,
            permission_service=SimpleNamespace(authorize_logical_dsl=authorize),
            today_provider=lambda: DAY,
        ),
        None,
        secret="isolated",
        topics_document={},
    )
    yield SimpleNamespace(
        service=service,
        actor=actor,
        allowed=allowed,
        truncated=truncated,
        failed=failed,
    )
    engine.dispose()


def issue(ledger, orgs="AB", codes=("total", "part"), *, batch=True):
    service, actor = ledger.service, ledger.actor
    semantics = service.semantics(actor)
    bindings = [semantics.search(code)["items"][0]["binding_ref"] for code in codes]
    question = "比较甲行和乙行的存款余额"
    selection = (
        {"organization_alignment": "per_metric"}
        if batch
        else {"date_selection": "exact", "start": DAY, "end": DAY}
    )
    payload = AnalysisRequest.model_validate(
        {
            "execution_mode": "inquiry",
            "conversation_id": "c1",
            "org_codes": list(orgs),
            "calculation_context": {"scope_id": "turn", "user_question": question},
            "plan": {
                "objective": question,
                "scope_notice": "、".join(ORGS[org] for org in orgs),
                "requirements": [{"id": "q1", "question": question}],
                "steps": [
                    {
                        "id": "s1",
                        "method": "observe",
                        "metric_refs": bindings,
                        "answers": ["q1"],
                        "rationale": "读取同日可比余额",
                    }
                ],
            },
            **selection,
        }
    )
    issued = service.execute(payload, actor, "receipt")
    reread = service.authorized_evidence(actor, issued["run_ref"])
    assert reread["tasks"] == issued["tasks"]
    assert reread["evidence_items"] == issued["evidence_items"]
    assert reread.get("comparison_groups") == issued.get("comparison_groups")
    return reread


def deliver(ledger, receipt, *, relation="lt"):
    service, actor = ledger.service, ledger.actor
    totals = {
        fact["org_code"]: fact["ref"]
        for fact in receipt["evidence_items"]
        if fact["type"] == "fact" and fact["metric_code"] == "total"
    }
    assert totals.keys() == {"A", "B"}
    refs = [totals["A"], totals["B"]]
    request = AnalysisReportRequest(
        run_refs=[receipt["run_ref"]],
        summary="甲行存款余额{{" + refs[0] + "}}，乙行存款余额{{" + refs[1] + "}}。",
        explicit_comparison_values=True,
        requested_org_codes=["A", "B"],
        presentation={"profile": "brief"},
        interpretations=[
            {
                "text": CLAIM,
                "evidence_refs": refs,
                "comparisons": [
                    {"input_refs": refs, "measure": "value", "relation": relation},
                ],
            }
        ],
    )
    return compose_analysis_report(service, actor, request)


def assert_retained(ledger, receipt):
    (group,) = receipt["comparison_groups"]
    assert (group["kind"], group["metric_code"], group["relation"]) == (
        "organization_values",
        "total",
        "lt",
    )
    orgs = {
        atom["ref"]: atom["org_code"]
        for atom in receipt["evidence_items"]
        if atom["type"] == "fact"
    }
    assert [orgs[ref] for ref in group["input_refs"]] == ["A", "B"]
    result = deliver(ledger, receipt)
    assert result["partial_analysis"]
    assert CLAIM in result["report"]["summary"]
    assert not result.get("invalid_interpretations")
    assert result["gaps"]
    wrong = deliver(ledger, receipt, relation="gt")
    assert CLAIM not in wrong["report"]["summary"]
    assert wrong["invalid_interpretations"] == [1]


@pytest.mark.parametrize(
    "orgs,codes,missing",
    [
        ("AB", ("total", "part"), ("B", "part")),
        ("ABC", ("total",), ("C", "total")),
    ],
)
def test_complete_pair_survives_partial_batch(ledger, orgs, codes, missing):
    receipt = issue(ledger, orgs, codes)
    (task,) = receipt["tasks"]
    assert task["request"]["metric_codes"] == list(codes)
    assert task["request"]["org_codes"] == list(orgs)
    (unavailable,) = task["data_availability"]["missing"]
    assert (unavailable["org_code"], unavailable["metric_code"]) == missing
    (gap,) = (atom for atom in receipt["evidence_items"] if atom["type"] == "gap")
    assert gap["missing_task_id"] == task["task_id"]
    assert receipt["query_execution"]["status"] == "completed"
    assert_retained(ledger, receipt)


@pytest.mark.parametrize("failure", ["truncated", "failed"])
def test_auxiliary_failure_does_not_erase_a_separate_complete_pair(ledger, failure):
    getattr(ledger, failure).add("part")
    receipt = issue(ledger, batch=False)
    main, part = receipt["tasks"]
    assert main["status"] == "succeeded" and not main["truncated"]
    assert part["truncated"] if failure == "truncated" else part["status"] == "failed"
    assert not part["data_availability"].get("missing")
    assert receipt["query_execution"]["status"] == "partial"
    (issue_detail,) = receipt["inquiry_issues"]
    assert issue_detail["metric_code"] == "part"
    assert_retained(ledger, receipt)


def test_truncated_total_cannot_prove_comparison(ledger):
    ledger.truncated.add("total")
    receipt = issue(ledger, codes=("total",), batch=False)
    result = deliver(ledger, receipt)
    assert CLAIM not in result["report"]["summary"]
    assert result["invalid_interpretations"] == [1]


def test_unknown_scope_does_not_authorize_comparison(ledger):
    ledger.service.extensions_unavailable = True
    receipt = issue(ledger, codes=("total",))
    assert receipt["gaps"]
    assert CLAIM not in deliver(ledger, receipt)["report"]["summary"]


def test_report_reauthorizes_stored_receipt(ledger):
    receipt = issue(ledger, codes=("total",))
    assert CLAIM in deliver(ledger, receipt)["report"]["summary"]
    ledger.allowed.remove("B")
    with pytest.raises(ApplicationError) as exc:
        deliver(ledger, receipt)
    assert exc.value.code == "ANALYSIS_FORBIDDEN"
