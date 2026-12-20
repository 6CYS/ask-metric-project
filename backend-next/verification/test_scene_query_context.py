"""驾驶舱会话与原生 UUID 在查询上下文入口保持各自的身份和归属。"""

from contextlib import nullcontext
from types import SimpleNamespace
from unittest.mock import Mock
from uuid import UUID

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from ask_metric.api.dependencies import get_query_task_service, require_actor
from ask_metric.api.routes.tasks import router
from ask_metric.application.requests import ActorContext
from ask_metric.core.errors import install_exception_handlers

PATH = "/api/v1/agent-query-contexts"
SUFFIX = "e6798b50dae24c43a54f20bdad48f996"
SCENE = "scn_cockpit_" + SUFFIX


@pytest.fixture
def context_api():
    app = FastAPI()
    app.include_router(router)
    install_exception_handlers(app)
    actor = ActorContext(
        subject="test", user_id="one", authentication_method="test", trust_level="authenticated"
    )
    records = {}
    store = SimpleNamespace(get=records.get, add=lambda row: records.update({row.id: row}))
    uow = SimpleNamespace(conversations=store, commit=Mock())
    app.dependency_overrides[require_actor] = lambda: actor
    app.dependency_overrides[get_query_task_service] = lambda: SimpleNamespace(
        uow_factory=lambda: nullcontext(uow)
    )
    with TestClient(app) as client:
        yield client, actor, records, uow.commit


def test_scene_and_native_with_same_suffix_are_distinct_and_owner_checked(context_api):
    client, actor, records, commit = context_api
    native = str(UUID(SUFFIX))
    for sid, expected in (
        (SCENE, SCENE),
        (SCENE, SCENE),
        (native, native),
        (SUFFIX, native),
        ("scn_other-2_" + SUFFIX, "scn_other-2_" + SUFFIX),
    ):
        result = client.post(PATH, json={"session_id": sid})
        assert result.status_code == 200
        assert result.json() == {"conversation_id": "agent:" + expected}
    assert len(records) == commit.call_count == 3
    actor.user_id = "two"
    for sid in (SCENE, native):
        assert client.post(PATH, json={"session_id": sid}).status_code == 404
    assert commit.call_count == 3
    assert {row.owner_user_id for row in records.values()} == {"one"}


@pytest.mark.parametrize(
    "invalid",
    [
        "conv_" + SUFFIX,
        "scn__" + SUFFIX,
        "scn_1bad_" + SUFFIX,
        SCENE.upper(),
        "scn_cockpit_" + str(UUID(SUFFIX)),
        SCENE[:-1],
        SCENE + "a",
        SCENE + "\n",
        "scn_x/y_" + SUFFIX,
        "scn_" + "x" * 33 + "_" + SUFFIX,
        None,
        123,
    ],
)
def test_invalid_identity_is_rejected_before_creating_context(context_api, invalid):
    client, _, records, commit = context_api
    assert client.post(PATH, json={"session_id": invalid}).status_code == 422
    assert not records
    commit.assert_not_called()
