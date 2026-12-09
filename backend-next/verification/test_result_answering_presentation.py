"""正文展示回归；隔离样本不写入应用数据，原始取数与计算证据保持不变。"""

from copy import deepcopy
from datetime import date
from decimal import Decimal
from types import SimpleNamespace

import pytest
from test_analysis_comparison_calculation import comparison_fixture

from ask_metric.application.calculation_service import build_calculation_facts
from ask_metric.application.result_answering import flatten_blocks, render_fact_answer
from ask_metric.application.result_processing import process_query_result
from ask_metric.core.errors import ApplicationError
from ask_metric.domain.calculation import quantity
from ask_metric.domain.query_execution import QueryExecutionPlan
from ask_metric.domain.semantics import MetricCatalogItem
from ask_metric.domain.value_presentation import money_reply_fields


def value_plan():
    return QueryExecutionPlan(
        shape="metric_value", template="metric_value_exact", dialect="mysql", dsl={},
    )


@pytest.mark.parametrize(("encoding", "current", "base"), [
    ("ratio", "0.0255", "0.0153"), ("percent", "2.55", "1.53"),
])
def test_confirmed_percentage_reaches_answers_facts_and_period_comparisons(encoding, current, base):
    plan = value_plan()
    plan.catalog = {"metrics": [{"code": "rate", "name": "增幅", "unit": "%",
                                 "value_encoding": encoding}]}
    row = {"metric_code": "rate", "metric_name": "增幅", "org_code": "o", "org_name": "机构",
           "stat_date": "2026-08-27", "metric_value": Decimal(current), "period": "current",
           "unit": "元", "value_policy": "source_raw_v1"}
    rows, comparisons = process_query_result(plan, [row])
    fact = build_calculation_facts("t", rows, plan.catalog)[0]
    assert fact["value"] == current and fact["value_encoding"] == encoding
    assert quantity(fact["value"], fact["unit"], value_encoding=encoding).value == Decimal("0.0255")
    assert "2.55%" in render_fact_answer(plan, rows, comparisons).message

    plan = plan.model_copy(update={"shape": type(plan.shape)("metric_period_compare")})
    rows, comparisons = process_query_result(plan, [
        row, {**row, "period": "base", "metric_value": Decimal(base), "stat_date": "2026-07-31"},
    ])
    message = render_fact_answer(plan, rows, comparisons).message
    assert "1.02个百分点" in message
    assert "66.667%" in message


@pytest.mark.parametrize("catalog_unit", ["％", None])
def test_encoded_comparison_rechecks_the_current_catalog_unit(catalog_unit):
    service, context, metric, facts, _ = comparison_fixture("0.035", "0.01")
    for fact in facts:
        fact["value_encoding"] = "ratio"
    item = MetricCatalogItem(code="M1", name="隔离测试指标", value_policy="source_raw_v1",
                             catalog_percent_unit=catalog_unit)
    service.execution._authorize_query = lambda **_: (SimpleNamespace(orgs=["A"]), [item], [])
    if catalog_unit:
        result = service._calculate(context, metric, facts[0], facts[1], "mom")
        assert Decimal(result["difference_value"]) == Decimal("0.025")
    else:
        with pytest.raises(ApplicationError, match="指标单位已变化"):
            service._calculate(context, metric, facts[0], facts[1], "mom")


def test_unconfirmed_query_rows_do_not_acquire_untrusted_percentage_metadata():
    plan = value_plan()
    plan.catalog = {"metrics": [{"code": "amount", "unit": "元"}]}
    rows, _ = process_query_result(plan, [
        {"metric_code": "amount", "metric_value": "50", "unit": "%", "value_encoding": "ratio"},
    ])
    assert len(rows) == 1 and rows[0]["metric_value"] == "50"
    assert rows[0].get("unit") not in {"%", "％"} and "value_encoding" not in rows[0]


def test_period_comparisons_preserve_same_named_organization_codes_in_rows_and_answer():
    plan = QueryExecutionPlan(shape="metric_period_compare", template="metric_period_compare",
                              dialect="inceptor", dsl={})
    rows = [
        {"metric_code": "m", "metric_name": "余额", "org_code": code, "org_name": name,
         "stat_date": day, "period": period, "metric_value": value}
        for code, name, base, current in [("o1", "同名行", 5, 8), ("o2", "同名行", 9, 4),
                                          ("o3", "唯一行", 1, 2)]
        for period, day, value in [("base", "2026-06-30", base), ("current", "2026-07-31", current)]
    ]
    result, comparisons = process_query_result(plan, rows)
    assert [(row.get("org_code"), row["org_name"], row["difference"]) for row in result] == [
        ("o1", "同名行", "3"), ("o2", "同名行", "-5"), ("o3", "唯一行", "1"),
    ]
    answer = render_fact_answer(plan, result, comparisons)
    for rendered in (answer.message, flatten_blocks(answer.blocks)):
        assert "同名行（o1）" in rendered and "同名行（o2）" in rendered
        assert "唯一行" in rendered and "o3" not in rendered


def render_row(**changes):
    row = {
        "org_name": "甲农村商业银行", "metric_name": "各项存款余额当日数",
        "metric_value": Decimal("238179089037.35"), "unit": "元",
        "stat_date": date(2026, 8, 27), **changes,
    }
    original = deepcopy(row)
    rendered = render_fact_answer(value_plan(), [row], [])
    assert row == original
    assert rendered.facts[0].fields["metric_value"] == str(original["metric_value"])
    assert rendered.facts[0].fields["metric_name"] == original["metric_name"]
    assert flatten_blocks(rendered.blocks) == rendered.message
    return rendered


def test_balance_answer_uses_natural_date_and_readable_amount_without_rewriting_fact():
    result = render_row()
    assert result.message == "截至2026年8月27日，甲农村商业银行各项存款余额约2,381.79亿元。"


@pytest.mark.parametrize(("value", "unit", "expected_value", "expected_unit"), [
    ("238179089037.35", "元", "2381.79", "亿元"),
    ("23817908.903735", "万元", "2381.79", "亿元"),
    ("2381.7908903735", "亿元", "2381.79", "亿元"),
    ("100000000", "元", "1.00", "亿元"),
    ("99999999", "元", "10000.00", "万元"),
    ("10000", "元", "1.00", "万元"),
    ("9999.99", "元", "9999.99", "元"),
    ("-100000000.5", "元", "-1.00", "亿元"),
    ("0", "元", "0.00", "元"),
    ("-0.001", "元", "-0.001", "元"),
])
def test_money_uses_confirmed_unit_and_size(value, unit, expected_value, expected_unit):
    assert money_reply_fields(Decimal(value), unit) == {
        "reply_value": expected_value, "reply_unit": expected_unit,
    }


@pytest.mark.parametrize(("value", "unit"), [("NaN", "元"), ("Infinity", "元"), ("1", "")])
def test_unknown_unit_and_nonfinite_amount_are_not_converted(value, unit):
    assert money_reply_fields(Decimal(value), unit) == {}


def test_exact_amount_does_not_claim_approximation():
    assert "为1.00亿元" in render_row(metric_value=Decimal("100000000")).message


def test_negative_amount_keeps_sign_and_rounding_notice():
    assert "约-1.00亿元" in render_row(metric_value=Decimal("-100000000.5")).message


def test_rounding_check_uses_the_full_original_precision():
    result = render_row(metric_value=Decimal("1.000000000000000000000000000001"))
    assert "约1.00元" in result.message


def test_calculation_facts_keep_original_value_and_unit_with_readable_reply_fields():
    facts = build_calculation_facts("task1", [{
        "metric_code": "m1", "org_code": "o1", "org_name": "甲行",
        "stat_date": "2026-08-27", "metric_value": "238179089037.35",
    }], {"metrics": [{"code": "m1", "name": "存款余额", "unit": "元"}]})
    assert facts[0]["value"] == "238179089037.35"
    assert facts[0]["unit"] == "元"
    assert facts[0]["reply_value"] == "2381.79"
    assert facts[0]["reply_unit"] == "亿元"


@pytest.mark.parametrize("metric", ["存款日均余额", "各项存款余额较同期", "当日数"])
def test_meaningful_metric_qualifiers_are_preserved(metric):
    assert metric in render_row(metric_name=metric).message


def test_daily_flow_does_not_get_balance_as_of_wording():
    result = render_row(metric_name="交易金额当日数", metric_value=Decimal("12800"))
    assert result.message == "2026年8月27日，甲农村商业银行交易金额为1.28万元。"


def test_ratio_is_not_scaled_or_rounded_like_money():
    result = render_row(metric_name="存款占比", metric_value=Decimal("24.781"), unit="%", value_encoding="percent")
    assert result.message == "2026年8月27日，甲农村商业银行存款占比为24.781%。"


def test_small_signed_percentage_does_not_round_to_zero():
    result = render_row(metric_name="比率变动", metric_value=Decimal("-0.00000001"), unit="%",
                        value_encoding="ratio", comparison_role="difference")
    assert "-0.000001个百分点" in result.message
