"""数字月份格式与中文月份共用日历口径；不访问模型或业务数据库。"""

from datetime import date

import pytest

from ask_metric.api.routes.business_context import ResolveFieldRequest, resolve_field
from ask_metric.application.field_resolution import resolve_date_field
from ask_metric.domain.time_expression import SemanticValidationError, parse_time_expression

TODAY = date(2026, 10, 26)


@pytest.mark.parametrize(("expression", "start", "end"), [
    ("2026-08", date(2026, 8, 1), date(2026, 8, 31)),
    ("2024-02", date(2024, 2, 1), date(2024, 2, 29)),
    ("2025-02", date(2025, 2, 1), date(2025, 2, 28)),
    ("2026-01", date(2026, 1, 1), date(2026, 1, 31)),
    ("2026-12", date(2026, 12, 1), date(2026, 12, 31)),
])
def test_numeric_month_has_the_same_full_range_as_chinese_month(expression, start, end):
    year, month = map(int, expression.split("-"))
    result = parse_time_expression(expression, today=TODAY)
    assert result == parse_time_expression(f"{year}年{month}月", today=TODAY)
    assert (result.start, result.end) == (start, end)
    assert result.start != result.end


@pytest.mark.parametrize("expression", ["2026-00", "2026-13", "2026-99"])
def test_invalid_numeric_month_cannot_be_replaced_by_a_model_date(expression):
    with pytest.raises(SemanticValidationError) as caught:
        parse_time_expression(expression, today=TODAY)
    assert caught.value.reason == "invalid_calendar"
    result = resolve_date_field(
        expression, TODAY, model_value={"start": "2026-08-31", "end": "2026-08-31"}
    )
    assert result["status"] == "invalid"
    assert result["metadata"]["reason"] == "invalid_calendar"


@pytest.mark.parametrize(("expression", "start", "end"), [
    ("上个季度内第二个月", "2026-08-01", "2026-08-31"),
    ("2024年第一季度的第2个月末", "2024-02-29", "2024-02-29"),
    ("去年三季度第一个月", "2025-07-01", "2025-07-31"),
    ("上半年内第六个月末", "2026-06-30", "2026-06-30"),
])
def test_month_ordinal_keeps_parent_calendar(expression, start, end):
    assert resolve_date_field(expression, TODAY)["value"] == {"start": start, "end": end}


@pytest.mark.parametrize("expression", [
    "上个季度内第四个月", "2026年三季度第0个月", "上季度的第5个月末", "下半年第七个月",
])
def test_out_of_period_ordinal_cannot_be_replaced_by_a_model_date(expression):
    result = resolve_date_field(
        expression, TODAY, model_value={"start": "2026-08-31", "end": "2026-08-31"}
    )
    assert result["status"] == "invalid"
    assert result["metadata"]["reason"] == "invalid_calendar"


@pytest.mark.parametrize(("question", "period"), [
    ("测试机构上个季度内第四个月的净利润是多少？", "上个季度内第四个月"),
    ("下半年第7个月末的余额", "下半年第7个月末"),
    ("上个季度内第二个月的净利润", None),
    ("上半年第4个月的余额", None),
    ("最近一期净利润", None),
    ("上个季度第四个月说错了，改查最新一期", None),
    ("本季度第四个月改为近期", None),
    ("上个季度内第四个月改为上个月", None),
    ("本月，不查上季度的第四个月", None),
    ("本季度第四个月不对，查上季度", None),
    ("上个季度内第四个月改为第二季度第二个月", None),
])
def test_latest_preserves_unambiguous_invalid_month_ordinal(question, period):
    payload = ResolveFieldRequest(
        entity="date", raw_values=["latest"], business_date=TODAY, source_question=question,
    )
    result = resolve_field(
        payload, actor=object(), uow=object(), permissions=object(), include_source_calendar=False,
    )
    assert result["value"] == {"preset": "latest"}
    assert result["metadata"].get("invalid_month_ordinal") == period


@pytest.mark.parametrize("strategy", [
    "最新", "最近", "最新一期", "这阵子", "上个季度内第四个月", "2026-07-31", "2026年7月",
])
def test_invalid_month_ordinal_survives_latest_alias_and_explicit_invalid_period(strategy):
    expression = "上个季度内第四个月"
    result = resolve_date_field(strategy, TODAY, source_question=f"我要查{expression}的利润")
    assert result["metadata"]["invalid_month_ordinal"] == expression
    if strategy == expression:
        assert result["status"] == "invalid"
    elif strategy.startswith("2026"):
        assert result["value"]["end"] == "2026-07-31"
    else:
        assert result["value"] == {"preset": "latest"}


def test_invalid_parent_year_in_source_does_not_escape_calendar_validation():
    result = resolve_date_field("2026-07-31", TODAY, source_question="0000年第一季度第四个月")
    assert result["status"] == "invalid"
    assert result["metadata"]["reason"] == "invalid_calendar"


def test_resolve_field_preserves_month_range_for_existing_record_selection():
    payload = ResolveFieldRequest(
        entity="date", raw_values=["2026-08"], business_date=TODAY,
        source_question="2026年8月各项存款余额",
        model_value={"start": "2026-08-31", "end": "2026-08-31"},
    )
    result = resolve_field(payload, actor=object(), uow=object(), permissions=object())
    chinese = resolve_field(
        payload.model_copy(update={"raw_values": ["2026年8月"]}),
        actor=object(), uow=object(), permissions=object(),
    )
    assert result == chinese
    assert result["status"] == "resolved"
    assert result["value"] == {"start": "2026-08-01", "end": "2026-08-31"}
    assert result["metadata"]["resolution_source"] == "deterministic"
    assert result["metadata"]["source_calendar"]["ranges"] == [result["value"]]


def test_iso_day_and_explicit_month_end_keep_their_single_day_meaning():
    for expression in ("2026-08-31", "2026年8月末"):
        result = parse_time_expression(expression, today=TODAY)
        assert result.start == result.end == date(2026, 8, 31)


@pytest.mark.parametrize(("expression", "reference_year", "start", "end"), [
    ("今年3月末至5月末", 2024, "2026-03-31", "2026-05-31"),
    ("前年二月底至三月底", None, "2024-02-29", "2024-03-31"),
    ("2月末至3月", 2025, "2025-02-28", "2025-03-31"),
    ("去年二月至三月末", None, "2025-02-01", "2025-03-31"),
    ("2025年12月末至2026年2月末", None, "2025-12-31", "2026-02-28"),
])
def test_month_range_endpoints_survive_year_resolution(expression, reference_year, start, end):
    assert resolve_date_field(expression, TODAY, reference_year=reference_year)["value"] == {
        "start": start, "end": end,
    }


@pytest.mark.parametrize(("expression", "expected"), [
    ("2026年以来至2026年8月27日", ("2026-01-01", "2026-08-27")),
    ("年初至2024-02-29", ("2024-01-01", "2024-02-29")),
    ("2025年初到2026-01-02", ("2025-01-01", "2026-01-02")),
])
def test_year_to_date_range_keeps_the_exact_requested_cutoff(expression, expected):
    result = resolve_date_field(expression, TODAY)
    assert result["status"] == "resolved"
    assert result["value"] == dict(zip(("start", "end"), expected, strict=True))


@pytest.mark.parametrize("qualifier", ["今年", "本年"])
def test_relative_start_year_is_bound_to_business_date_even_with_an_explicit_cutoff(qualifier):
    result = resolve_date_field(qualifier + "初至2027-03-01", TODAY)
    assert result["value"] == {"start": "2026-01-01", "end": "2027-03-01"}
    assert resolve_date_field(qualifier + "初至2025-08-27", TODAY)["status"] != "resolved"


@pytest.mark.parametrize("text,today,expected", [
    ("上个月月末", date(2024, 3, 2), date(2024, 2, 29)),
    ("上上个月月底", date(2026, 2, 28), date(2025, 12, 31)),
    ("上上月末", date(2026, 1, 1), date(2025, 11, 30)),
    ("上个月底", date(2026, 1, 1), date(2025, 12, 31)),
])
def test_relative_month_end_is_deterministic(text, today, expected):
    value = resolve_date_field(text, today)
    assert value["metadata"]["resolution_source"] == "deterministic"
    assert value["value"] == {"start": expected.isoformat(), "end": expected.isoformat()}
