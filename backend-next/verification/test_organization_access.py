"""两级机构权限回归，全部使用隔离目录和本地身份。"""

from functools import partial
from pathlib import Path
from types import SimpleNamespace

import pytest
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker

from ask_metric.api import dependencies
from ask_metric.application.auth_service import AuthenticationService
from ask_metric.application.data_availability import AvailabilityRequest, execute_availability
from ask_metric.application.integration_identity import external_user_id
from ask_metric.application.ports import PermissionDeniedError, ScopedOrganizationPermissionService
from ask_metric.application.requests import ActorContext
from ask_metric.core.config import Settings
from ask_metric.core.errors import ApplicationError
from ask_metric.core.security import hash_password
from ask_metric.domain.organization_access import HEAD_OFFICE
from ask_metric.infrastructure.db.configuration import TABLES
from ask_metric.infrastructure.db.models import AppUser, OrgTerm
from ask_metric.infrastructure.db.organization_scope import SqlAlchemyOrganizationScopeProvider
from ask_metric.infrastructure.db.unit_of_work import SqlAlchemyUnitOfWork


@pytest.fixture
def accounts(monkeypatch):
    engine = create_engine("sqlite://")
    OrgTerm.__table__.create(engine)
    AppUser.__table__.create(engine)
    for table in TABLES:
        table.create(engine)
    sessions = sessionmaker(engine, expire_on_commit=False)
    with sessions.begin() as db:
        db.add_all([
            OrgTerm(org_code=HEAD_OFFICE, org_name="总行"),
            OrgTerm(org_code="A", org_name="甲行", parent_org_code=HEAD_OFFICE),
            OrgTerm(org_code="B", org_name="乙行", parent_org_code="A"),
            OrgTerm(org_code="D", org_name="停用行", enabled=False),
        ])
        for name, code, role in [
            ("admin", HEAD_OFFICE, "SYSTEM_ADMIN"), ("head", HEAD_OFFICE, "USER"),
            ("branch", "A", "USER"), ("invalid", "A", "SYSTEM_ADMIN"),
            ("disabled", "D", "USER"),
        ]:
            db.add(AppUser(id=name, username=name, display_name=name, org_code=code,
                           role_code=role, password_hash=hash_password("test-only")))
    settings = Settings(
        _env_file=None, app_env="test", jwt_secret="test-signing-key" * 3,
        all_organization_org_codes=[HEAD_OFFICE], sso_enabled=False,
    )
    uow = partial(SqlAlchemyUnitOfWork, sessions)
    monkeypatch.setattr(dependencies, "SqlAlchemyUnitOfWork", uow)
    service = AuthenticationService(settings, uow)
    permissions = ScopedOrganizationPermissionService(
        organization_scope_provider=SqlAlchemyOrganizationScopeProvider(sessions),
        all_organization_org_codes=set(settings.all_organization_org_codes),
    )
    request = SimpleNamespace(app=SimpleNamespace(state=SimpleNamespace(settings=settings)))
    yield service, sessions, permissions, request
    engine.dispose()


@pytest.mark.parametrize("name, full", [("admin", True), ("head", True), ("branch", False)])
def test_account_display_query_and_management_are_independent(accounts, name, full):
    service, _, permissions, request = accounts
    token, _, user = service.login(name, "test-only")
    assert user.can_query_all_organizations is full
    assert service.get_user(user.id) == user
    actor = dependencies.authenticate_access_token(request, token)
    assert permissions.authorized_org_codes(actor=actor) == (
        {HEAD_OFFICE, "A", "B"} if full else {"A"}
    )
    assert permissions.authorize_logical_dsl(actor=actor, logical_dsl={})["orgs"] == [user.org_code]
    with pytest.raises(PermissionDeniedError):
        permissions.authorize_logical_dsl(actor=actor, logical_dsl={"orgs": ["D"]})
    if name == "admin":
        service.login(name, "test-only", administrator=True)
    else:
        with pytest.raises(ApplicationError):
            service.login(name, "test-only", administrator=True)
        assert dependencies.authenticate_access_token(request, token) == actor


@pytest.mark.parametrize("name", ["disabled", "invalid"])
def test_invalid_account_cannot_login_or_recover_session(accounts, name):
    service, _, permissions, _ = accounts
    for admin in (True, False):
        with pytest.raises(ApplicationError):
            service.login(name, "test-only", administrator=admin)
    actor = ActorContext(subject=name, org_id="A" if name == "invalid" else "D",
                         role_code="SYSTEM_ADMIN" if name == "invalid" else "USER",
                         authentication_method="test", trust_level="authenticated")
    with pytest.raises(PermissionDeniedError):
        permissions.authorized_org_codes(actor=actor)


@pytest.mark.parametrize("change", ["disable_org", "invalid_role", "move", "disable_user"])
def test_current_identity_checked_after_change(accounts, change):
    service, sessions, _, request = accounts
    token, _, _ = service.login("branch", "test-only")
    with sessions.begin() as db:
        user = db.get(AppUser, "branch")
        if change == "disable_org":
            db.query(OrgTerm).filter_by(org_code="A").one().enabled = False
        elif change == "invalid_role":
            user.role_code = "SYSTEM_ADMIN"
        elif change == "move":
            user.org_code = "B"
        else:
            user.enabled = False
    with pytest.raises(ApplicationError):
        dependencies.authenticate_access_token(request, token)


@pytest.mark.parametrize("value", [
    "bad-json", "[]", '["A"]', '["320000000","A"]', '["320000000","320000000"]',
    '"320000000"', "[320000000]", "{}",
])
def test_bad_config_disables_expansion_but_keeps_admin_repair(accounts, monkeypatch, value):
    service, _, permissions, request = accounts
    monkeypatch.setenv("ALL_ORGANIZATION_ORG_CODES", value)
    parsed = Settings(_env_file=None, app_env="test").all_organization_org_codes
    assert parsed == []
    service.settings.all_organization_org_codes = parsed
    permissions.all_organization_org_codes = set(parsed)
    token, _, user = service.login("admin", "test-only", administrator=True)
    assert not user.can_query_all_organizations
    actor = dependencies.authenticate_access_token(request, token)
    assert permissions.authorized_org_codes(actor=actor) == {HEAD_OFFICE}
    with pytest.raises(PermissionDeniedError):
        permissions.authorize_logical_dsl(actor=actor, logical_dsl={"orgs": ["A"]})


def test_no_descendant_expansion_or_partial_ranking(accounts):
    service, _, permissions, request = accounts
    token, _, _ = service.login("branch", "test-only")
    actor = dependencies.authenticate_access_token(request, token)
    for dsl in (
        {"orgs": ["A", "B"]}, {"orgs": ["B"]}, {"orgs": [HEAD_OFFICE]},
        {"orgs": ["A"], "options": {"organization_scope": "synchronized_catalog"}},
    ):
        with pytest.raises(PermissionDeniedError):
            permissions.authorize_logical_dsl(actor=actor, logical_dsl=dsl)
    with pytest.raises(PermissionDeniedError):
        permissions.authorized_org_codes(actor=actor, available_org_codes={"A"},
                                         require_full_scope=True)


def test_discovery_uses_only_authorized_catalog_and_refuses_mixed_scope(accounts):
    service, _, permissions, request = accounts
    token, _, _ = service.login("branch", "test-only")
    actor = dependencies.authenticate_access_token(request, token)
    calls = []

    def execute_readonly(*, sql, parameters):
        calls.append(parameters["org_codes"])
        return SimpleNamespace(rows=[])

    execution = SimpleNamespace(
        permission_service=permissions, sql_builder=SimpleNamespace(build=lambda plan: "test"),
        data_source=SimpleNamespace(execute_readonly=execute_readonly),
    )
    args = actor, execution, "mysql", {"m": "测试"}, {"A": "甲行", "B": "乙行"}
    assert execute_availability(AvailabilityRequest(), *args)["org_count"] == 1
    with pytest.raises(PermissionDeniedError):
        execute_availability(AvailabilityRequest(org_codes=["A", "B"]), *args)
    assert calls == [["A"]]


def test_batch_preview_and_admin_transfer(accounts, monkeypatch, capsys):
    monkeypatch.syspath_prepend(str(Path(__file__).resolve().parents[1] / "scripts"))
    import sync_bank_identity as sync

    from ask_metric.infrastructure.db import session

    _, sessions, _, _ = accounts
    monkeypatch.setattr(session, "get_app_session_factory", lambda: sessions)
    uid = external_user_id("bank", "staff")
    with sessions.begin() as db:
        db.add(AppUser(id=uid, username="staff", display_name="测试用户", org_code=HEAD_OFFICE,
                       role_code="SYSTEM_ADMIN", password_hash="unused"))
    args = SimpleNamespace(apply=False, confirm="SYNC_BANK_IDENTITY",
                           password_mode="random-unrecoverable")
    for apply, target, version in [
        (False, "A", 0), (True, "A", 1), (True, "A", 1), (True, HEAD_OFFICE, 1),
    ]:
        args.apply = apply
        users = [sync.SourceUser(1, "staff", "staff", "测试用户", target, True)]
        orgs = {target: sync.SourceOrg(1, target, target, "测试机构", True)}
        assert sync.synchronize(args, orgs, users, "bank", []) == 0
        output = capsys.readouterr().out
        if target == "A":
            assert '"admin_transfers_requiring_review": 1' in output
        with sessions() as db:
            user = db.get(AppUser, uid)
            assert (user.org_code, user.role_code) == (HEAD_OFFICE, "SYSTEM_ADMIN")
            assert (user.enabled, user.session_version) == (not apply, version)


def test_local_admin_creation_requires_head_office(monkeypatch):
    monkeypatch.syspath_prepend(str(Path(__file__).resolve().parents[1] / "scripts"))
    import create_local_user

    monkeypatch.setattr("sys.argv", [
        "create_local_user", "--username", "sample", "--display-name", "测试用户",
        "--org-code", "A", "--role-code", "SYSTEM_ADMIN",
    ])
    with pytest.raises(SystemExit, match="仅允许归属于总行"):
        create_local_user.main()
