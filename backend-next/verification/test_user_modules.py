"""隔离账号、会话和目录，验证授权不能绕过机构边界或提升其他账号。"""

from functools import partial

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, event, inspect, select, update
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

from ask_metric.api import dependencies
from ask_metric.api.router import api_router
from ask_metric.api.routes import auth, catalogs, users
from ask_metric.application.auth_service import AuthenticationService
from ask_metric.core.config import Settings
from ask_metric.core.errors import install_exception_handlers
from ask_metric.core.security import hash_password
from ask_metric.domain.module_access import ADMIN_DEFAULTS, ALL_MODULES
from ask_metric.domain.organization_access import HEAD_OFFICE
from ask_metric.infrastructure.configuration_repository import DatabaseConfigRepository
from ask_metric.infrastructure.db.configuration import TABLES, config_resources, config_versions
from ask_metric.infrastructure.db.models import AppUser, Dataset, MetricSynonym, MetricTerm, OrgTerm
from ask_metric.infrastructure.db.unit_of_work import SqlAlchemyUnitOfWork

USERS = "/api/v1/users"
ACCESS = USERS + "/access"
ME = "/api/v1/auth/me"
DATASETS = "/api/v1/catalog/datasets"


@pytest.fixture
def accounts(monkeypatch):
    engine = create_engine(
        "sqlite://", connect_args={"check_same_thread": False}, poolclass=StaticPool
    )
    for table in (OrgTerm, AppUser, Dataset, MetricTerm, MetricSynonym):
        table.__table__.create(engine)
    for config_table in TABLES:
        config_table.create(engine)
    sessions = sessionmaker(engine, expire_on_commit=False)
    with sessions.begin() as db:
        db.add_all(
            [
                OrgTerm(org_code=HEAD_OFFICE, org_name="总行"),
                OrgTerm(org_code="A", org_name="甲行", parent_org_code=HEAD_OFFICE),
                MetricTerm(metric_code="A", metric_name="余额", metric_explanation="仅管理页"),
                MetricTerm(metric_code="B", metric_name="历史余额", enabled=False),
                MetricSynonym(metric_code="A", synonym="期末余额"),
            ]
        )
        for name, code, role in [
            ("root", HEAD_OFFICE, "SYSTEM_ADMIN"),
            ("head", HEAD_OFFICE, "USER"),
            ("manager", "A", "ADMIN"),
            ("staff", "A", "USER"),
        ]:
            db.add(
                AppUser(
                    id=name,
                    username=name,
                    display_name=name,
                    org_code=code,
                    role_code=role,
                    password_hash=hash_password("test-only"),
                )
            )
    uow = partial(SqlAlchemyUnitOfWork, sessions)
    monkeypatch.setattr(dependencies, "SqlAlchemyUnitOfWork", uow)
    monkeypatch.setattr(users, "SqlAlchemyUnitOfWork", uow)
    app = FastAPI()
    app.state.sessions = sessions
    app.state.settings = Settings(
        _env_file=None,
        app_env="test",
        jwt_secret="test-signing-key" * 3,
        all_organization_org_codes=[HEAD_OFFICE],
        sso_enabled=False,
    )
    service = AuthenticationService(app.state.settings, uow)
    app.dependency_overrides[catalogs.get_uow] = lambda: uow()
    provider = catalogs.SqlAlchemyOrganizationScopeProvider(sessions)
    app.dependency_overrides[catalogs.get_overview_permissions] = lambda: (
        catalogs.ScopedOrganizationPermissionService(
            organization_scope_provider=provider, all_organization_org_codes={HEAD_OFFICE},
        )
    )
    app.dependency_overrides[auth.get_authentication_service] = lambda: service
    install_exception_handlers(app)
    app.include_router(api_router)

    def login(name):
        token, _, _ = service.login(name, "test-only")
        return {"Authorization": f"Bearer {token}"}

    with TestClient(app) as client:
        yield client, login, login("root")
    engine.dispose()


def test_search_and_grant_boundaries(accounts):
    client, login, root = accounts
    assert client.get(USERS).status_code == 401
    result = client.get(USERS, params={"search": "甲行", "page_size": 1}, headers=root)
    assert result.status_code == 200
    data = result.json()
    assert data["total"] == 2 and len(data["items"]) == 1
    assert "password_hash" not in result.text and "session_version" not in result.text
    assert data["items"][0]["modules"] == list(ADMIN_DEFAULTS)
    assert data["admin_defaults"] == []
    assert not data["items"][0]["can_be_super_admin"]
    assert client.get(USERS, headers=root, params={"search": "%"}).json()["total"] == 0
    assert client.get(ME, headers=root).json()["modules"] == list(ALL_MODULES)
    payload = {"user_id": "staff", "role_code": "USER", "modules": []}
    for name in ("manager", "staff"):
        headers = login(name)
        assert client.get(USERS, headers=headers).status_code == 403
        assert client.put(ACCESS, headers=headers, json=payload).status_code == 403
    for key, value, status in [
        ("user_id", "root", 403),
        ("user_id", "missing", 404),
        ("role_code", "SYSTEM_ADMIN", 422),
        ("role_code", "other", 422),
        ("modules", ["metrics"], 422),
        ("modules", ["users"], 422),
        ("modules", ["chat"], 422),
        ("modules", ["metrics", "metrics"], 422),
        ("org_code", HEAD_OFFICE, 422),
    ]:
        response = client.put(ACCESS, headers=root, json={**payload, key: value})
        assert response.status_code == status


def test_metric_candidates_are_separate_from_management(accounts):
    client, login, root = accounts
    headers = login("staff")
    url = "/api/v1/catalog/metrics"
    assert client.get(url, headers=headers).status_code == 403
    assert client.get(url + "?purpose=knowledge", headers=headers).status_code == 403
    assert client.get(url + "?purpose=chat", headers=headers).json()["items"] == [
        {"metric_code": "A", "metric_name": "余额", "enabled": True, "synonyms": ["期末余额"]}
    ]
    view = client.get(url + "?purpose=view", headers=headers).json()["items"]
    assert [item["metric_code"] for item in view] == ["A"]
    assert view[0]["metric_explanation"] == "仅管理页"
    headers = login("manager")
    grant = {"user_id": "manager", "role_code": "ADMIN", "modules": ["knowledge"]}
    assert client.put(ACCESS, headers=root, json=grant).status_code == 200
    candidates = client.get(url + "?purpose=knowledge", headers=headers).json()["items"]
    assert [item["metric_code"] for item in candidates] == ["A", "B"]
    assert "metric_explanation" not in candidates[0]
    assert client.get(url, headers=headers).status_code == 403
    grant["modules"] = ["metrics"]
    assert client.put(ACCESS, headers=root, json=grant).status_code == 200
    assert client.get(url, headers=headers).json()["items"][0]["metric_explanation"] == "仅管理页"
    assert client.get(url + "?purpose=knowledge", headers=headers).status_code == 403


def test_grant_all_dataset_operations_and_revoke_in_same_session(accounts):
    client, login, root = accounts
    headers = login("manager")
    grant = {"user_id": "manager", "role_code": "ADMIN", "modules": ["datasets"]}
    dataset = {"name": "isolated", "table_name": "isolated"}
    assert client.get(DATASETS, headers=headers).status_code == 403
    assert client.post(DATASETS, headers=headers, json=dataset).status_code == 403
    assert client.put(ACCESS, headers=root, json=grant).status_code == 200
    current = client.get(ME, headers=headers).json()
    assert current["modules"] == ["datasets"] and not current["can_query_all_organizations"]
    assert client.get(USERS, headers=headers).status_code == 403
    assert client.get("/api/v1/catalog/metrics", headers=headers).status_code == 403
    created = client.post(DATASETS, headers=headers, json=dataset)
    assert created.status_code == 201
    url = DATASETS + "/" + str(created.json()["id"])
    assert client.get(DATASETS, headers=headers).json()["items"] == [created.json()]
    assert client.put(url, headers=headers, json={**dataset, "name": "changed"}).status_code == 200
    assert client.delete(url, headers=headers).status_code == 204
    assert client.put(ACCESS, headers=root, json={**grant, "modules": []}).status_code == 200
    assert client.get(ME, headers=headers).json()["modules"] == []
    assert client.get(DATASETS, headers=headers).status_code == 403
    assert client.post(DATASETS, headers=headers, json=dataset).status_code == 403


def test_change_role_and_explicitly_empty_admin(accounts):
    client, login, root = accounts
    old = login("staff")
    grant = {"user_id": "staff", "role_code": "ADMIN", "modules": []}
    assert client.put(ACCESS, headers=root, json=grant).json()["modules"] == []
    replaced = client.get(ME, headers=old)
    assert replaced.status_code == 401 and replaced.json()["code"] == "AUTH_SESSION_REPLACED"
    headers = login("staff")
    current = client.get(ME, headers=headers).json()
    assert current["role_code"] == "ADMIN" and current["modules"] == []
    assert not current["can_query_all_organizations"]
    grant["modules"] = list(ALL_MODULES)
    assert client.put(ACCESS, headers=root, json=grant).status_code == 200
    assert client.get(ME, headers=headers).json()["modules"] == list(ALL_MODULES)
    assert client.get(USERS, headers=headers).status_code == 403
    grant.update(user_id="head", role_code="SYSTEM_ADMIN", modules=[])
    assert client.put(ACCESS, headers=root, json=grant).json()["modules"] == list(ALL_MODULES)
    assert client.get(USERS, headers=login("head")).status_code == 200


def test_shared_config_is_per_account_versioned_and_survives_new_sessions(accounts):
    client, login, root = accounts
    sessions = client.app.state.sessions
    with sessions() as db:
        assert "module_grants" not in {
            col["name"] for col in inspect(db.connection()).get_columns("app_users")
        }
        repo = DatabaseConfigRepository(db.get_bind())
    assert client.get(USERS, headers=root).status_code == 200
    with sessions() as db:
        assert db.execute(select(config_resources)).first() is None
    unrelated = repo.initialize("other", "other", '{"value":1}', actor="setup")
    grant = {"user_id": "staff", "role_code": "ADMIN", "modules": ["knowledge", "metrics"]}
    for account in ("staff", "head"):
        assert client.put(ACCESS, headers=root, json={**grant, "user_id": account}).is_success
    # 顺序不同不重复生成版本。
    grant["modules"].reverse()
    assert client.put(ACCESS, headers=root, json=grant).is_success
    headers = login("staff")
    assert client.get(ME, headers=headers).json()["modules"] == ["metrics", "knowledge"]
    assert client.put(ACCESS, headers=root, json={**grant, "modules": []}).is_success
    assert client.get(ME, headers=headers).json()["modules"] == []
    assert client.get(ME, headers=login("staff")).json()["modules"] == []
    page = client.get(USERS, headers=root).json()["items"]
    by_id = {row["id"]: row["modules"] for row in page}
    assert by_id["staff"] == [] and by_id["head"] == ["metrics", "knowledge"]
    history = repo.versions("user-modules:staff")
    assert [v.version_number for v in history] == [2, 1]
    assert all(v.created_by == "root" for v in history)
    assert history[0].document() == {"role_code": "ADMIN", "modules": []}
    assert repo.read("user-modules:staff").id == history[0].id
    assert repo.read("other") == unrelated


def test_role_and_grants_rollback_together(accounts, monkeypatch):
    client, login, root = accounts
    headers = login("manager")
    grant = {"user_id": "manager", "role_code": "ADMIN", "modules": ["knowledge"]}
    assert client.put(ACCESS, headers=root, json=grant).is_success

    def abort_after_flush(uow):
        uow.flush()
        raise RuntimeError("interrupted before commit")

    monkeypatch.setattr(SqlAlchemyUnitOfWork, "commit", abort_after_flush)
    with pytest.raises(RuntimeError, match="interrupted before commit"):
        client.put(ACCESS, headers=root, json={**grant, "role_code": "USER", "modules": []})
    current = client.get(ME, headers=headers).json()
    assert (current["role_code"], current["modules"]) == ("ADMIN", ["knowledge"])
    with client.app.state.sessions() as db:
        assert db.scalars(select(config_versions.c.version_number)).all() == [1]
        assert db.scalar(select(config_resources.c.version_number)) == 1


@pytest.mark.parametrize("damage", ["missing", "wrong_account", "invalid_document"])
def test_broken_access_never_restores_admin_defaults(accounts, damage):
    client, login, root = accounts
    headers = login("manager")
    grant = {"user_id": "manager", "role_code": "ADMIN", "modules": []}
    assert client.put(ACCESS, headers=root, json=grant).is_success
    with client.app.state.sessions.begin() as db:
        if damage == "missing":
            db.execute(update(config_resources).values(current_version_id="missing"))
        elif damage == "wrong_account":
            db.execute(update(config_versions).values(resource_key="user-modules:staff"))
        else:
            db.execute(update(config_versions).values(content='{"modules":["llm"]}'))
    denied = client.get(ME, headers=headers)
    assert denied.status_code == 503 and denied.json()["code"] == "USER_ACCESS_UNAVAILABLE"
    assert client.get(ME, headers=root).json()["modules"] == list(ALL_MODULES)


def test_one_grant_lookup_per_page_and_session_refresh(accounts):
    client, login, root = accounts
    headers = login("manager")
    client.cookies.set("ask_metric_session_dev", headers["Authorization"].removeprefix("Bearer "))
    grant = {"user_id": "manager", "role_code": "ADMIN", "modules": ["datasets"]}
    assert client.put(ACCESS, headers=root, json=grant).is_success
    with client.app.state.sessions() as db:
        engine = db.get_bind()
    queries = []

    def count_grant_queries(conn, cursor, statement, parameters, context, executemany):
        if "app_config_resources" in statement:
            queries.append(statement)

    event.listen(engine, "before_cursor_execute", count_grant_queries)
    try:
        assert client.get(USERS, headers=root).json()["total"] == 4
        assert len(queries) == 1
        assert client.get(ME, headers=headers).json()["modules"] == ["datasets"]
        assert len(queries) == 2
        restored = client.post("/api/v1/auth/session", headers={"X-Ask-Metric-Session": "1"})
        assert restored.json()["user"]["modules"] == ["datasets"]
        assert len(queries) == 3
        assert client.get(DATASETS).status_code == 401
    finally:
        event.remove(engine, "before_cursor_execute", count_grant_queries)


def test_legacy_user_grants_are_ignored_for_reads_and_writes(accounts):
    client, login, root = accounts
    with client.app.state.sessions() as db:
        repo = DatabaseConfigRepository(db.get_bind())
    old = repo.initialize(
        "user-modules:staff", "user-modules",
        '{"role_code":"USER","modules":["metrics","orgs","llm","query-runs"]}', actor="setup",
    )
    headers = login("staff")
    assert client.get(ME, headers=headers).json()["modules"] == []
    prefix = "/api/v1/catalog/"
    for path, code, item in (
        ("metrics", "A", {"metric_code": "A", "metric_name": "变更"}),
        ("organizations", "A", {"org_code": "A", "org_name": "变更"}),
    ):
        url = prefix + path
        before = client.get(url, headers=root).json()["items"]
        assert client.get(url + "?purpose=management", headers=headers).status_code == 403
        assert client.post(url, headers=headers, json=item).status_code == 403
        assert client.put(url + "/" + code, headers=headers, json=item).status_code == 403
        assert client.delete(url + "/" + code, headers=headers).status_code == 403
        assert client.get(url, headers=root).json()["items"] == before
    for path in ("query-runs", "metric-relationships", "metric-relationships/workbook"):
        assert client.get(prefix + path, headers=headers).status_code == 403
    view = client.get(prefix + "organizations?purpose=view", headers=headers).json()["items"]
    assert {row["org_code"]: row["can_query"] for row in view} == {HEAD_OFFICE: False, "A": True}
    chat = client.get(prefix + "organizations?purpose=chat", headers=headers).json()["items"]
    assert [item["org_code"] for item in chat] == ["A"]
    assert chat[0]["parent_org_code"] is None and "updated_at" not in chat[0]
    assert repo.read("user-modules:staff") == old
    assert client.get(prefix + "query-runs", headers=login("head")).status_code == 403


def test_organization_directory_does_not_expand_query_scope(accounts):
    client, login, root = accounts
    with client.app.state.sessions.begin() as db:
        db.add_all([
            OrgTerm(org_code="B", org_name="乙行", aliases=["乙农商"],
                    parent_org_code=HEAD_OFFICE, hierarchy_level="3"),
            OrgTerm(org_code="C", org_name="停用机构", enabled=False),
            OrgTerm(org_code="D", org_name="丁行", parent_org_code="C"),
        ])
    url = "/api/v1/catalog/organizations"
    assert client.get(url + "?purpose=view").status_code == 401
    staff = login("staff")
    view = client.get(url + "?purpose=view", headers=staff)
    assert view.status_code == 200
    rows = {row["org_code"]: row for row in view.json()["items"]}
    assert set(rows) == {HEAD_OFFICE, "A", "B", "D"}
    assert {code for code, row in rows.items() if row["can_query"]} == {"A"}
    assert rows["B"] == {
        "org_code": "B", "org_name": "乙行", "aliases": ["乙农商"], "enabled": True,
        "parent_org_code": HEAD_OFFICE, "hierarchy_level": "3", "can_query": False,
    }
    assert rows["D"]["parent_org_code"] is None
    chat = client.get(url + "?purpose=chat", headers=staff).json()["items"]
    assert [row["org_code"] for row in chat] == ["A"]
    assert chat[0]["parent_org_code"] is None and "can_query" not in chat[0]
    search = client.get(url + "/search", params={"keyword": "乙农商"}, headers=staff)
    assert search.json() == {"items": [], "total": 0}
    assert client.get(url, headers=staff).status_code == 403
    head = login("head")
    head_view = client.get(url + "?purpose=view", headers=head).json()["items"]
    assert {row["org_code"] for row in head_view if row["can_query"]} == set(rows)
    assert client.get(url, headers=head).status_code == 403
    managed = client.get(url, headers=root).json()["items"]
    assert any(row["org_code"] == "C" and not row["enabled"] for row in managed)
    assert all("updated_at" in row and "can_query" not in row for row in managed)
