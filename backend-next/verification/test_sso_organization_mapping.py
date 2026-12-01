from functools import partial
from types import SimpleNamespace

import httpx
import pytest
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker

from ask_metric.application.auth_service import AuthenticationService
from ask_metric.application.integration_identity import external_user_id
from ask_metric.core.config import Settings
from ask_metric.core.errors import ApplicationError
from ask_metric.infrastructure.config_center.bootstrap import (
    CenterSettings,
    merge_business_documents,
)
from ask_metric.infrastructure.config_center.nacos import (
    DATASOURCE_DATA_ID,
    RUNTIME_DATA_ID,
    SECURITY_DATA_ID,
    ConfigCenterError,
    decode_document,
)
from ask_metric.infrastructure.db.models import AppUser, OrgTerm
from ask_metric.infrastructure.db.unit_of_work import SqlAlchemyUnitOfWork


@pytest.fixture
def sso(monkeypatch):
    engine = create_engine("sqlite://")
    OrgTerm.__table__.create(engine)
    AppUser.__table__.create(engine)
    sessions = sessionmaker(engine, expire_on_commit=False)
    uid = external_user_id("jsrcb", "staff")
    with sessions.begin() as session:
        session.add_all([OrgTerm(org_code="OLD", org_name="原机构"),
                         OrgTerm(org_code="NEW", org_name="正式机构")])
        session.add(AppUser(id=uid, username="staff", display_name="原姓名", org_code="OLD",
                            password_hash="unused", role_code="SYSTEM_ADMIN"))
    profile = {"code": 0, "data": {"userCode": "staff", "userName": "新姓名",
                                    "org": {"code": "EXT", "name": "上游名称"}}}
    transport = httpx.MockTransport(lambda _: httpx.Response(200, json=profile))
    monkeypatch.setattr(httpx, "Client", partial(httpx.Client, transport=transport))
    settings = Settings(_env_file=None, app_env="test", jwt_secret="test-signing-key" * 3,
                        sso_enabled=True, sso_user_info_url="https://sso.example.invalid/user",
                        sso_org_code_mapping={"EXT": "NEW"})
    service = AuthenticationService(settings, partial(SqlAlchemyUnitOfWork, sessions))
    yield service, sessions, uid
    engine.dispose()


def test_sso_uses_enabled_registered_target_and_preserves_role(sso):
    service, _, uid = sso
    _, _, user = service.login_sso("test-token")
    assert (user.id, user.org_code, user.org_name, user.role_code) == (
        uid, "NEW", "正式机构", "SYSTEM_ADMIN",
    )


@pytest.mark.parametrize("disabled_account", [True, False], ids=["account", "target"])
def test_sso_denial_leaves_account_and_session_unchanged(sso, disabled_account):
    service, sessions, uid = sso
    with sessions.begin() as session:
        if disabled_account:
            session.get(AppUser, uid).enabled = False
        else:
            session.query(OrgTerm).filter_by(org_code="NEW").one().enabled = False
    with pytest.raises(ApplicationError) as caught:
        service.login_sso("test-token")
    expected_code = "AUTH_USER_DISABLED" if disabled_account else "ORGANIZATION_NOT_FOUND"
    assert caught.value.code == expected_code
    with sessions() as session:
        user = session.get(AppUser, uid)
        assert user.enabled == (not disabled_account)
        assert (user.org_code, user.display_name, user.session_version) == ("OLD", "原姓名", 0)


@pytest.mark.parametrize("other", [None, RUNTIME_DATA_ID, DATASOURCE_DATA_ID])
@pytest.mark.parametrize("in_security", [False, True])
def test_nacos_mapping_belongs_to_security_document(other, in_security):
    docs = {
        RUNTIME_DATA_ID: {"app_env": "test", "sso_timeout_seconds": 5},
        DATASOURCE_DATA_ID: {"app_database_url": "sqlite:///app"},
        SECURITY_DATA_ID: {},
    }
    entry = """SSO_ORG_CODE_MAPPING: '{"001":"010"}'"""
    if in_security:
        docs[SECURITY_DATA_ID].update(decode_document(entry, SECURITY_DATA_ID))
    store = SimpleNamespace(read_json=docs.__getitem__)
    if other:
        docs[other].update(decode_document(entry, other))
        with pytest.raises(ConfigCenterError) as caught:
            merge_business_documents(store, {}, database_configuration=True)
        message = str(caught.value)
        assert all(name in message for name in ("sso_org_code_mapping", other, SECURITY_DATA_ID))
    else:
        values = merge_business_documents(store, {}, database_configuration=True)
        settings = CenterSettings(**values)
        assert settings.sso_org_code_mapping == ({"001": "010"} if in_security else {})
        assert settings.sso_timeout_seconds == 5


def test_standalone_sso_mapping_uses_environment(monkeypatch):
    monkeypatch.setenv("SSO_ORG_CODE_MAPPING", '{"001":"010"}')
    assert Settings(_env_file=None, app_env="test").sso_org_code_mapping == {"001": "010"}
