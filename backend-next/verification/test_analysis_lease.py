"""真实 ORM 状态转换回归；并发项只在显式配置的可丢弃 MySQL 测试库执行。"""

import os
from concurrent.futures import ThreadPoolExecutor
from datetime import UTC, date, datetime, timedelta
from threading import Barrier
from types import SimpleNamespace
from uuid import uuid4

import pytest
from sqlalchemy import create_engine, select
from sqlalchemy.engine import make_url
from sqlalchemy.orm import sessionmaker
from test_inquiry_analysis import request as inquiry_request
from test_inquiry_analysis import setup_service

from ask_metric.application.analysis_execution import GeneralAnalysisService
from ask_metric.application.organization_query_scope import resolve_query_scope
from ask_metric.application.ports import ScopedOrganizationPermissionService
from ask_metric.application.requests import ActorContext
from ask_metric.core.errors import ApplicationError
from ask_metric.infrastructure.db.base import Base
from ask_metric.infrastructure.db.models import ChatConversation, ChatMessage, OrgTerm
from ask_metric.infrastructure.db.org_hierarchy import SqlAlchemyOrgHierarchyProvider
from ask_metric.infrastructure.db.organization_scope import SqlAlchemyOrganizationScopeProvider
from ask_metric.infrastructure.db.schema_governance import assert_disposable_test_database
from ask_metric.infrastructure.db.unit_of_work import SqlAlchemyUnitOfWork


def claim_default_org(service, payload, actor):
    return service._claim(payload, actor, "same-key", [actor.org_id],
                          ignored_refs=[], scope_gap=None, scope_gap_org_codes=[], step_gaps={})


@pytest.fixture
def lease_run(tmp_path, request):
    configured = (os.environ.get("ASK_METRIC_LEASE_TEST_URL")
                  if request.node.get_closest_marker("database") else None)
    url = make_url(configured or f"sqlite:///{tmp_path / 'leases.sqlite'}")
    if url.get_backend_name() != "sqlite":
        assert_disposable_test_database(url.render_as_string(hide_password=False))
    # 单连接验证允许独立读取授权的服务：运行回执读取必须先释放自己的事务。
    pool_options = {} if configured else {"pool_size": 1, "max_overflow": 0, "pool_timeout": 0.1}
    engine = create_engine(url, **pool_options)
    Base.metadata.create_all(engine)
    sessions = sessionmaker(engine)
    conversation_id = "lease-test-" + uuid4().hex
    actor = ActorContext(subject=conversation_id, org_id="A", role_code="USER",
                         authentication_method="test", trust_level="authenticated")
    with sessions.begin() as session:
        session.add(
            ChatConversation(
                id=conversation_id,
                title="隔离租约回归",
                preview="",
                owner_user_id=None,
            )
        )
    _, semantics, _ = setup_service()
    payload = inquiry_request(semantics, conversation_id=conversation_id, org_codes=[])
    service = GeneralAnalysisService(
        SimpleNamespace(uow_factory=lambda: SqlAlchemyUnitOfWork(sessions)),
        None,
        None,
        secret="isolated",
    )
    run_id, original_lease, state = claim_default_org(service, payload, actor)
    # 只在本测试新建的记录中模拟进程失联；后续领取和保存使用实际事务实现。
    expired = (datetime.now(UTC) - timedelta(seconds=151)).isoformat()
    with sessions.begin() as session:
        record = session.get(ChatMessage, run_id)
        record.payload = {**record.payload, "updated_at": expired}
    try:
        yield service, payload, actor, run_id, original_lease, state, sessions, url
    finally:
        engine.dispose()


def test_recovered_lease_is_live_before_first_progress_save(lease_run):
    service, payload, actor, _, _, _, _, _ = lease_run
    _, _, resumed = claim_default_org(service, payload, actor)
    assert (datetime.now(UTC) - datetime.fromisoformat(resumed["updated_at"])).total_seconds() < 5
    with pytest.raises(ApplicationError) as caught:
        claim_default_org(service, payload, actor)
    assert caught.value.code == "ANALYSIS_RUNNING"


def test_only_current_lease_can_save_and_completed_run_cannot_be_reclaimed(lease_run):
    service, payload, actor, run_id, old_lease, old_state, sessions, _ = lease_run
    _, new_lease, state = claim_default_org(service, payload, actor)
    with pytest.raises(ApplicationError) as caught:
        service._save(run_id, old_lease, old_state)
    assert caught.value.code == "ANALYSIS_LEASE_CHANGED"
    state.update(status="completed", result={"run_ref": run_id})
    service._save(run_id, new_lease, state)
    _, lease, completed = claim_default_org(service, payload, actor)
    assert lease is None and completed["result"] == {"run_ref": run_id}
    with sessions() as session:
        assert session.get(ChatMessage, run_id).payload["lease"] == new_lease


@pytest.mark.parametrize("completed", [False, True])
def test_changed_default_org_cannot_reuse_run_for_same_request(lease_run, completed):
    service, payload, actor, run_id, lease, state, sessions, _ = lease_run
    service.execution = SimpleNamespace(permission_service=ScopedOrganizationPermissionService(),
                                        today_provider=date.today)
    _, semantics, _ = setup_service()
    service.semantics = lambda *args, **kwargs: semantics
    with sessions.begin() as session:
        session.add(OrgTerm(org_code="B", org_name="新所属行"))
    if completed:
        state.update(status="completed", result={"org_codes": ["A"]})
        service._save(run_id, lease, state)
    moved = actor.model_copy(update={"org_id": "B"})
    with pytest.raises(ApplicationError) as caught:
        service.execute(payload, moved, "same-key")
    assert caught.value.code == "ANALYSIS_SCOPE_CHANGED"


def test_reading_authorized_static_history_keeps_original_org_after_account_move(lease_run):
    service, payload, actor, run_id, lease, state, _, _ = lease_run
    service.execution = SimpleNamespace(permission_service=ScopedOrganizationPermissionService())
    _, semantics, _ = setup_service()
    service.semantics = lambda *args, **kwargs: semantics
    evidence = {"tasks": [], "metric_descriptors": [], "org_codes": ["A"]}
    state.update(status="completed", result=evidence)
    service._save(run_id, lease, state)
    moved = actor.model_copy(update={"org_id": "B"})
    with pytest.raises(ApplicationError) as denied:
        service.authorized_evidence(moved, run_id)
    assert denied.value.code == "ANALYSIS_FORBIDDEN"

    moved = actor.model_copy(update={"org_id": "320000000"})
    service.execution.permission_service = ScopedOrganizationPermissionService(
        organization_scope_provider=SimpleNamespace(all_org_codes=lambda: {"320000000", "A"}),
        all_organization_org_codes={"320000000"},
    )
    assert service.authorized_evidence(moved, run_id) == evidence
    assert service.run_status(moved, "same-key", payload.conversation_id)["evidence"] == evidence


@pytest.mark.parametrize("history", ["partial", "legacy_partial", "complete", "user_excludes_b"])
def test_scoped_history_only_requires_access_to_organizations_in_the_receipt(lease_run, history):
    service, payload, actor, _, _, _, sessions, _ = lease_run
    actor = actor.model_copy(update={"org_id": "320000000", "role_code": "USER"})
    with sessions.begin() as session:
        session.add_all([
            OrgTerm(org_code="320000000", org_name="省级", hierarchy_level="1"),
            OrgTerm(org_code="A", org_name="甲行", parent_org_code="320000000",
                    hierarchy_level="3"),
            OrgTerm(org_code="B", org_name="乙行", parent_org_code="320000000",
                    hierarchy_level="3" if history in {"complete", "user_excludes_b"} else "2"),
        ])
    hierarchy = SqlAlchemyOrgHierarchyProvider()
    permissions = ScopedOrganizationPermissionService(
        organization_scope_provider=SqlAlchemyOrganizationScopeProvider(sessions),
        all_organization_org_codes={"320000000"},
    )
    service.execution = SimpleNamespace(permission_service=permissions,
                                        org_hierarchy_provider=hierarchy)
    _, semantics, _ = setup_service()
    service.semantics = lambda *args, **kwargs: semantics
    scope = {"kind": "authorized_cohort", "cohort": "rural_commercial_banks"}
    if history == "user_excludes_b":
        scope["exclude_codes"] = ["B"]
    with service.tasks.uow_factory() as uow:
        resolved = resolve_query_scope(scope=scope, actor=actor,
                                       organizations=uow.organization_catalog.list_enabled(),
                                       permissions=permissions, hierarchy=hierarchy)
    assert resolved["codes"] == (["A", "B"] if history == "complete" else ["A"])
    gap = resolved.get("scope_gap")
    if history in {"partial", "legacy_partial"}:
        assert "乙行" in gap
    payload = inquiry_request(
        semantics, conversation_id=payload.conversation_id, org_codes=[],
        organization_scope=scope, scope_fingerprint=resolved["scope_fingerprint"],
    )
    assert payload.model_dump(mode="json")["organization_scope"] == scope
    run_id, lease, state = service._claim(
        payload, actor, "cohort", resolved["codes"], ignored_refs=[], step_gaps={}, scope_gap=gap,
        scope_gap_org_codes=resolved.get("scope_gap_org_codes", []),
    )
    evidence = {"org_codes": resolved["codes"], "gaps": [gap] if gap else [],
                "tasks": [], "metric_descriptors": []}
    state.update(status="completed", result=evidence)
    if history == "legacy_partial":
        state.pop("scope_gap_org_codes", None)
    service._save(run_id, lease, state)
    assert service.authorized_evidence(actor, run_id) == evidence

    # 新增可见成员不改变已保存排名；回读不扩充原来的目标范围。
    with sessions.begin() as session:
        session.add(OrgTerm(
            org_code="C", org_name="丙行", parent_org_code="320000000", hierarchy_level="3",
        ))
    assert service.authorized_evidence(actor, run_id) == evidence

    if history == "partial":
        with sessions.begin() as session:
            child = session.scalar(select(OrgTerm).where(OrgTerm.org_code == "B"))
            child.hierarchy_level = "3"
        assert service.authorized_evidence(actor, run_id) == evidence

    # 乙行仍在旧明细或缺口说明中；机构停用后不可回读。
    with sessions.begin() as session:
        child = session.scalar(select(OrgTerm).where(OrgTerm.org_code == "B"))
        child.enabled = False
    with pytest.raises(ApplicationError) as caught:
        service.authorized_evidence(actor, run_id)
    expected = "ANALYSIS_SCOPE_CHANGED" if history == "legacy_partial" else "ANALYSIS_FORBIDDEN"
    assert caught.value.code == expected


@pytest.mark.database
def test_mysql_concurrent_recovery_has_one_owner(lease_run):
    service, payload, actor, _, _, _, _, url = lease_run
    if url.get_backend_name() != "mysql":
        pytest.skip("SQLite 不支持所需行锁；并发验收须使用可丢弃 MySQL 库")
    barrier = Barrier(2)

    def recover():
        barrier.wait(timeout=5)
        try:
            return claim_default_org(service, payload, actor)[1]
        except ApplicationError as error:
            return error.code

    with ThreadPoolExecutor(max_workers=2) as pool:
        results = list(pool.map(lambda _: recover(), range(2)))
    assert results.count("ANALYSIS_RUNNING") == 1
    assert len(set(results)) == 2
