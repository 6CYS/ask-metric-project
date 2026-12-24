"""日期解析接口保留最新数据策略及原文期间；不访问模型或业务数据库。"""

from datetime import date

import pytest

from ask_metric.api.routes.business_context import ResolveFieldRequest, resolve_field

TODAY = date(2026, 10, 27)


def resolve_window(expression, value=None, question=None, day=date(2026, 12, 24)):
    payload = ResolveFieldRequest(
        entity="date", raw_values=[expression], business_date=day,
        source_question=question or expression, model_value=value,
    )
    return resolve_field(payload, actor=object(), uow=object(), permissions=object())


@pytest.mark.parametrize("phrase", ["近半年", "最近半年", "过去半年", "近六个月"])
def test_half_year_with_or_without_structured_calendar(phrase):
    for calendar in (None, {"unit": "month", "count": 6}):
        result = resolve_window(phrase, calendar, f"紫金{phrase}的贷款质量如何？")
        expected = {"start": "2026-07-01", "end": "2026-12-24"}
        assert result["value"] == expected
        assert result["metadata"]["source_calendar"] == {"ranges": [expected], "unresolved": []}
    assert resolve_window(phrase, question=f"截至2024年2月29日，紫金{phrase}贷款质量")["value"] == {
        "start": "2023-09-01", "end": "2024-02-29",
    }


@pytest.mark.parametrize(("phrase", "calendar", "start", "end"), [
    ("把本月也算进去往回看六个月", {"unit": "month", "count": 6}, "2026-07-01", "2026-12-24"),
    ("到闰日为止算三个自然月", {"unit": "month", "count": 3, "end": "2024-02-29"},
     "2023-12-01", "2024-02-29"),
    ("前两个完整季度", {"unit": "quarter", "count": 2, "include_current": False},
     "2026-04-01", "2026-09-30"),
    ("算上本周看两周", {"unit": "week", "count": 2}, "2026-12-14", "2026-12-24"),
    ("往前数三天含今天", {"unit": "day", "count": 3}, "2026-12-22", "2026-12-24"),
    ("本年度迄今", {"unit": "year", "count": 1}, "2026-01-01", "2026-12-24"),
])
def test_model_window_does_not_need_a_phrase_rule(phrase, calendar, start, end):
    result = resolve_window(phrase, calendar)
    assert result["value"] == {"start": start, "end": end}
    assert result["metadata"]["resolution_source"] == "window"
    assert result["metadata"]["source_calendar"]["ranges"] == [result["value"]]


@pytest.mark.parametrize(("phrase", "unit", "count", "start"), [
    ("近7天", "day", 7, "2024-02-23"),
    ("近半年", "month", 6, "2023-09-01"),
    ("近2年", "year", 2, "2022-02-28"),
])
def test_cutoff_applies_to_each_relative_period(phrase, unit, count, start):
    expected = {"start": start, "end": "2024-02-29"}
    spec = {"unit": unit, "count": count}
    for calendar in (None, spec, {**spec, "end": "2026-02-28"}):
        question = f"截至2024年2月29日，紫金{phrase}的贷款质量如何？"
        result = resolve_window(phrase, calendar, question)
        assert result["value"] == expected
        assert result["metadata"]["source_calendar"]["ranges"] == [expected]
        future = resolve_window(phrase, calendar, f"截至2027年1月1日，紫金{phrase}")
        assert future["status"] == "invalid"
        assert future["metadata"]["source_calendar"]["ranges"] == []
    result = resolve_window(phrase, {**spec, "end": "2024-02-29"})
    assert result["value"] == expected
    assert result["metadata"]["source_calendar"]["ranges"] == [expected]


def test_complete_years_exclude_the_anchored_year():
    spec = {"unit": "year", "count": 2, "end": "2024-02-29", "include_current": False}
    result = resolve_window("近两年", spec, "近两年，限已结束的年度")
    assert result["value"] == {"start": "2022-01-01", "end": "2023-12-31"}
    assert result["metadata"]["source_calendar"]["ranges"] == [result["value"]]


def test_structured_window_preserves_a_cutoff_in_free_text():
    window = {"unit": "month", "count": 6}
    for phrase in ("紫金近半年的贷款质量如何？", "紫金往回看六个自然月的贷款质量如何？"):
        result = resolve_window(phrase, window)
        assert result["value"] == {"start": "2026-07-01", "end": "2026-12-24"}
    years = {"unit": "year", "count": 2}
    assert resolve_window("紫金近两年的贷款质量如何？", years)["value"] == {
        "start": "2024-12-24", "end": "2026-12-24",
    }
    date_guess = {"start": "2026-02-28", "end": "2026-02-28"}
    invalid = resolve_window("紫金2026年2月30日的贷款质量如何？", date_guess)
    assert invalid["status"] == "invalid"
    expression = "截至2026年8月20日往前推六个自然月"
    expected = {"start": "2026-03-01", "end": "2026-08-20"}
    assert resolve_window(expression, window)["value"] == expected
    late = {**expected, "end": "2026-12-24"}
    assert resolve_window(expression, late)["status"] == "invalid"
    for spec in ({**window, "end": "2026-02-28"}, {"start": "2025-09-01", "end": "2026-02-28"}):
        assert resolve_window("截至2026年2月30日往前推六个自然月", spec)["status"] == "invalid"
    cases = [(True, "2026-06-01", "2026-08-31"), (False, "2026-05-01", "2026-07-31")]
    for include, first, last in cases:
        spec = {"unit": "month", "count": 3, "end": "2026-08-31", "include_current": include}
        assert resolve_window("往回三个自然月", spec)["value"] == {"start": first, "end": last}


def test_implicit_expression_does_not_shorten_the_window_or_drop_discrete_dates():
    window = {"unit": "month", "count": 18}
    assert resolve_window("紫金近一年半的贷款质量如何？", window)["value"] == {
        "start": "2025-07-01", "end": "2026-12-24",
    }
    scope = "截至2026年6月30日，紫金近半年里的最后两个完整月"
    spec = {"unit": "month", "count": 2, "include_current": False}
    assert resolve_window(scope, spec)["value"] == {"start": "2026-04-01", "end": "2026-05-31"}
    days = ["2026-01-31", "2026-02-28", "2026-03-31", "2026-04-30", "2026-05-31", "2026-06-30"]
    discrete = {"start": days[0], "end": days[-1], "dates": days}
    expression = "截至2026年6月30日，紫金近半年各月末贷款质量如何？"
    assert resolve_window(expression, discrete)["value"] == discrete


def test_shift_from_authorized_period_keeps_month_ends_and_points():
    base = {"start": "2024-02-29", "end": "2024-03-31", "dates": ["2024-02-29", "2024-03-31"]}
    result = resolve_window("这两个时点再往前一年", {"base": base, "shift": -1, "unit": "year"})
    assert result["value"] == {
        "start": "2023-02-28", "end": "2023-03-31", "dates": ["2023-02-28", "2023-03-31"],
    }
    assert result["metadata"]["resolution_source"] == "shift"


@pytest.mark.parametrize("calendar", [
    {"unit": "month", "count": 2, "end": "2026-02-29"},
    {"unit": "day", "count": 2, "end": "2027-01-01"},
    {"unit": "quarter", "count": 80},
    {"unit": "month", "shift": 1, "base": {"start": "2026-12-01", "end": "2026-12-24"}},
    {"unit": "month", "shift": 1, "base": {
        "start": "2024-01-30", "end": "2024-01-31", "dates": ["2024-01-30", "2024-01-31"],
    }},
])
def test_calendar_out_of_bounds_or_collapsed_points_are_not_adopted(calendar):
    assert resolve_window("按刚才的期间换算", calendar)["status"] == "invalid"


def test_window_never_replaces_explicit_or_invalid_calendar():
    window = {"unit": "month", "count": 6}
    assert resolve_window("2026年上半年", window)["value"] == {
        "start": "2026-01-01", "end": "2026-06-30",
    }
    for expression in ("2026-02-29", "到2026年8月末", "2026年第一季度第4个月"):
        assert resolve_window(expression, window)["status"] == "invalid"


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
