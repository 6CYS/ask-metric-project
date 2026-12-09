"""日期解析接口保留最新数据策略及原文期间；不访问模型或业务数据库。"""

from datetime import date

import pytest

from ask_metric.api.routes.business_context import ResolveFieldRequest, resolve_field

TODAY = date(2026, 10, 27)


def test_latest_query_resolves_without_a_calendar_date():
    payload = ResolveFieldRequest(
        entity="date", raw_values=["latest"], business_date=TODAY,
        source_question="我行最近存款情况如何？",
    )
    result = resolve_field(payload, actor=object(), uow=object(), permissions=object())

    assert result["status"] == "resolved"
    assert result["value"] == {"preset": "latest"}
    assert result["metadata"]["source_calendar"] == {"ranges": [], "unresolved": []}


@pytest.mark.parametrize("expression", [
    "latest", "最新一期", "最近一期", "当前最新", "最新", "最近", "近期",
])
def test_latest_expressions_ignore_model_calendar_guesses(expression):
    payload = ResolveFieldRequest(
        entity="date", raw_values=[expression], business_date=TODAY,
        model_value={"start": "2026-10-27", "end": "2026-10-27"},
    )
    result = resolve_field(payload, actor=object(), uow=object(), permissions=object())

    assert result["status"] == "resolved"
    assert result["value"] == {"preset": "latest"}
    assert result["metadata"]["resolution_source"] == "deterministic"
    assert result["metadata"]["businessDate"] == "2026-10-27"


@pytest.mark.parametrize(("question", "start", "end"), [
    ("2026年8月各项存款余额", "2026-08-01", "2026-08-31"),
    ("2026年8月末各项存款余额", "2026-08-31", "2026-08-31"),
])
def test_latest_resolution_preserves_explicit_source_calendar(question, start, end):
    payload = ResolveFieldRequest(
        entity="date", raw_values=["latest"], business_date=TODAY,
        source_question=question,
    )
    result = resolve_field(payload, actor=object(), uow=object(), permissions=object())

    assert result["status"] == "resolved"
    assert result["value"] == {"preset": "latest"}
    assert result["metadata"]["source_calendar"] == {
        "ranges": [{"start": start, "end": end}], "unresolved": [],
    }


@pytest.mark.parametrize("expression", ["截至2026年7月31日", "截至 2026-07-31"])
def test_explicit_as_of_day_resolves_without_model_calendar(expression):
    payload = ResolveFieldRequest(
        entity="date", raw_values=[expression], business_date=TODAY,
        source_question=f"{expression}，利润比去年同期表现怎么样？",
    )
    result = resolve_field(payload, actor=object(), uow=object(), permissions=object())

    exact_day = {"start": "2026-07-31", "end": "2026-07-31"}
    assert result["status"] == "resolved"
    assert result["value"] == exact_day
    assert result["metadata"]["resolution_source"] == "deterministic"
    assert result["metadata"]["source_calendar"] == {
        "ranges": [exact_day, {"start": "2025-01-01", "end": "2025-12-31"}],
        "unresolved": [],
    }


@pytest.mark.parametrize("expression", [
    "截至2026年7月31日的最新可用数据",
    "截至2026年7月31日范围内最新有数据日期",
])
def test_as_of_latest_available_phrase_does_not_become_an_exact_day(expression):
    payload = ResolveFieldRequest(
        entity="date", raw_values=[expression], business_date=TODAY,
        model_value={"start": "2026-07-01", "end": "2026-07-31"},
    )
    result = resolve_field(payload, actor=object(), uow=object(), permissions=object())

    assert result["status"] == "resolved"
    assert result["value"] == {"start": "2026-07-01", "end": "2026-07-31"}
    assert result["metadata"]["resolution_source"] == "model"


@pytest.mark.parametrize(("expression", "reason"), [
    ("2026-02-30", "invalid_calendar"),
    ("截至2026年2月30日", "invalid_calendar"),
    ("2026-13", "invalid_calendar"),
    ("到2026年8月末", "incomplete_range"),
    ("截至2026年7月31日至", "incomplete_range"),
])
def test_invalid_calendar_cannot_be_replaced_with_model_date(expression, reason):
    payload = ResolveFieldRequest(
        entity="date", raw_values=[expression], business_date=TODAY,
        model_value={"start": "2026-08-31", "end": "2026-08-31"},
    )
    result = resolve_field(payload, actor=object(), uow=object(), permissions=object())

    assert result["status"] == "invalid"
    assert result["metadata"]["reason"] == reason
    assert "value" not in result


@pytest.mark.parametrize("expression", ["截至2026年8月27日近6个月", "近6个月", "最近六个月"])
def test_recent_months_keep_the_cutoff_from_the_question_on_retry(expression):
    payload = ResolveFieldRequest(
        entity="date", raw_values=[expression], business_date=date(2026, 12, 9),
        source_question="截至2026年8月27日，洪泽农商行近6个月个人活期存款变化趋势是多少？",
        model_value={"start": "2026-07-01", "end": "2026-12-09"},
    )
    result = resolve_field(payload, actor=object(), uow=object(), permissions=object())
    expected = {"start": "2026-03-01", "end": "2026-08-27"}
    assert result["value"] == expected
    assert result["metadata"]["source_calendar"] == {"ranges": [expected], "unresolved": []}


@pytest.mark.parametrize(("question", "expression", "start", "end"), [
    ("截至2026-01-18的最近三个月", "近3个月", "2025-11-01", "2026-01-18"),
    ("近两个月，截至2024年2月29日", "近2个月", "2024-01-01", "2024-02-29"),
    ("洪泽近6个月的存款", "近6个月", "2026-07-01", "2026-12-09"),
    ("查截至2026年8月27日的余额，另查近6个月的贷款", "近6个月", "2026-07-01", "2026-12-09"),
    ("截至2026年8月27日，洪泽近6个月的存款", "2026年2月28日", "2026-02-28", "2026-02-28"),
])
def test_cutoff_months_and_independent_dates(question, expression, start, end):
    result = resolve_field(ResolveFieldRequest(
        entity="date", raw_values=[expression], business_date=date(2026, 12, 9),
        source_question=question,
    ), actor=object(), uow=object(), permissions=object())
    assert result["value"] == {"start": start, "end": end}
