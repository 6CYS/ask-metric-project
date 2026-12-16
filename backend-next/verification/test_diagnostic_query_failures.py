"""取数错误细分仅补充诊断，不改变失败回执、权限和重试条件。"""

from time import perf_counter
from types import SimpleNamespace
from unittest.mock import Mock, patch

import pytest
from sqlalchemy import exc as db_errors

from ask_metric.application.commands import ExecuteQueryCommand
from ask_metric.application.ports import ScopedOrganizationPermissionService
from ask_metric.application.query_execution_service import QueryExecutionApplicationService
from ask_metric.application.requests import ActorContext
from ask_metric.domain.query_execution import QueryPlanner, QueryTemplateId, SupportedQueryShape


@pytest.mark.parametrize(
    "failure,reason",
    [
        (db_errors.TimeoutError("private"), "QUERY_SOURCE_POOL_TIMEOUT"),
        (TimeoutError("private"), "QUERY_SOURCE_TIMEOUT"),
        (ConnectionError("private"), "QUERY_SOURCE_CONNECTION_FAILED"),
        (db_errors.ProgrammingError("private", {}, Exception()), "QUERY_STATEMENT_REJECTED"),
        (
            db_errors.OperationalError("private", {}, Exception(), connection_invalidated=True),
            "QUERY_SOURCE_DISCONNECTED",
        ),
        (ValueError("timeout private"), "QUERY_SOURCE_FAILED"),
    ],
)
def test_query_failure_reason(failure, reason):
    source = Mock()
    source.execute_readonly.side_effect = failure
    service = QueryExecutionApplicationService(
        planner=QueryPlanner(dialect="mysql", max_limit=100),
        data_source=source,
        permission_service=ScopedOrganizationPermissionService(),
    )
    command = ExecuteQueryCommand(
        task_id="task",
        expected_version=0,
        request_id="request",
        actor=ActorContext(
            subject="test", authentication_method="test", trust_level="authenticated", org_id="o1"
        ),
    )
    plan = SimpleNamespace(
        dsl={},
        dialect="mysql",
        parameters={"org_codes": ["o1"]},
        shape=SupportedQueryShape("metric_value"),
        template=QueryTemplateId.METRIC_VALUE_AS_OF,
    )
    with patch.object(service, "_finish_failure") as finish:
        result = service._run_prepared(
            command,
            run_id=1,
            plan=plan,
            sql="SELECT 1",
            execution_version=0,
            timings_ms={},
            execution_total_started=perf_counter(),
        )
    finish.assert_called_once()
    source.execute_readonly.assert_called_once()
    assert result.status == "failed"
    assert result.error_code == "QUERY_EXECUTION_FAILED"
    assert result.debug["error"]["reason_code"] == reason
    assert "private" not in result.model_dump_json()
